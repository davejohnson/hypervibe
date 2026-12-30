import { JWT } from 'google-auth-library';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import '../../adapters/providers/gcp/gcs.adapter.js';
import { CloudSqlAdapter } from '../../adapters/providers/gcp/cloudsql.adapter.js';
import { registerHvDbTools } from '../../tools/hv-db.tools.js';
import { CloudRunAdapter } from '../../adapters/providers/gcp/cloudrun.adapter.js';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { registerConnectionsTools } from '../../tools/connections.tools.js';
import { registerCoreTools } from '../../tools/core.tools.js';
import { SecretStore } from '../../adapters/secrets/secret-store.js';
import { registerLifecycleTools } from '../../tools/lifecycle.tools.js';
import { CommandRegistry } from '../commands.js';
import { createCommandContext } from '../context.js';
import { engineBucketName } from '../../domain/services/resource-names.js';
import * as signIn from '../../domain/services/cloud-prepare.execute.js';

const remote = 'https://github.com/acme/app.git';
const selected = 'prod-hv-app';
const defaultId = 'staging-hv-app';
let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'hv-inspect-gcp-'));
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '1');
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  SecretStore.resetInstance();
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(join(directory, 'test.db')).migrate();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  SecretStore.resetInstance();
  SqliteAdapter.resetInstance();
  rmSync(directory, { recursive: true, force: true });
});

function fixture(scopedProject?: string, declareTarget = true, repositoryProject = defaultId, keyless = false) {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'inspect-app', defaultPlatform: 'cloudrun', gitRemoteUrl: remote });
  const spec = { version: 1, project: project.name, environments: {
    staging: { hosting: { provider: 'cloudrun' }, services: { web: {} } },
    production: { hosting: { provider: 'cloudrun', ...(declareTarget ? { gcpProjectId: selected } : {}) }, services: { web: {} } },
  } };
  new ProjectSpecRepository().insert(project.id, 1, spec);
  for (const [name, projectId] of [['staging', defaultId], ['production', selected]] as const) {
    ctx.repos.environments.create({ projectId: project.id, name, platformBindings: { provider: 'cloudrun', projectId,
      environmentId: 'us-central1', region: 'us-central1', engine: { kind: 'opentofu', storage: ['documents'], database: { instanceName: 'app-db' } } } });
  }
  const connect = (scope: string, projectId: string) => {
    const credentialsEncrypted = ctx.secretStore.encryptObject({ projectId, credentials: JSON.stringify({
      type: 'service_account', project_id: projectId, client_email: `deployer@${projectId}.iam.gserviceaccount.com`,
      ...(keyless ? { auth_mode: 'impersonation', service_account_unique_id: '123456789' } : { private_key: 'unused-test-key' }),
    }) });
    for (const provider of ['cloudrun', 'cloudsql']) {
      const row = ctx.repos.connections.create({ provider, scope, credentialsEncrypted });
      ctx.repos.connections.updateStatus(row.id, 'verified');
    }
  };
  connect('acme/app', repositoryProject);
  if (scopedProject) connect('acme/app#gcp:' + selected, scopedProject);
  const read = vi.spyOn(CloudRunAdapter.prototype, 'observe').mockImplementation(async function(this: CloudRunAdapter) {
    return { provider: 'cloudrun', observedAt: new Date().toISOString(), projectExists: true,
      projectId: this.engineConnection().projectId, services: [], databases: [], partial: false, warnings: [] };
  });
  const commands = new CommandRegistry();
  registerLifecycleTools(commands, ctx);
  registerCoreTools(commands, ctx);
  registerConnectionsTools(commands, ctx);
  registerHvDbTools(commands, ctx);
  return {
    read,
    environments: ctx.repos.environments,
    production: ctx.repos.environments.findByProjectAndName(project.id, 'production')!,
    storage: () => commands.execute('hv_inspect', { provider: 'gcs', resource: 'storage', project: project.name, env: 'production', name: 'documents' }),
    bucketContext: async () => {
      const environment = ctx.repos.environments.findByProjectAndName(project.id, 'production')!;
      const resolved = await ctx.adapterFactory.getStorageOperations('gcs', project, { environment });
      return resolved.adapter?.resolveObservationContext?.(project.name, environment, 'us-central1');
    },
    requirements: (environment: string) => commands.execute('hv_connections', { project: project.name, view: 'requirements', environment }),
    checklist: () => commands.execute('hv_spec', { project: project.name }),
    inspect: (env: string) => commands.execute('hv_inspect', { provider: 'cloudrun', project: project.name, env }),
    verify: (scope: string, withProject = true) => commands.execute('hv_inspect', {
      provider: 'cloudrun', resource: 'connection', scope, ...(withProject ? { project: project.name } : {}),
    }),
    query: (env: string) => commands.execute('hv_db_query', { project: project.name, env, sql: 'SELECT 1' }),
  };
}

