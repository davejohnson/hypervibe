import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionRepository } from '../../adapters/db/repositories/connection.repository.js';
import { EnvironmentRepository } from '../../adapters/db/repositories/environment.repository.js';
import { ProjectRepository } from '../../adapters/db/repositories/project.repository.js';
import { ServiceRepository } from '../../adapters/db/repositories/service.repository.js';
import { CloudRunAdapter } from '../../adapters/providers/gcp/cloudrun.adapter.js';
import { RailwayAdapter } from '../../adapters/providers/railway/railway.adapter.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import type { ISecretManagerAdapter } from '../../domain/ports/secretmanager.port.js';
import { secretManagerRegistry } from '../../domain/registry/secretmanager.registry.js';
import { adapterFactory } from '../../domain/services/adapter.factory.js';
import * as hostingEnv from '../../domain/services/hosting-env.service.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import { registerCommandRegistry } from '../../interfaces/mcp/adapter.js';
import { CommandRegistry } from '../../application/commands.js';
import { createToolContext } from '../../application/context.js';
import * as engineSecrets from '../../application/engine-secrets.js';
import * as pages from '../../application/local-paste-page.js';
import { acquireMigrationTargetLease } from '../../adapters/db/migration-target-lease.js';
import { registerHvSecretsTools } from '../hv-secrets.tools.js';
import { connectToolClient, setupToolDatabase } from './tool-client.js';
import { expectActionableConnectionSetup, parseToolEnvelope } from './tool-result.js';

beforeEach(setupToolDatabase);
afterEach(() => { vi.restoreAllMocks(); });

async function makeClient() {
  const server = new McpServer({ name: 'hv-secrets-test', version: '1.0.0' });
  const ctx = createToolContext();
  const commands = new CommandRegistry(ctx);
  registerHvSecretsTools(commands, ctx);
  registerCommandRegistry(server, commands);
  return connectToolClient(server, 'hv-secrets-test-client');
}

