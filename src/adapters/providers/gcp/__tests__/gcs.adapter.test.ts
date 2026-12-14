import { describe, expect, it, vi } from 'vitest';
import type { Environment } from '../../../../domain/entities/environment.entity.js';
import { GcsStorageAdapter } from '../gcs.adapter.js';

const serviceAccount = JSON.stringify({
  type: 'service_account',
  project_id: 'cloud-project',
  client_email: 'hypervibe@cloud-project.iam.gserviceaccount.com',
  private_key: 'private-key',
});

function environment(): Environment {
  return {
    id: 'environment-1', projectId: 'project-1', name: 'production', platformBindings: {},
    createdAt: new Date(), updatedAt: new Date(),
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('GcsStorageAdapter', () => {
  it('rejects a default sign-in mixed with a deployment identity before getting a token', async () => {
    const tokenProvider = vi.fn<() => Promise<{ token: string; email: string }>>();
    const adapter = new GcsStorageAdapter({ tokenProvider });
    await expect(adapter.connect({ authMode: 'default', credentials: JSON.stringify({
      type: 'service_account', project_id: 'cloud-project', auth_mode: 'impersonation',
      client_email: 'deploy@cloud-project.iam.gserviceaccount.com', service_account_unique_id: '123456789',
    }) })).rejects.toThrow('default');
    expect(tokenProvider).not.toHaveBeenCalled();
  });

  it('never treats malformed engine storage as a legacy binding', async () => {
    const request = vi.fn(async () => json({ items: [] }));
    const adapter = new GcsStorageAdapter({ fetch: request, tokenProvider: async () => ({ token: 'fixture', email: 'fixture' }) });
    await adapter.connect({ credentials: serviceAccount });
    const env = environment();
    env.platformBindings = { provider: 'cloudrun', projectId: 'another-project', engine: { kind: 'opentofu', storage: null } };
    await expect(adapter.observe(env, { projectId: 'cloud-project' })).rejects.toThrow('binding');
    expect(request).not.toHaveBeenCalled();
  });

  it('keeps keyless management access out of app settings and rejects mixed credentials', async () => {
    const operator = { type: 'service_account', project_id: 'cloud-project', auth_mode: 'impersonation',
      client_email: 'deploy@cloud-project.iam.gserviceaccount.com', service_account_unique_id: '123456789' };
    const adapter = new GcsStorageAdapter();
    await adapter.connect(operator);
    const context = { projectId: 'cloud-project' };
    await expect(adapter.getRuntimeEnv(environment(), context, 'bucket', 'documents', {
      connectionProvider: 'gcs', hostingProvider: 'railway',
    })).rejects.toThrow('will not copy');
    await expect(adapter.connect({ ...operator, private_key: 'unexpected' })).rejects.toThrow('Invalid Google Cloud Storage');
    await expect(adapter.observe(environment(), context)).rejects.toThrow('Not connected');
  });

  it('stops before listing buckets outside the bound environment project', async () => {
    const request = vi.fn<typeof fetch>();
    const adapter = new GcsStorageAdapter({ fetch: request });
    await adapter.connect({ credentials: serviceAccount });
    const env = environment();
    env.platformBindings = { provider: 'cloudrun', projectId: 'another-project', engine: { kind: 'opentofu', storage: ['documents'] } };
    await expect(adapter.observe(env, { projectId: 'cloud-project' })).rejects.toThrow('bound environment project');
    expect(request).not.toHaveBeenCalled();
  });

  it('inventories bounded buckets with durable project scope', async () => {
    const request = vi.fn(async () => json({ items: [
      { name: 'customer-documents', location: 'US-CENTRAL1' },
      { name: 'archive', location: 'US' },
    ] }));
    const adapter = new GcsStorageAdapter({
      fetch: request as typeof fetch,
      tokenProvider: async () => ({ token: 'token', email: 'service@example.com' }),
    });
    await adapter.connect({ projectId: 'cloud-project', credentials: serviceAccount });

    await expect(adapter.inspectStorageResources({ resource: 'storage', limit: 1 }))
      .resolves.toMatchObject({
        observation: 'present',
        resource: 'storage',
        storage: [{
          id: 'customer-documents',
          name: 'customer-documents',
          providerScope: { projectId: 'cloud-project' },
        }],
        truncated: true,
        partial: false,
      });
  });

  it('uses Google Application Default Credentials and the configured gcloud project', async () => {
    const tokenProvider = vi.fn(async () => ({ token: 'token', email: 'gcloud-user' }));
    const adapter = new GcsStorageAdapter({
      fetch: vi.fn() as typeof fetch,
      tokenProvider,
      defaultProjectProvider: async () => 'gcloud-project',
    });
    await adapter.connect({ authMode: 'default' });

    await expect(adapter.resolveObservationContext(
      'friend-app', environment(), 'us-central1'
    )).resolves.toMatchObject({
      receipt: { success: true },
      context: { projectId: 'gcloud-project' },
    });
    expect(tokenProvider).toHaveBeenCalledWith(
      { authMode: 'default' },
      null
    );

    await expect(adapter.getRuntimeEnv(
      environment(),
      { projectId: 'gcloud-project' },
      'managed-bucket',
      'documents'
    )).rejects.toThrow(/will not copy a local gcloud user session/);
  });

  it('accepts a service-account key file directly and derives its project', async () => {
    const adapter = new GcsStorageAdapter({
      fetch: vi.fn() as typeof fetch,
      tokenProvider: async () => ({ token: 'token', email: 'service@example.com' }),
    });
    await adapter.connect(JSON.parse(serviceAccount));

    await expect(adapter.resolveObservationContext(
      'friend-app', environment(), 'us-central1'
    )).resolves.toMatchObject({
      receipt: { success: true },
      context: { projectId: 'cloud-project' },
    });
  });

  it('observes only buckets labeled for the selected environment with usage', async () => {
    const request = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/storage/v1/b?')) return json({ items: [
        { name: 'managed', location: 'US-CENTRAL1', labels: { hypervibe_environment_id: 'environment-1', hypervibe_storage_name: 'documents' } },
        { name: 'unmanaged', labels: { owner: 'someone-else' } },
      ] });
      if (url.includes('/storage/v1/b/managed/o?')) return json({ items: [{ name: 'a.pdf', size: '42' }] });
      throw new Error(`unexpected request ${url}`);
    });
    const adapter = new GcsStorageAdapter({
      fetch: request as typeof fetch,
      tokenProvider: async () => ({ token: 'token', email: 'service@example.com' }),
    });
    await adapter.connect({ projectId: 'cloud-project', credentials: serviceAccount });
    const context = (await adapter.ensureContext('friend-app', environment())).context!;

    await expect(adapter.observe(environment(), context)).resolves.toEqual([expect.objectContaining({
      provider: 'gcs', externalId: 'managed', name: 'documents', region: 'us-central1',
      instanceScope: expect.objectContaining({ projectId: 'cloud-project' }),
      objectCount: 1, sizeBytes: 42, largestObjectSizesBytes: [42],
    })]);
  });

  it('turns inventory permission failures into explicit staged prepare guidance', async () => {
    const adapter = new GcsStorageAdapter({
      fetch: vi.fn(async () => json({ error: { message: 'storage.buckets.list denied' } }, 403)) as typeof fetch,
      tokenProvider: async () => ({ token: 'token', email: 'service@example.com' }),
    });
    await adapter.connect({ projectId: 'cloud-project', credentials: serviceAccount });

    await expect(adapter.inspectStorageResources({
      resource: 'storage',
      limit: 25,
    })).rejects.toThrow('adminAuth="default"');
  });

  it('provides GCS-native runtime and object transfer contracts', async () => {
    const request = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/o?') && !init?.method) return json({ items: [{ name: 'folder/a.pdf', size: '3' }] });
      if (url.includes('alt=media')) return new Response('pdf', { headers: { 'content-type': 'application/pdf', 'content-length': '3', 'x-goog-generation': '1', 'x-goog-metageneration': '1' } });
      // Reads freeze the native revision before streaming media, preserving metadata and stored bytes.
      if (url.includes('/o/folder%2Fa.pdf?') && !init?.method) return json({ name: 'folder/a.pdf', size: '3', generation: '1', metageneration: '1', contentType: 'application/pdf' });
      if (url.includes('/upload/storage/v1/') && init?.method === 'POST') return json({ name: 'folder/a.pdf' });
      if (url.includes('/storage/v1/') && init?.method === 'PATCH') return json({ name: 'folder/a.pdf' });
      throw new Error(`unexpected request ${init?.method ?? 'GET'} ${url}`);
    });
    const adapter = new GcsStorageAdapter({
      fetch: request as typeof fetch,
      tokenProvider: async () => ({ token: 'token', email: 'service@example.com' }),
    });
    await adapter.connect({ projectId: 'cloud-project', credentials: serviceAccount });
    const context = { projectId: 'cloud-project', environmentId: 'environment-1' };

    expect(adapter.runtimeEnvKeys('documents')).toEqual([
      'OBJECT_STORAGE_PROVIDER', 'OBJECT_STORAGE_BUCKET', 'GOOGLE_CLOUD_PROJECT',
      'GOOGLE_CLOUD_STORAGE_BUCKET', 'GOOGLE_CLOUD_CREDENTIALS_JSON',
    ]);
    await expect(adapter.getRuntimeEnv(environment(), context, 'managed', 'documents', {
      hostingProvider: 'railway', connectionProvider: 'gcs',
    })).resolves.toMatchObject({
      OBJECT_STORAGE_PROVIDER: 'gcs', GOOGLE_CLOUD_STORAGE_BUCKET: 'managed', GOOGLE_CLOUD_PROJECT: 'cloud-project',
    });
    const transfer = await adapter.openObjectTransfer(environment(), context, 'managed');
    await expect(transfer.list()).resolves.toEqual([{ key: 'folder/a.pdf', size: 3 }]);
    await expect(transfer.get('folder/a.pdf')).resolves.toMatchObject({ size: 3, contentType: 'application/pdf' });
    await transfer.put('folder/a.pdf', {
      body: new Blob(['pdf']), size: 3, contentType: 'application/pdf', metadata: { source: 'migration' },
    });
    expect(request.mock.calls.some(([, init]) => init?.method === 'PATCH'
      && String(init.body).includes('"metadata":{"source":"migration"}'))).toBe(true);
  });
});