it('inspects keyless bucket usage only for the selected Google project and bound environment', async () => {
  const { production, storage } = fixture(selected, true, defaultId, true);
  const bucket = engineBucketName(selected, 'production', 'documents');
  vi.spyOn(signIn, 'getDefaultAdminAccessToken').mockResolvedValue('personal-test-token');
  const listed: string[] = [];
  vi.stubGlobal('fetch', async (input: string | URL | Request, init: RequestInit) => {
    const url = new URL(String(input));
    const auth = new Headers(init.headers).get('authorization');
    if (url.hostname === 'iamcredentials.googleapis.com' && url.pathname.endsWith('/123456789:generateAccessToken') && auth === 'Bearer personal-test-token')
      return Response.json({ accessToken: 'deployment-test-token', expireTime: new Date(Date.now() + 3600000).toISOString() });
    if (url.hostname !== 'storage.googleapis.com' || auth !== 'Bearer deployment-test-token') throw new Error('Wrong identity');
    const labels = { 'managed-by': 'hypervibe', 'hv-environment': production.id, 'hv-storage': 'documents' };
    if (url.pathname === '/storage/v1/b' && url.searchParams.get('project') === selected) return Response.json({ items: [
      { name: 'unbound', labels }, { name: 'other', labels: { ...labels, 'hv-environment': 'staging' } },
      { name: bucket, location: 'US-CENTRAL1', labels },
    ] });
    listed.push(url.pathname);
    return Response.json({ items: [{ name: 'confidential.pdf', size: '57' }] });
  });
  const result = await storage();
  expect(result).toMatchObject({ ok: true, data: { observed: { completeness: 'complete',
    storage: [{ name: 'documents', objectCount: 1, sizeBytes: 57, region: 'us-central1' }] } } });
  expect(listed).toEqual(['/storage/v1/b/' + bucket + '/o']);
  expect(JSON.stringify(result)).not.toMatch(/confidential|test-token/);
});

it('never falls back to a personal token when keyless bucket inspection is denied', async () => {
  const { storage } = fixture(selected, true, defaultId, true);
  vi.spyOn(signIn, 'getDefaultAdminAccessToken').mockResolvedValue('personal-test-token');
  const request = vi.fn(async () => new Response('denied', { status: 403 }));
  vi.stubGlobal('fetch', request);
  const result = await storage();
  expect(result).toMatchObject({ ok: false });
  expect(request).toHaveBeenCalledOnce();
  expect(JSON.stringify(result)).not.toContain('personal-test-token');
});

it.each([
  ['PAUSED', 'complete', true, 'PAUSED'],
  ['ENABLED', 'complete', true, 'ENABLED'],
  [undefined, 'complete', true, 'unknown'],
  ['unexpected-private-value', 'complete', true, 'unknown'],
  ['PAUSED', 'unknown', undefined, 'unknown'],
  ['PAUSED', 'complete', false, 'unknown'],
  ['ENABLED', 'complete', undefined, 'unknown'],
] as const)('separates a ready Cloud Run job from its %s trigger with %s coverage and target verification %s', async (schedulerState, services, schedulerTargetVerified, expected) => {
  const { read, inspect } = fixture(selected);
  const common = { customDomains: [], config: {}, envVarKeys: [], envVarHashes: {} };
  read.mockResolvedValueOnce({
    provider: 'cloudrun', observedAt: new Date().toISOString(), projectExists: true, projectId: selected,
    completeness: { services }, partial: services === 'unknown', warnings: [], databases: [],
    services: [
      { ...common, name: 'daily', externalId: 'daily-job', workloadKind: 'cron', status: 'running',
        maintenance: { state: 'unknown', providerState: { schedulerState, schedulerTargetVerified, privateDetail: 'do-not-emit' } } },
      { ...common, name: 'web', externalId: 'web', workloadKind: 'web', status: 'running' },
    ],
  });
  const result = await inspect('production');
  expect(result).toMatchObject({ ok: true, data: { observed: { services: [
    { name: 'daily', status: 'running', schedulerState: expected },
    { name: 'web' },
  ] } } });
  expect(result).not.toHaveProperty('data.observed.services.1.schedulerState');
  expect(JSON.stringify(result)).not.toMatch(/do-not-emit|unexpected-private-value|providerState/);
});