describe('reduced secret command surface', () => {
  it('copies only the reviewed outside key after local approval without disclosing it', async () => {
    const project = new ProjectRepository().create({ name: 'handoff' });
    const key = 'ACME_API_KEY';
    const env = { hosting: { provider: 'cloudrun' }, services: { web: {} } };
    new SpecStore().replace(project, projectSpecSchema.parse({ version: 1, project: project.name,
      environments: { staging: env, production: env },
      secrets: { [key]: { ownership: 'delegated', principal: 'studio', environments: ['staging', 'production'] } } }));
    const value = 'synthetic-credential-123';
    const read = vi.fn(async () => ({ value }));
    const write = vi.fn(async () => undefined);
    const page = pages.servePastePage;
    vi.spyOn(pages, 'servePastePage').mockImplementation(options => page({ ...options, waitMs: 0, openBrowser: () => {} }));
    let sourceVersion = '7';
    let targetVersion: string | undefined;
    vi.spyOn(engineSecrets, 'engineSecretStore').mockImplementation(async (_, owner, _spec, name) => {
      expect(owner.id).toBe(project.id);
      const source = name === 'staging';
      return { name: 'Google Secret Manager', observe: async () => source ? 'present' : 'absent',
        nativeSecretId: () => 'projects/' + name + '-app/secrets/acme',
        copyVersion: async () => source ? sourceVersion : targetVersion ?? null,
        readVersion: read, writeInitial: write, write: async () => { throw new Error('unexpected replacement'); } };
    });
    const t = await makeClient();
    try {
      const input = { project: project.name, action: 'copy', env: 'production', fromEnv: 'staging', key };
      for (const change of [{ key: 'OTHER_KEY' }, { fromEnv: 'production' }, { fromEnv: 'unrelated' },
        { action: 'collect' }, { action: 'reveal' }, { keys: [key] }, { service: 'web' }]) {
        expect((await t.call('hv_secrets', { ...input, ...change })).ok).toBe(false);
      }
      expect(pages.servePastePage).not.toHaveBeenCalled();
      const result = await t.call('hv_secrets', input);
      expect(result.data).toMatchObject({ status: 'needs_secrets', keys: [key] });
      const url = new URL(result.data.url);
      const html = await (await fetch(url)).text();
      for (const label of [key, 'staging-app', 'production-app', 'web']) expect(html).toContain(label);
      expect(html).not.toContain('type="password"');
      expect(read).not.toHaveBeenCalled();
      const csrf = html.match(/name="csrf" value="([^"]+)"/)?.[1];
      if (!csrf) throw new Error('Missing local confirmation token');
      expect(JSON.stringify(result)).not.toContain(csrf);
      const post = (origin = url.origin) => fetch(url, { method: 'POST', headers: { origin },
        body: new URLSearchParams({ csrf, copy: 'yes' }) });
      expect((await post('https://someone.invalid')).status).toBe(403);
      expect((await fetch(url, { method: 'POST', headers: { origin: url.origin },
        body: new URLSearchParams({ nonce: url.pathname.split('/').pop()!, copy: 'yes' }) })).status).toBe(400);
      expect((await fetch(url, { method: 'POST', headers: { origin: url.origin },
        body: new URLSearchParams({ csrf, token: 'forged' }) })).status).toBe(400);
      sourceVersion = '8';
      expect((await post()).ok).toBe(false);
      sourceVersion = '7';
      targetVersion = '1';
      expect((await post()).ok).toBe(false);
      expect(read).not.toHaveBeenCalled();
      targetVersion = undefined;
      const lease = acquireMigrationTargetLease(project.id, input.env);
      if (!lease) throw new Error('Could not claim test environment');
      try {
        expect((await post()).ok).toBe(false);
        expect(read).not.toHaveBeenCalled();
      } finally { lease.close(); }
      const saved = await post();
      expect(saved.ok).toBe(true);
      expect(JSON.stringify(result) + html + await saved.text()).not.toContain(value);
      await post();
      expect(read).toHaveBeenCalledWith(key, '7');
      expect(write).toHaveBeenCalledExactlyOnceWith(key, value, expect.any(Function));
    } finally { await t.close(); }
  });

  it.each(['cloudrun', 'aws', 'azure'])('hands the private page to the person for app keys on %s', async provider => {
    const project = new ProjectRepository().create({ name: 'customer-keys' });
    new SpecStore().replace(project, projectSpecSchema.parse({ version: 1, project: project.name,
      environments: { staging: { hosting: { provider }, services: { web: {} } } } }));
    const url = 'http://127.0.0.1:1234/connect/example';
    const key = 'STRIPE_SECRET_KEY';
    const keySetup = [{ key, recommendedSetupUrl: 'https://dashboard.stripe.com/apikeys', setupDocsUrl: 'https://docs.stripe.com/keys' }];
    vi.spyOn(engineSecrets, 'collectOutsideKeys').mockResolvedValue({ status: 'needs_secrets', keys: [key], url, keySetup, message: 'Waiting' });
    vi.spyOn(engineSecrets, 'revealGeneratedSecret').mockResolvedValue({ status: 'waiting', key: 'JWT_SECRET', url, message: 'Waiting' });
    const t = await makeClient();
    try {
      const args = { project: project.name, env: 'staging' };
      const collect = await t.call('hv_secrets', { ...args, action: 'collect', key });
      expect(collect.data).toMatchObject({ url, keySetup });
      expect(collect.agentInstruction.message).toContain('setupDocsUrl');
      expect(collect.agentInstruction.message).toContain('Never use browser automation');
      const reveal = await t.call('hv_secrets', { ...args, action: 'reveal', key: 'JWT_SECRET' });
      expect(reveal.data.url).toBe(url);
      expect(reveal.data.keySetup).toBeUndefined();
      expect(reveal.agentInstruction.message).not.toContain('setupDocsUrl');
      expect(reveal.agentInstruction.message).toContain('Never use browser automation');
    } finally { await t.close(); }
  });

  it.each(['cloudrun', 'aws', 'azure'])('rejects the retired actions before looking up credentials on %s', async provider => {
    const ctx = createToolContext();
    const project = ctx.repos.projects.create({ name: 'secret-actions', defaultPlatform: 'railway' });
    new SpecStore().replace(project, projectSpecSchema.parse({ version: 1, project: project.name,
      environments: { staging: { hosting: { provider }, services: { web: {} } } } }));
    const commands = new CommandRegistry(ctx);
    registerHvSecretsTools(commands, ctx);
    const resolve = vi.spyOn(ctx, 'resolveProjectOrThrow');
    for (const action of ['ages', 'rotate']) {
      const result = await commands.execute('hv_secrets', { project: project.name, env: 'staging', action });
      expect(result).toMatchObject({ ok: false, error: { code: 'VALIDATION', details: { fieldErrors: { action: expect.any(Array) } } } });
    }
    expect(resolve).not.toHaveBeenCalled();
    const schema = commands.get('hv_secrets')!.inputSchema;
    for (const action of ['collect', 'reveal']) expect(schema.safeParse({ env: 'staging', action, key: 'API_KEY' }).success).toBe(true);
  });

  it('lists sources by default and keeps secret managers read-only', async () => {
    const client = await makeClient();
    expect(await client.names()).toEqual(['hv_secrets']);
    const result = await client.call('hv_secrets');
    expect(result.ok).toBe(true);
    expect(result.data.sources).toContainEqual({ source: 'aws-secrets', status: 'missing' });
    expect(result.data.sources).toContainEqual({ source: 'github', status: 'missing' });
    expect(await client.names()).not.toContain('hv_secrets_sync');
    expect(await client.names()).not.toContain('hv_secrets_set');
    await client.close();
  });

  it('keeps project-only calls in source-list mode', async () => {
    const project = new ProjectRepository().create({ name: 'secret-list-app', defaultPlatform: 'railway' });
    const hostingRead = vi.spyOn(hostingEnv, 'readHostingEnvVars');
    const client = await makeClient();

    const result = await client.call('hv_secrets', { project: project.name });

    expect(result.ok).toBe(true);
    expect(result.data.project).toEqual({ id: project.id, name: project.name });
    expect(result.data.sources).toEqual(expect.any(Array));
    expect(hostingRead).not.toHaveBeenCalled();
    await client.close();
  });
});