it('reports only verified Cloud Scheduler targets when the domain inventory is unreadable', async () => {
  const { read, inspect, environments, production } = fixture(selected, true, defaultId, true);
  read.mockRestore();
  vi.spyOn(signIn, 'getDefaultAdminAccessToken').mockResolvedValue('personal-test-token');
  const parent = `projects/${selected}/locations/us-central1`;
  const jobs = ['daily', 'hourly', 'redirected', 'foreign', 'missing', 'retired', 'replaced', 'no-uid', 'wrong-method'];
  environments.updatePlatformBindings(production.id, {
    services: Object.fromEntries(jobs.map(id => [id, { serviceId: id, jobName: id, resourceUid: id + '-uid' }])),
  });
  const unexpected: string[] = [];
  vi.stubGlobal('fetch', async (input: string | URL | Request, init: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === 'iamcredentials.googleapis.com' && url.pathname.endsWith('/123456789:generateAccessToken'))
      return Response.json({ accessToken: 'test-only', expireTime: new Date(Date.now() + 3600000).toISOString() });
    if ((init.method ?? 'GET') !== 'GET') unexpected.push('write ' + url.pathname);
    if (url.pathname.endsWith('/domainmappings')) return Response.json({ items: null });
    if (url.pathname === `/v2/${parent}/services`) return Response.json({ services: [] });
    if (url.pathname === `/v2/${parent}/workerPools`) return Response.json({ workerPools: [] });
    if (url.pathname === `/v2/${parent}/jobs`) return Response.json({ jobs: jobs.map(id => ({
      name: `${parent}/jobs/${id}`, labels: { 'hv-service': id },
      uid: id === 'no-uid' ? undefined : id === 'replaced' ? 'new-uid' : id + '-uid',
      ...(id === 'retired' && { deleteTime: '2026-01-01T00:00:00Z' }),
      terminalCondition: { type: 'Ready', state: 'CONDITION_SUCCEEDED' },
    })) });
    if (jobs.some(id => url.pathname === `/v2/${parent}/jobs/${id}/executions`)) return Response.json({ executions: [] });
    if (url.hostname === 'cloudscheduler.googleapis.com') {
      const id = jobs.find(name => url.pathname === `/v1/${parent}/jobs/${name}-schedule`);
      if (!id) unexpected.push(url.pathname);
      if (id === 'missing') return new Response(null, { status: 404 });
      return Response.json({
        name: `${id === 'foreign' ? 'projects/other/locations/us-central1' : parent}/jobs/${id}-schedule`,
        state: id === 'hourly' ? 'ENABLED' : 'PAUSED', schedule: '0 * * * *',
        httpTarget: { httpMethod: id === 'wrong-method' ? 'GET' : 'POST',
          uri: `https://run.googleapis.com/v2/${parent}/jobs/${id === 'redirected' ? 'daily' : id}:run` },
      });
    }
    unexpected.push(url.pathname);
    throw new Error('Unexpected request ' + url.pathname);
  });
  const result = await inspect('production');
  expect(unexpected).toEqual([]);
  expect(result).toMatchObject({ ok: true, data: { observed: {
    partial: true, completeness: { services: 'unknown' },
    services: [
      { name: 'daily', schedulerState: 'PAUSED' }, { name: 'hourly', schedulerState: 'ENABLED' },
      { name: 'redirected', schedulerState: 'unknown' }, { name: 'foreign', schedulerState: 'unknown' },
      { name: 'missing', schedulerState: 'unknown' }, { name: 'retired', schedulerState: 'unknown' },
      { name: 'replaced', schedulerState: 'unknown' }, { name: 'no-uid', schedulerState: 'unknown' },
      { name: 'wrong-method', schedulerState: 'unknown' },
    ],
  } } });
});

it('inspects two Cloud Run environments through their respective Google projects', async () => {
  const { inspect } = fixture(selected);
  expect(await inspect('staging')).toMatchObject({ ok: true, data: { observed: { projectId: defaultId } } });
  expect(await inspect('production')).toMatchObject({ ok: true, data: { observed: { projectId: selected } } });
});

it.each([undefined, defaultId])('stops before reading when the selected project has missing or mismatched access (%s)', async projectId => {
  const { inspect, read } = fixture(projectId);
  expect(await inspect('production')).toMatchObject({ ok: false, error: { code: 'MISSING_CONNECTION' } });
  expect(read).not.toHaveBeenCalled();
});