describe('secret reads', () => {
  it('rejects cross-mode selectors instead of silently broadening a secret read', async () => {
    const t = await makeClient();

    const managerLookup = await t.call('hv_secrets', {
      provider: 'aws-secrets',
      path: 'apps/item',
      env: 'production',
    });
    expect(managerLookup.ok).toBe(false);
    expect(managerLookup.error.code).toBe('VALIDATION');
    expect(managerLookup.error.message).toContain('another secret mode');

    const list = await t.call('hv_secrets', {
      include: ['github'],
      env: 'production',
      service: 'web',
    });
    expect(list.ok).toBe(false);
    expect(list.error.code).toBe('VALIDATION');
    expect(list.error.message).toContain('hosting lookup options');
    await t.close();
  });

  it('returns project-scoped setup for a missing GitHub connection', async () => {
    const project = new ProjectRepository().create({
      name: 'secret-setup-app',
      gitRemoteUrl: 'https://github.com/davejohnson/secret-setup-app',
    });
    const client = await makeClient();

    const github = await client.call('hv_secrets', { project: project.name, include: ['github'] });
    expect(github.error.code).toBe('MISSING_CONNECTION');
    expectActionableConnectionSetup(github.error.details.connectionSetup, {
      provider: 'github',
      project: project.name,
      scope: 'davejohnson/secret-setup-app',
    });
    await client.close();
  });

  it('validates explicit project context for manager reads', async () => {
    new ProjectRepository().create({ name: 'known-project', defaultPlatform: 'railway' });
    const client = await makeClient();

    const result = await client.call('hv_secrets', {
      project: 'does-not-exist',
      provider: 'aws-secrets',
      path: 'apps/prod',
    });

    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('NOT_FOUND');
    expect(result.error.message).toContain('does-not-exist');
    expect(result.error.details.requestedProject).toBe('does-not-exist');
    expect(result.agentInstruction.action).toBe('continue');
    await client.close();
  });

  it('returns project-scoped hosting setup when its provider connection is unavailable', async () => {
    const project = new ProjectRepository().create({
      name: 'hosting-setup-app',
      defaultPlatform: 'railway',
      gitRemoteUrl: 'https://github.com/davejohnson/hosting-setup-app',
    });
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'staging',
      platformBindings: {
        provider: 'railway',
        projectId: 'railway-project',
        environmentId: 'railway-environment',
        services: { web: { serviceId: 'railway-service' } },
      },
    });
    new ServiceRepository().create({
      projectId: project.id,
      name: 'web',
      buildConfig: {},
      envVarSpec: {},
    });
    const client = await makeClient();

    const result = await client.call('hv_secrets', {
      project: project.name,
      env: 'staging',
      service: 'web',
    });

    expect(result.error.code).toBe('MISSING_CONNECTION');
    expectActionableConnectionSetup(result.error.details.connectionSetup, {
      provider: 'railway',
      project: project.name,
      scope: 'davejohnson/hosting-setup-app',
    });
    const automatic = await client.call('hv_secrets', { project: project.name, env: 'staging' });
    expect(automatic.error.message).toMatch(/selected web in staging automatically/i);
    expect(automatic.error.details.connectionSetup).toEqual(result.error.details.connectionSetup);
    new ConnectionRepository().create({ provider: 'railway', scope: 'davejohnson/hosting-setup-app',
      credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'fixture' }) });
    const pending = await client.call('hv_secrets', { project: project.name, env: 'staging' });
    expect(pending.error.code).toBe('MISSING_CONNECTION');
    expect(pending.error.message).toContain('action="verify"');
    expect(pending.error.details?.connectionSetup).toBeUndefined();
    expect(JSON.stringify(pending)).not.toContain('railway.com/account/tokens');
    await client.close();
  });

  it('reads masked settings from the exact deployed worker pool and refuses a replacement', async () => {
    const project = new ProjectRepository().create({ name: 'pool-read', defaultPlatform: 'cloudrun' });
    new ServiceRepository().create({ projectId: project.id, name: 'worker' });
    const saved = new EnvironmentRepository().create({ projectId: project.id, name: 'production',
      platformBindings: { provider: 'cloudrun', projectId: 'gcp-project', environmentId: 'us-west1',
        services: { worker: { workerPoolName: 'worker-abc', resourceUid: 'original', environmentLabel: 'production-id' } } } });
    const adapter = new CloudRunAdapter();
    await adapter.connectProjectOperator('gcp-project', 'us-west1', 'deploy@gcp-project.iam.gserviceaccount.com',
      'runtime@gcp-project.iam.gserviceaccount.com', async () => ({ token: 'test', expiresAt: Date.now() + 300_000 }));
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({ success: true, adapter });
    const name = 'projects/gcp-project/locations/us-west1/workerPools/worker-abc';
    const calls: string[] = [];
    let uid = 'original';
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      calls.push((init?.method ?? 'GET') + ' ' + String(input));
      return Response.json({ name, uid,
        labels: { 'managed-by': 'hypervibe', 'hv-environment': 'production-id', 'hv-service': 'worker' },
        template: { containers: [{ env: [
          { name: 'OPENAI_IDENTITY_PROVIDER_ID', value: 'private-identifier' },
          { name: 'DATABASE_URL', valueSource: { secretKeyRef: { secret: 'private-reference', version: '2' } } },
        ] }] },
      });
    });
    const client = await makeClient();
    try {
      const target = { project: project.name, env: saved.name };
      const explicit = await client.call('hv_secrets', { ...target, service: 'worker' });
      expect(explicit).toMatchObject({ ok: true, data: { service: 'worker', unresolvedKeys: ['DATABASE_URL'],
        vars: { OPENAI_IDENTITY_PROVIDER_ID: '[redacted]', DATABASE_URL: '[redacted]' } } });
      expect(JSON.stringify(explicit)).not.toContain('private-');
      expect(await client.call('hv_secrets', target)).toMatchObject({ ok: true, data: { service: 'worker' } });
      uid = 'replacement';
      const refused = await client.call('hv_secrets', target);
      expect(refused).toMatchObject({ ok: false });
      expect(JSON.stringify(refused)).not.toContain('private-');
      expect(calls).toEqual(Array(3).fill('GET https://run.googleapis.com/v2/' + name));
      new EnvironmentRepository().updatePlatformBindings(saved.id, {
        services: { worker: { workerPoolName: 'worker-abc', serviceId: 'previous' } },
      });
      for (const request of [target, { ...target, service: 'worker' }]) {
        expect(await client.call('hv_secrets', request)).toMatchObject({ ok: false, error: {
          message: expect.stringMatching(/multiple deployment identities/i),
        } });
      }
      expect(calls).toHaveLength(3);
    } finally {
      vi.unstubAllGlobals();
      await client.close();
    }
  });

  it('defaults masked reads to a deployed service in the requested environment and respects explicit services', async () => {
    const project = new ProjectRepository().create({ name: 'split-app', defaultPlatform: 'cloudrun' });
    const environments = new EnvironmentRepository();
    const services = new ServiceRepository();
    for (const name of ['staging-web', 'web', 'worker']) services.create({ projectId: project.id, name });
    environments.create({
      projectId: project.id, name: 'staging-gcp',
      platformBindings: { provider: 'cloudrun', services: { 'staging-web': { serviceId: 'staging-web-id' } } },
    });
    environments.create({
      projectId: project.id, name: 'production-gcp',
      platformBindings: { provider: 'cloudrun', services: {
        worker: { serviceId: 'worker-id', workloadKind: 'worker' }, web: { serviceId: 'web-id', workloadKind: 'web' },
      } },
    });
    const adapter = new CloudRunAdapter();
    const read = vi.spyOn(adapter, 'readProviderEnvironmentVariables').mockResolvedValue({ success: true, variables: {} });
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({ success: true, adapter });
    const client = await makeClient();
    const production = { project: project.name, env: 'production-gcp' };

    expect(await client.call('hv_secrets', { project: project.name, env: 'staging-gcp' }))
      .toMatchObject({ ok: true, data: { environment: 'staging-gcp', service: 'staging-web' } });
    expect(await client.call('hv_secrets', production))
      .toMatchObject({ ok: true, data: { environment: 'production-gcp', service: 'web' } });
    expect(await client.call('hv_secrets', { ...production, service: 'worker' }))
      .toMatchObject({ ok: true, data: { service: 'worker' } });
    expect(await client.call('hv_secrets', { ...production, service: 'staging-web' })).toMatchObject({ ok: false });
    expect(read.mock.calls.map(([{ environment, service }]) => [environment.name, service.name])).toEqual([
      ['staging-gcp', 'staging-web'], ['production-gcp', 'web'], ['production-gcp', 'worker'],
    ]);
    await client.close();
  });

  it('chooses the unique web workload across saved and spec services and identifies it even on failure', async () => {
    const project = new ProjectRepository().create({ name: 'store', defaultPlatform: 'cloudrun' });
    const env = 'pre-production';
    new EnvironmentRepository().create({ projectId: project.id, name: 'original', platformBindings: {
      provider: 'cloudrun', services: { web: { jobName: 'job' }, storefront: { serviceId: 'site' } },
    } });
    new ServiceRepository().create({ projectId: project.id, name: 'web' });
    new SpecStore().replace(project, projectSpecSchema.parse({
      version: 1, project: project.name, environmentNames: { original: env }, environments: { original: {
        hosting: { provider: 'cloudrun' }, services: { storefront: { workloadKind: 'web' }, future: {} },
      } },
    }));
    const adapter = new CloudRunAdapter();
    const read = vi.spyOn(adapter, 'readProviderEnvironmentVariables').mockResolvedValue({ success: true, variables: {} });
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({ success: true, adapter });
    const client = await makeClient();
    const args = { project: project.name, env };
    const raw = await client.rawCall('hv_secrets', args);
    const result = parseToolEnvelope(raw);
    expect(result).toMatchObject({ ok: true, data: { service: 'storefront', environment: env } });
    expect(result.hint).toMatch(/selected.*storefront.*pre-production.*only web/i);
    expect(JSON.stringify(raw.content)).toContain(result.hint);
    expect((await client.call('hv_secrets', { ...args, key: 'MISSING' })).error.message).toContain(result.hint);
    read.mockResolvedValueOnce({ success: false, error: 'Read failed.' });
    expect((await client.call('hv_secrets', args)).error.message).toContain(result.hint);
    read.mockRejectedValueOnce(new Error('Connection closed.'));
    expect((await client.call('hv_secrets', args)).error.message).toContain(result.hint);
    await client.close();
  });

  it.each(['web', 'worker', undefined] as const)('asks before reading ambiguous services with workload kind %s', async workloadKind => {
    const project = new ProjectRepository().create({ name: 'multiple', defaultPlatform: 'railway' });
    const env = 'rehearsal';
    new EnvironmentRepository().create({ projectId: project.id, name: env, platformBindings: {
      provider: 'railway', services: { checkout: { serviceId: 'checkout-id' }, web: { serviceId: 'other-id' }, future: {} },
    } });
    for (const name of ['checkout', 'web', 'future', 'elsewhere']) {
      new ServiceRepository().create({ projectId: project.id, name, buildConfig: { workloadKind } });
    }
    const adapter = new RailwayAdapter();
    vi.spyOn(adapter, 'readProviderEnvironmentVariables').mockResolvedValue({ success: true, variables: { APP_KEY: 'fixture' } });
    const provider = vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({ success: true, adapter });
    const client = await makeClient();
    const args = { project: project.name, env, key: 'APP_KEY' };
    const result = await client.call('hv_secrets', args);
    expect(result).toMatchObject({ ok: false, agentInstruction: { action: 'ask_user' },
      error: { code: 'VALIDATION', details: { environment: env, services: ['checkout', 'web'] } } });
    expect(result.error.message).toMatch(/Which service.*rehearsal.*checkout.*web.*\?/);
    expect(provider).not.toHaveBeenCalled();
    expect(await client.call('hv_secrets', { ...args, service: 'web' })).toMatchObject({
      ok: true, data: { service: 'web', vars: { APP_KEY: '[redacted]' } },
    });
    await client.close();
  });

  it('skips undeployed services when only the spec has service definitions', async () => {
    const project = new ProjectRepository().create({ name: 'spec-app', defaultPlatform: 'railway' });
    new EnvironmentRepository().create({
      projectId: project.id, name: 'production',
      platformBindings: { provider: 'railway', services: { api: {}, web: { serviceId: 'web-id' } } },
    });
    new SpecStore().replace(project, projectSpecSchema.parse({
      version: 1, project: project.name,
      environments: { production: { hosting: { provider: 'railway' }, services: { api: {}, web: {} } } },
    }));
    const adapter = new RailwayAdapter();
    vi.spyOn(adapter, 'readProviderEnvironmentVariables').mockResolvedValue({ success: true, variables: {} });
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({ success: true, adapter });
    const client = await makeClient();
    const result = await client.call('hv_secrets', { project: project.name, env: 'production' });
    expect(result).toMatchObject({ ok: true, data: { environment: 'production', service: 'web' } });
    expect(result.hint).toMatch(/selected.*web.*production.*only deployed/i);
    await client.close();
  });

  it('does not borrow a project service when the environment has no deployments', async () => {
    const project = new ProjectRepository().create({ name: 'empty-app', defaultPlatform: 'cloudrun' });
    new EnvironmentRepository().create({ projectId: project.id, name: 'production' });
    new ServiceRepository().create({ projectId: project.id, name: 'staging-web' });
    const getAdapter = vi.spyOn(adapterFactory, 'getProviderAdapter');
    const client = await makeClient();
    const result = await client.call('hv_secrets', { project: project.name, env: 'production' });
    expect(result.error).toMatchObject({ code: 'NOT_FOUND', message: 'No deployed service found in production.' });
    expect(getAdapter).not.toHaveBeenCalled();
    await client.close();
  });

  it('reports a provider reference as present with unreadable value rather than not found', async () => {
    const project = new ProjectRepository().create({ name: 'reference-app', defaultPlatform: 'cloudrun' });
    new EnvironmentRepository().create({ projectId: project.id, name: 'production', platformBindings: { provider: 'cloudrun', projectId: 'project-id', services: { web: { serviceId: 'web-id' } } } });
    new ServiceRepository().create({ projectId: project.id, name: 'web', buildConfig: {}, envVarSpec: {} });
    vi.spyOn(hostingEnv, 'readHostingEnvVars').mockResolvedValue({ success: true, provider: 'cloudrun', variables: {}, unresolvedKeys: ['API_KEY'] } as any);
    const client = await makeClient();
    const result = await client.call('hv_secrets', { project: project.name, env: 'production', service: 'web', key: 'API_KEY' });
    expect(result).toMatchObject({ ok: true, data: { vars: { API_KEY: expect.any(String) }, unresolvedKeys: ['API_KEY'] } });
    await client.close();
  });

  it('fully redacts hosting values', async () => {
    const project = new ProjectRepository().create({ name: 'hosting-read-app', defaultPlatform: 'railway' });
    new EnvironmentRepository().create({ projectId: project.id, name: 'staging' });
    new ServiceRepository().create({ projectId: project.id, name: 'web', buildConfig: {}, envVarSpec: {} });
    vi.spyOn(hostingEnv, 'readHostingEnvVars').mockResolvedValue({
      success: true,
      provider: 'railway',
      variables: { API_KEY: 'provider-secret-value' },
    });
    const client = await makeClient();

    const result = await client.call('hv_secrets', {
      project: project.name,
      env: 'staging',
      service: 'web',
    });

    expect(result.data.vars).toEqual({ API_KEY: '[redacted]' });
    expect(JSON.stringify(result)).not.toContain('provider-secret-value');
    await client.close();
  });

  it('requires explicit env before hosting-variable selectors', async () => {
    const project = new ProjectRepository().create({ name: 'hosting-selector-app', defaultPlatform: 'railway' });
    new ServiceRepository().create({ projectId: project.id, name: 'storefront' });
    new EnvironmentRepository().create({ projectId: project.id, name: 'live', platformBindings: {
      provider: 'railway', services: { storefront: { serviceId: 'site' } },
    } });
    const hostingRead = vi.spyOn(hostingEnv, 'readHostingEnvVars');
    const client = await makeClient();

    const result = await client.call('hv_secrets', {
      project: project.name,
      service: 'web',
    });

    expect(result.ok).toBe(false);
    expect(result.error).toMatchObject({
      code: 'VALIDATION',
      message: 'env is required for hosting-variable inspection.',
    });
    expect(result.hint).toContain('Use project alone to list secret sources');
    const blank = await client.call('hv_secrets', { project: project.name, env: ' ' });
    expect(blank.error?.code).toBe('VALIDATION');
    expect(hostingRead).not.toHaveBeenCalled();
    await client.close();
  });

  it('fully redacts manager values and never exposes mutation methods', async () => {
    const repo = new ConnectionRepository();
    const connection = repo.create({
      provider: 'aws-secrets',
      credentialsEncrypted: getSecretStore().encryptObject({ region: 'us-east-1', accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'secret' }),
    });
    repo.updateStatus(connection.id, 'verified');
    const getSecret = vi.fn(async () => ({ value: 'manager-secret-value', version: '3' }));
    const adapter: ISecretManagerAdapter = {
      name: 'aws-secrets',
      async connect() {},
      async verify() { return { success: true }; },
      getSecret,
      async listSecrets() { return []; },
    };
    vi.spyOn(secretManagerRegistry, 'createAdapter').mockReturnValue(adapter);
    const client = await makeClient();

    const result = await client.call('hv_secrets', {
      provider: 'aws-secrets',
      path: 'apps/prod',
      key: 'API_KEY',
      version: '3',
    });

    expect(result.data).toEqual({
      secretRef: 'aws-secrets://apps/prod#API_KEY@3',
      value: '[redacted]',
      present: true,
      version: '3',
    });
    expect(getSecret).toHaveBeenCalledWith('apps/prod', 'API_KEY', '3');
    expect(JSON.stringify(result)).not.toContain('manager-secret-value');
    expect('setSecret' in adapter).toBe(false);
    await client.close();
  });

  it('rejects empty manager selectors instead of treating them as omitted', async () => {
    const client = await makeClient();

    const result = await client.rawCall('hv_secrets', {
      provider: 'aws-secrets',
      path: '',
    });

    expect(result.isError).toBe(true);
    await client.close();
  });
});