it('inspects and reports the matching repository connection for a pinned Google environment', async () => {
  const { inspect, requirements, query, verify } = fixture(undefined, true, selected);
  expect(await inspect('production')).toMatchObject({ ok: true, data: { observed: { projectId: selected } } });
  expect(await requirements('production')).toMatchObject({ ok: true, data: { connections: [
    { provider: 'cloudrun', scope: 'acme/app', status: 'verified' },
  ] } });
  const acquire = vi.spyOn(CloudSqlAdapter.prototype, 'acquireTemporaryDatabaseAccess')
    .mockRejectedValue(new Error('Stopped at the SQL connector boundary.'));
  expect(await query('production')).toMatchObject({ ok: false, error: { message: expect.stringContaining('SQL connector boundary') } });
  expect(acquire).toHaveBeenCalledOnce();
  // Explicit inspection of a connection row still requires that exact row.
  expect(await verify('acme/app#gcp:' + selected)).toMatchObject({ ok: false });
});

it('reports missing production access independently of verified staging access', async () => {
  const { checklist } = fixture();
  expect(await checklist()).toMatchObject({ ok: true, data: { connections: {
    required: expect.arrayContaining([
      expect.objectContaining({ provider: 'cloudrun', status: 'verified', environments: ['staging'] }),
      expect.objectContaining({ provider: 'cloudrun', status: 'missing', environments: ['production'] }),
    ]),
  } } });
});

it.each([
  [undefined, 'missing'], [defaultId, 'unverified'], [selected, 'verified'],
])('checks the native project of filtered production requirements (%s)', async (credentialProject, status) => {
  const { requirements } = fixture(credentialProject);
  expect(await requirements('production')).toMatchObject({ ok: true, data: { connections: [
    { provider: 'cloudrun', scope: 'acme/app#gcp:' + selected, environments: ['production'], status },
  ] } });
});

it('opens the SQL connector with production credentials for the bound production instance', async () => {
  const { query } = fixture(selected);
  const connect = vi.spyOn(CloudSqlAdapter.prototype, 'connect');
  const acquire = vi.spyOn(CloudSqlAdapter.prototype, 'acquireTemporaryDatabaseAccess')
    .mockRejectedValue(new Error('Stopped at the SQL connector boundary.'));
  expect(await query('production')).toMatchObject({ ok: false, error: { message: expect.stringContaining('SQL connector boundary') } });
  expect(connect).toHaveBeenCalledWith(expect.objectContaining({ projectId: selected }), expect.any(Function));
  expect(acquire).toHaveBeenCalledOnce();
});

it('stops before opening a SQL connector when only staging has access', async () => {
  const { query } = fixture();
  const acquire = vi.spyOn(CloudSqlAdapter.prototype, 'acquireTemporaryDatabaseAccess');
  expect(await query('production')).toMatchObject({ ok: false, error: { code: 'MISSING_CONNECTION' } });
  expect(acquire).not.toHaveBeenCalled();
});

it('uses production’s verified Cloud Run connection to inspect the GCS project for backup reads', async () => {
  const { bucketContext } = fixture(selected);
  vi.spyOn(JWT.prototype, 'getAccessToken').mockImplementation(async () => ({ token: 'test-only' }));
  expect(await bucketContext()).toMatchObject({ receipt: { success: true }, context: { projectId: selected } });
});

it('verifies an explicit connection scope using only the matching repository and Google project', async () => {
  const { verify } = fixture(selected);
  const reads: string[] = [];
  vi.spyOn(CloudRunAdapter.prototype, 'verify').mockImplementation(async function(this: CloudRunAdapter) {
    reads.push(this.engineConnection().projectId);
    return { success: true };
  });
  expect(await verify('acme/app#gcp:' + selected)).toMatchObject({ ok: true });
  expect(reads).toEqual([selected]);
  for (const scope of ['acme/app#gcp:missing-project', 'elsewhere/app#gcp:' + selected]) {
    expect(await verify(scope)).toMatchObject({ ok: false });
  }
  expect(await verify('acme/app#gcp:' + selected, false)).toMatchObject({ ok: false });
  expect(reads).toEqual([selected]);
});

it('stops inspecting a bound production environment after its selector is removed', async () => {
  const { inspect, read } = fixture(selected, false);
  expect(await inspect('production')).toMatchObject({ ok: false, error: { code: 'MISSING_CONNECTION' } });
  expect(read).not.toHaveBeenCalled();
});
