import { hashEnvValue } from '../../domain/ports/observe.port.js';
import * as setup from '../../domain/services/gcp-project-setup.service.js';
import * as accessGate from '../gcp-secret-scope.js';
import { iapAccessKey } from '../../adapters/providers/gcp/google-private-browser.js';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { createCommandContext } from '../context.js';
import * as domainPlanning from '../infrastructure-engine-domain.js';
import * as cloudPrepare from '../../domain/services/cloud-prepare.js';
import { applyInfrastructureEngine, gcpSecretStore, planGcpTeardown, planInfrastructureEngine, strayStateResources } from '../infrastructure-engine.js';
import { CloudRunAdapter } from '../../adapters/providers/gcp/cloudrun.adapter.js';
import { ConnectionRepository } from '../../adapters/db/repositories/connection.repository.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { CLOUD_PREPARE_PROFILES, QUEUE_PREPARE_ADDON } from '../../domain/services/cloud-prepare.js';
import * as cloudPreparation from '../../domain/services/cloud-prepare.execute.js';
import { launchEnvironment } from '../launch.js';
import { OpenTofuEngine } from '../../adapters/engine/opentofu/engine.js';
import * as install from '../../adapters/engine/opentofu/install.js';
import type { EngineConfiguration } from '../../domain/ports/infrastructure-engine.port.js';
import { CommandRegistry } from '../commands.js';
import { createToolContext } from '../context.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import { registerHvSecretsTools } from '../../tools/hv-secrets.tools.js';
vi.mock('../../adapters/providers/gcp/gcp-image-repository.js', async (original) => ({ ...await original<typeof import('../../adapters/providers/gcp/gcp-image-repository.js')>(),
  observeImageRepository: async () => ({ state: 'present' as const }) }));

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-outside-containers-'));
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'test.db')).migrate();
});
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllGlobals(); SqliteAdapter.resetInstance();
  rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'outside-containers', defaultPlatform: 'cloudrun' });
  project.gitRemoteUrl = 'https://github.com/example/outside-containers';
  const environment = ctx.repos.environments.create({ projectId: project.id, name: 'staging' });
  const labels = { 'managed-by': 'hypervibe', 'hv-environment': environment.id };
  const connections = new ConnectionRepository();
  const connection = connections.create({ provider: 'cloudrun', scope: 'example/outside-containers', credentialsEncrypted: getSecretStore().encryptObject({
    projectId: 'demo-project', runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com',
    credentials: JSON.stringify({ type: 'service_account', private_key: 'test-private-key', client_email: 'deploy@demo-project.iam.gserviceaccount.com' }),
  }) });
  connections.updateStatus(connection.id, 'verified');
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: {
    staging: { hosting: { provider: 'cloudrun' }, services: { web: {} } },
  }, secrets: { API_KEY: { ownership: 'delegated', principal: 'app-owner', environments: ['staging'] } } });
  vi.spyOn(CloudRunAdapter.prototype, 'engineAccessToken').mockResolvedValue('test-token');
  vi.spyOn(install, 'ensureEngineBinary').mockResolvedValue({ ok: true, binary: '/not-executed' });
  vi.spyOn(install, 'enginePluginCacheDir').mockReturnValue(directory);
  const configurations: EngineConfiguration[] = [];
  const enginePlan = vi.spyOn(OpenTofuEngine.prototype, 'plan').mockImplementation(async ({ configuration }) => {
    configurations.push(configuration);
    const segment = { id: 'engine-segment', engine: 'opentofu' as const, planDigest: 'a'.repeat(64), configurationDigest: 'b'.repeat(64), engineVersion: '1.13.9', providerVersions: { google: '8.9.0' } };
    return { ok: true, segmentId: segment.id, segment, planFile: '/not-executed', blockers: [], unmanagedDeletes: [],
      actions: Object.entries(configuration.resources).filter(([address]) => address.startsWith('google_secret_manager_secret.') || address.startsWith('google_cloud_run_v2_service.'))
        .map(([address, resource]) => ({ id: resource.actionId, type: 'create' as const, resource: { kind: resource.kind, name: resource.name, provider: 'gcp' }, verified: true, reason: 'engine preview', metadata: { engineSegment: { ...segment, addresses: [address] } } })),
    };
  });
  let state: 'absent' | 'unknown' | 'foreign' | 'empty' | 'ready' = 'absent';
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method) throw new Error('Plan and collection readiness must not mutate the provider.');
    if (url.includes('/secrets?')) return Response.json({ secrets: [] });
    if (state === 'unknown') return new Response('', { status: 403 });
    if (state === 'absent') return new Response('', { status: 404 });
    if (url.endsWith('/versions/latest')) return state === 'ready'
      ? Response.json({ state: 'ENABLED', name: `projects/demo-project/secrets/${/secrets\/([^/]+)\//.exec(url)![1]}/versions/7` })
      : new Response('', { status: 404 });
    return Response.json({ labels: state === 'foreign' ? { ...labels, 'hv-environment': 'other-environment' } : labels });
  });
  vi.stubGlobal('fetch', fetch);
  return { ctx, project, environment, spec, configurations, enginePlan, fetch, setState: (value: typeof state) => { state = value; } };
}

it('guides a queue owner to missing project setup without asking for queue access again', async () => {
  const { ctx, project, spec, enginePlan } = fixture();
  spec.environments.staging!.queues = { mail: {} };
  const profile = CLOUD_PREPARE_PROFILES.cloudrun;
  const record = { version: profile.version, preparedAt: '2026-01-01', gcpProjectId: 'demo-project',
    requiredApis: [...QUEUE_PREPARE_ADDON.requiredApis], requiredRoles: [...QUEUE_PREPARE_ADDON.requiredRoles] };
  const save = (base: boolean) => ctx.repos.projects.updatePolicies(project.id, () => ({ cloudPreparation: { cloudrun: {
    ...record, ...(base && { requiredApis: [...profile.requiredApis, ...record.requiredApis],
      requiredRoles: [...profile.requiredRoles, ...record.requiredRoles], artifactRepositoryRegions: ['us-central1'] }),
  } } }));
  const params = { project, spec, specRevision: 1, environmentName: 'staging' };
  const prepare = vi.spyOn(cloudPreparation, 'runCloudPrepare').mockResolvedValue({ success: true, mode: 'preview' });
  for (const priorQueueGrant of [false, true]) {
    if (priorQueueGrant) save(false);
    const plan = await planInfrastructureEngine(ctx, params);
    expect(plan).toMatchObject({ blocked: [expect.stringMatching(/project setup.*hv_launch/i)] });
    expect(JSON.stringify(plan)).not.toContain('queueAccess=');
    expect(await launchEnvironment(ctx, { ...params, stopAfter: 'prepare' })).toMatchObject({ status: 'needs_access', accessId: 'gcp-region' });
    expect(prepare.mock.lastCall?.[0]).not.toHaveProperty('queueAccess');
  }
  save(true);
  expect(await launchEnvironment(ctx, { ...params, stopAfter: 'prepare' })).toMatchObject({ status: 'ready' });
  await planInfrastructureEngine(ctx, params);
  expect(enginePlan).toHaveBeenCalled();
  ctx.repos.projects.updatePolicies(project.id, () => ({ cloudPreparation: { cloudrun: {
    ...record, requiredApis: profile.requiredApis, requiredRoles: profile.requiredRoles, artifactRepositoryRegions: ['us-central1'],
  } } }));
  expect(await planInfrastructureEngine(ctx, params)).toMatchObject({ blocked: [expect.stringContaining('queueAccess="lifecycle"')] });
  expect(await launchEnvironment(ctx, { ...params, stopAfter: 'prepare' })).toMatchObject({ status: 'needs_access', accessId: 'queues' });
  expect(prepare.mock.lastCall?.[0]).toMatchObject({ queueAccess: 'lifecycle', authorization: { mode: 'preview' } });
});

it('uses the owned native Google secret version when comparing a private runtime value', async () => {
  const f = fixture();
  const secret = 'projects/demo-project/secrets/hv-staging-api-key';
  const payload = { data: Buffer.from('synthetic-input').toString('base64') };
  const labels = { 'managed-by': 'hypervibe', 'hv-environment': f.environment.id };
  let enabled = true;
  let version = secret + '/versions/7';
  f.fetch.mockImplementation(async url => {
    if (url.endsWith(secret)) return Response.json({ name: secret, labels });
    if (url.endsWith(secret + '/versions/latest')) return Response.json({ name: secret + '/versions/7', state: enabled ? 'ENABLED' : 'DISABLED' });
    if (url.endsWith(secret + '/versions/7:access')) return Response.json({ name: version, payload });
    throw new Error('Unexpected request');
  });
  const store = await gcpSecretStore(f.ctx, f.project, f.spec, 'staging');
  if ('blocked' in store) throw new Error(store.blocked);
  expect(store.nativeSecretId!('API_KEY')).toBe(secret);
  expect(await store.inspectValueHash!('API_KEY')).toBe(hashEnvValue('synthetic-input'));
  version = 'projects/demo-project/secrets/another-app/versions/7';
  expect(await store.inspectValueHash!('API_KEY')).toBeUndefined();
  enabled = false;
  expect(await store.inspectValueHash!('API_KEY')).toBeUndefined();
});

it('only copies an owned outside version, and refuses a replacement at the last write check', async () => {
  const f = fixture();
  const secret = 'projects/demo-project/secrets/hv-staging-api-key';
  const version = secret + '/versions/7';
  const labels = { 'managed-by': 'hypervibe', 'hv-environment': f.environment.id, 'hv-imported': 'true' };
  let enabled = true;
  let received = version;
  f.fetch.mockImplementation(async (url, init) => {
    if (init?.method) throw new Error('Unexpected mutation');
    if (url.endsWith(secret)) return Response.json({ name: secret, labels });
    if (url.endsWith('/versions/latest')) return Response.json({ name: version, state: enabled ? 'ENABLED' : 'DISABLED' });
    if (url.endsWith('/versions/7:access')) return Response.json({ name: received, payload: { data: Buffer.from('synthetic').toString('base64') } });
    throw new Error('Unexpected request');
  });
  const store = await gcpSecretStore(f.ctx, f.project, f.spec, 'staging');
  if ('blocked' in store) throw new Error(store.blocked);
  expect(await store.copyVersion!('API_KEY')).toBe('7');
  expect(await store.readVersion!('API_KEY', '7')).toEqual({ value: 'synthetic' });
  expect(await store.readVersion!('API_KEY', '6')).toBeUndefined();
  received = 'projects/different/secrets/other/versions/7';
  expect(await store.readVersion!('API_KEY', '7')).toBeUndefined();
  enabled = false;
  expect(await store.copyVersion!('API_KEY')).toBeUndefined();
  expect(await store.writeInitial!('API_KEY', 'synthetic', () => true)).toBeDefined();
  enabled = true;
  labels['hv-imported'] = 'false';
  expect(await store.copyVersion!('API_KEY')).toBeUndefined();
  labels['hv-imported'] = 'true';
  labels['hv-environment'] = 'another-environment';
  expect(await store.copyVersion!('API_KEY')).toBeUndefined();
  expect(await store.readVersion!('API_KEY', '7')).toBeUndefined();
  expect(f.fetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
});

it('rechecks the Google project, reader restrictions and empty slot before adding the first version', async () => {
  const f = fixture();
  const path = '/secrets/hv-staging-api-key';
  const labels = { 'managed-by': 'hypervibe', 'hv-environment': f.environment.id };
  const gate = vi.spyOn(accessGate, 'gcpSecretScopeGate').mockResolvedValue({ active: true, identities: {}, warnings: [], unlocked: ['API_KEY'] });
  let project = 'projects/12345';
  let writes = 0;
  f.fetch.mockImplementation(async (url, init) => {
    if (url.includes('cloudresourcemanager.googleapis.com')) return Response.json({ name: 'projects/12345', projectId: 'demo-project', state: 'ACTIVE' });
    if (url.endsWith(path)) return Response.json({ name: project + path, labels });
    if (url.endsWith('/versions/latest')) return writes
      ? Response.json({ name: project + path + '/versions/1', state: 'ENABLED' }) : new Response('', { status: 404 });
    if (url.endsWith(':addVersion') && init?.method === 'POST') {
      writes++;
      return Response.json({ name: project + path + '/versions/' + writes });
    }
    throw new Error('Unexpected request');
  });
  const store = await gcpSecretStore(f.ctx, f.project, f.spec, 'staging');
  if ('blocked' in store) throw new Error(store.blocked);
  const save = (current = true) => store.writeInitial!('API_KEY', 'synthetic', () => current);
  expect(await store.copyVersion!('API_KEY')).toBeUndefined();
  expect(await save()).toBeDefined();
  gate.mockResolvedValue({ active: true, identities: {}, warnings: [] });
  expect(await store.copyVersion!('API_KEY')).toBeNull();
  project = 'projects/54321';
  expect(await store.copyVersion!('API_KEY')).toBeUndefined();
  expect(await save()).toBeDefined();
  project = 'projects/12345';
  expect(await save(false)).toBeDefined();
  expect(writes).toBe(0);
  expect(await save()).toBeUndefined();
  expect(await store.copyVersion!('API_KEY')).toBe('1');
  expect(await save()).toBeDefined();
  expect(writes).toBe(1);
});

it.each([true, false])('reconciles a lost initial save only against the exact Google version (matches %s)', async matches => {
  const f = fixture();
  const secret = 'projects/demo-project/secrets/hv-staging-api-key';
  const labels = { 'managed-by': 'hypervibe', 'hv-environment': f.environment.id };
  f.fetch.mockImplementation(async url => {
    if (url.endsWith(secret)) return Response.json({ name: secret, labels });
    if (url.endsWith('/versions/latest')) return new Response('', { status: 404 });
    if (url.endsWith(':addVersion')) throw new Error('Lost response');
    if (url.endsWith('/versions/1:access')) return Response.json({ name: secret + '/versions/' + (matches ? '1' : '2'),
      payload: { data: Buffer.from('synthetic').toString('base64') } });
    throw new Error('Unexpected request');
  });
  const store = await gcpSecretStore(f.ctx, f.project, f.spec, 'staging');
  if ('blocked' in store) throw new Error(store.blocked);
  const outcome = await store.writeInitial!('API_KEY', 'synthetic', () => true);
  expect(outcome === undefined).toBe(matches);
  expect(f.fetch.mock.calls.filter(([url]) => url.endsWith(':addVersion'))).toHaveLength(1);
  expect(f.fetch.mock.calls.some(([url]) => url.endsWith('/versions/latest:access'))).toBe(false);
});

it('takes a native backup request through the infrastructure planner and checks the previous owner before any relabel', async () => {
  const f = fixture();
  const spec = projectSpecSchema.parse({ version: 1, project: f.project.name, environments: {
    staging: { hosting: { provider: 'cloudrun' }, services: {}, database: { provider: 'cloudsql', version: 16, automatedBackups: true } },
  } });
  f.enginePlan.mockImplementation(async ({ configuration, verifyPlannedChanges }) => {
    const address = 'google_sql_database_instance.db';
    expect(configuration.resources[address]?.costAttributes).toContain('settings.*.backup_configuration.*.enabled');
    const sql = (configuration.files['cloudsql.tf.json'] as { resource: { google_sql_database_instance: { db: { name: string; project: string; region: string } } } }).resource.google_sql_database_instance.db;
    const instance = { name: sql.name, id: sql.name, project: sql.project, region: sql.region, database_version: 'POSTGRES_16', instance_type: 'CLOUD_SQL_INSTANCE',
      connection_name: `${sql.project}:${sql.region}:${sql.name}` };
    const labels = { 'managed-by': 'hypervibe', 'hv-environment': f.environment.id.toLowerCase() };
    const before = { ...instance, settings: [{ user_labels: { ...labels, 'hv-environment': 'someone-else' }, backup_configuration: [{ enabled: false, backup_tier: 'STANDARD' }] }] };
    const after = { ...instance, settings: [{ user_labels: labels, backup_configuration: [{ enabled: true, backup_tier: 'STANDARD' }] }] };
    expect(verifyPlannedChanges?.({ resource_changes: [{ address, change: { actions: ['update'], before, after } }] })).toBe(false);
    return { ok: false, stage: 'plan review', error: 'The saved engine plan does not match the reviewed change.' };
  });
  const result = await planInfrastructureEngine(f.ctx, { project: f.project, spec, specRevision: 1, environmentName: 'staging' });
  expect(result).toEqual({ blocked: [expect.stringMatching(/could not verify ownership/i)] });
  expect(f.enginePlan).toHaveBeenCalledOnce();
});

describe('resources left only in engine state by an apply that was cut off', () => {
  // Live 2026-11-20: the network dropped mid-apply; the engine had created the workloads and a bucket, Hypervibe had
  // recorded none of them, and every later plan stopped at "which this plan does not manage".
  const left = ['google_cloud_run_v2_worker_pool.worker', 'google_cloud_run_v2_worker_pool_iam_member.worker_waker', 'google_storage_bucket.storage_files', 'google_storage_bucket_iam_member.storage_files_runtime'];
  const cutOff = (f: ReturnType<typeof fixture>, extra: string[] = []) => f.enginePlan.mockImplementation(async ({ configuration }) => {
    f.configurations.push(configuration);
    const segment = { id: 'engine-segment', engine: 'opentofu' as const, planDigest: 'a'.repeat(64), configurationDigest: 'b'.repeat(64), engineVersion: '1.13.9', providerVersions: { google: '8.9.0' } };
    const unmanaged = [...left, ...extra].filter((address) => !configuration.resources[address]);
    const managed = [...new Map(left.filter((address) => configuration.resources[address]).map((address) => [configuration.resources[address]!.actionId, configuration.resources[address]!])).values()];
    return { ok: true, segmentId: segment.id, segment, planFile: '/not-executed', unmanagedDeletes: unmanaged,
      blockers: unmanaged.map((address) => `OpenTofu proposed delete for ${address}, which this plan does not manage.`),
      actions: managed.map((resource) => ({ id: resource.actionId, type: 'destroy' as const, resource: { kind: resource.kind, name: resource.name, provider: 'gcp' }, verified: true, reason: 'engine preview', metadata: { engineSegment: { ...segment, addresses: [] } } })) };
  });
  const params = (f: ReturnType<typeof fixture>) => ({ project: f.project, specRevision: 1, environmentName: 'staging',
    spec: projectSpecSchema.parse({ version: 1, project: f.project.name, environments: { staging: { hosting: { provider: 'cloudrun' }, services: { web: {} } } } }) });

  it('plans to remove a workload and a bucket the spec no longer has, although Hypervibe never recorded them', async () => {
    const f = fixture(); cutOff(f);
    const planned = await planInfrastructureEngine(f.ctx, params(f));
    if ('blocked' in planned) throw new Error(planned.blocked.join('; '));
    expect(planned.actions.filter((action) => action.type === 'destroy').map((action) => action.id).sort()).toEqual(['service:worker', 'storage:files']);
    expect(f.enginePlan).toHaveBeenCalledTimes(2);
  });

  it('leaves a workload the spec still has to the ordinary plan', async () => {
    const f = fixture(); cutOff(f);
    const kept = params(f);
    kept.spec.environments.staging!.services.worker = { workloadKind: 'worker', startCommand: 'node worker.js' } as never;
    const planned = await planInfrastructureEngine(f.ctx, kept);
    if ('blocked' in planned) throw new Error(planned.blocked.join('; '));
    // Declared by the spec, so it is managed and was never an unmanaged delete; only the bucket is retired.
    expect(f.configurations.at(-1)!.resources['google_storage_bucket.storage_files']).toMatchObject({ actionId: 'storage:files', dataBearing: true });
    expect(f.configurations.at(-1)!.resources['google_cloud_run_v2_worker_pool.worker']).toMatchObject({ actionId: 'service:worker' });
  });

  it('still blocks when the state holds something that is not a workload, bucket or queue', async () => {
    const f = fixture(); cutOff(f, ['google_compute_network.other']);
    expect(await planInfrastructureEngine(f.ctx, params(f))).toMatchObject({ blocked: [expect.stringContaining('google_compute_network.other')] });
  });

  it('names only workloads, buckets and queues by their own address, never their companions or the database', () => {
    expect(strayStateResources(['google_cloud_run_v2_service.web', 'google_cloud_run_v2_job.nightly_report', 'google_cloud_run_v2_service_iam_member.web_public',
      'google_storage_bucket.storage_user_files', 'google_pubsub_topic.queue_jobs', 'google_sql_database_instance.db']))
      .toEqual({ queues: ['jobs'], services: ['web', 'nightly-report'], storage: ['user-files'] });
  });
});

describe('Google Cloud teardown plan', () => {
  it('refuses a saved teardown if the service received private browser access after planning', async () => {
    const f = fixture();
    f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { services: { web: { serviceId: 'web-1' } }, engine: { kind: 'opentofu' } });
    const original = f.enginePlan.getMockImplementation();
    if (!original) throw new Error('Missing test engine');
    f.enginePlan.mockImplementation(async input => {
      const result = await original(input);
      if (!result.ok) return result;
      return { ...result, actions: result.actions.map(action => ({ ...action, type: 'destroy' as const })) };
    });
    const params = { project: f.project, spec: f.spec, specRevision: 1, environmentName: 'staging' };
    const planned = await planGcpTeardown(f.ctx, params);
    if ('blocked' in planned) throw new Error(planned.blocked.join(', '));
    const key = iapAccessKey('us-central1', 'web-1');
    vi.spyOn(setup, 'getGcpProjectSetupContribution').mockImplementation((_id, _target, id) => id === key
      ? { files: {}, resources: { ['google_iap_web_cloud_run_service_iam_member.' + key]: { actionId: 'web', kind: 'project', name: 'web' } } }
      : undefined);
    const apply = vi.spyOn(OpenTofuEngine.prototype, 'apply').mockRejectedValue(new Error('unexpected apply'));
    const result = await applyInfrastructureEngine(f.ctx, { ...params, planId: planned.planRunId,
      confirmActions: planned.confirmActions });
    expect(result).toMatchObject({ kind: 'blocked', reason: expect.stringContaining('Revoke') });
    expect(apply).not.toHaveBeenCalled();
  });
  it('plans toward an emptied environment: buckets are emptied first, everything recorded is removed, and a last step checks nothing is left', async () => {
    const f = fixture();
    f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { services: { web: { serviceId: 'web-1' } },
      engine: { kind: 'opentofu', storage: ['files'], secrets: ['hv-staging-legacy-key'], importedSecrets: ['LEGACY_KEY'] } });
    const prefix = 'projects/demo-project/locations/us-central1/';
    const deleted = [
      { type: 'google_cloud_scheduler_job', id: prefix + 'jobs/managed-schedule' },
      { type: 'google_workflows_workflow', id: prefix + 'workflows/managed-waker' },
      { type: 'google_pubsub_subscription', id: 'projects/demo-project/subscriptions/managed-subscription' },
    ];
    f.enginePlan.mockImplementation(async ({ configuration, verifyPlannedChanges }) => {
      const row = ({ type, id }: typeof deleted[number], operation: string) => ({ type, address: type + '.resource', mode: 'managed',
        change: { actions: [operation], before: { id } } });
      expect(() => verifyPlannedChanges!({ resource_changes: [row({ ...deleted[0]!, id: 'projects/other/locations/europe-west1/jobs/mismatch' }, 'delete')] }))
        .toThrow('reviewed Google project and region');
      expect(verifyPlannedChanges!({ resource_changes: [...deleted.map(target => row(target, 'delete')),
        row({ ...deleted[0]!, id: prefix + 'jobs/retained' }, 'no-op')] })).toBe(true);
      f.configurations.push(configuration);
      const segment = { id: 'engine-segment', engine: 'opentofu' as const, planDigest: 'a'.repeat(64), configurationDigest: 'b'.repeat(64), engineVersion: '1.13.9', providerVersions: { google: '8.9.0' } };
      const mapped = [...new Map(Object.values(configuration.resources).map((resource) => [resource.actionId, resource])).values()]
        .filter((resource) => !resource.actionId.startsWith('secret-runtime-access:'));
      return { ok: true, segmentId: segment.id, segment, planFile: '/not-executed', blockers: [], unmanagedDeletes: [],
        actions: mapped.map((resource) => ({ id: resource.actionId, type: 'destroy' as const, resource: { kind: resource.kind, name: resource.name, provider: 'gcp' }, verified: true, reason: 'engine preview', metadata: { engineSegment: { ...segment, addresses: [] } } })) };
    });
    const planned = await planGcpTeardown(f.ctx, { project: f.project, spec: f.spec, specRevision: 1, environmentName: 'staging' });
    if ('blocked' in planned) throw new Error(planned.blocked.join('; '));
    const saved = f.ctx.repos.runs.findById(planned.planRunId)!;
    expect(saved.plan).toMatchObject({ engine: { teardownResourceIds: deleted.map(target => target.id) } });
    const ids = planned.actions.map((action) => action.id);
    expect(ids[0]).toBe('storage-empty:files');
    expect(ids.at(-1)).toBe('cleanup:leftovers');
    expect(ids).toEqual(expect.arrayContaining(['service:web', 'storage:files']));
    expect(planned.actions.find((action) => action.id === 'storage:files')!.dependsOn).toContain('storage-empty:files');
    expect(planned.actions[0]).toMatchObject({ dataBearing: true, requiresConfirm: true, metadata: { bucket: expect.stringMatching(/staging-files$/), environmentLabel: f.environment.id.toLowerCase() } });
    expect(planned.actions.at(-1)).toMatchObject({ requiresConfirm: true, dependsOn: expect.arrayContaining(['storage-empty:files', 'service:web', 'storage:files']),
      metadata: { workloads: [{ name: 'web', kind: 'services', resource: 'web-1' }], buckets: [expect.stringMatching(/staging-files$/)] } });
    // Nothing the spec declares is kept: no service is configured and the delegated secret no longer targets the environment.
    expect(ids).not.toContain('secret-container:hv-staging-api-key');
    // A value imported during a migration is not kept either: its container is mapped for removal but no longer declared.
    expect(ids).toContain('secret-container:hv-staging-legacy-key');
    expect(JSON.stringify(f.configurations.at(-1)!.files)).not.toContain('hv-staging-legacy-key');
    expect(f.configurations.at(-1)!.resources['google_cloud_run_v2_service.web']).toMatchObject({ actionId: 'service:web' });
    expect(planned.warnings[0]).toContain('cannot be undone');
    // The saved spec still has the environment until the last step runs.
    expect(f.spec.environments.staging!.services.web).toBeDefined();
  });

  it('refuses while the environment still has a custom domain', async () => {
    const f = fixture();
    const spec = projectSpecSchema.parse({ version: 1, project: f.project.name, environments: { staging: { hosting: { provider: 'cloudrun' }, domain: 'app.example.com', services: { web: {} } } } });
    expect(await planGcpTeardown(f.ctx, { project: f.project, spec, specRevision: 1, environmentName: 'staging' })).toMatchObject({ blocked: [expect.stringContaining('custom domains')] });
    expect(f.enginePlan).not.toHaveBeenCalled();
  });
});

describe('outside keys under the engine container boundary', () => {
  it('plans containers before collecting values, then wires only the exact saved version', async () => {
    const f = fixture();
    const params = { project: f.project, spec: f.spec, specRevision: 1, environmentName: 'staging' };
    const first = await planInfrastructureEngine(f.ctx, params);
    expect(first).not.toHaveProperty('blocked');
    if ('blocked' in first) throw new Error(first.blocked.join('; '));
    expect(first.actions).toContainEqual(expect.objectContaining({ id: 'secret-container:hv-staging-api-key' }));
    expect(first.actions.find(action => action.id === 'secret:API_KEY')).toBeUndefined();
    expect(JSON.stringify(f.configurations[0]!.files['cloudrun.tf.json'])).not.toContain('secret_key_ref');
    f.setState('empty');
    expect(await planInfrastructureEngine(f.ctx, params)).toMatchObject({ blocked: [expect.stringContaining('hv_secrets')], missingOutsideKeys: ['API_KEY'] });
    expect(f.enginePlan).toHaveBeenCalledOnce();
    f.setState('ready');
    expect(await planInfrastructureEngine(f.ctx, params)).not.toHaveProperty('blocked');
    expect(JSON.stringify(f.configurations.at(-1)!.files['cloudrun.tf.json'])).toContain('"version":"7"');
    expect(f.fetch.mock.calls.every(([, init]) => !init?.method)).toBe(true);
  });

  it('never gives a private package token to running services', async () => {
    const f = fixture();
    const spec = projectSpecSchema.parse({ ...f.spec, secrets: { NODE_AUTH_TOKEN: f.spec.secrets!.API_KEY } });
    f.setState('ready');
    const planned = await planInfrastructureEngine(f.ctx, { project: f.project, spec, specRevision: 1, environmentName: 'staging' });
    if ('blocked' in planned) throw new Error(planned.blocked.join('; '));
    expect(JSON.stringify(f.configurations.at(-1)!.files['cloudrun.tf.json'])).not.toContain('secret_key_ref');
  });

  it('plans without a value for a key declared required: false, and leaves it out of the services', async () => {
    const f = fixture();
    const spec = projectSpecSchema.parse({ ...f.spec, secrets: { API_KEY: { ...f.spec.secrets!.API_KEY, required: false } } });
    f.setState('empty');
    const planned = await planInfrastructureEngine(f.ctx, { project: f.project, spec, specRevision: 1, environmentName: 'staging' });
    expect(planned).not.toHaveProperty('blocked');
    expect(JSON.stringify(f.configurations.at(-1)!.files['cloudrun.tf.json'])).not.toContain('secret_key_ref');
  });

  it('keeps the running app’s secret version and access grant while a replacement value is waiting for import', async () => {
    const f = fixture();
    f.spec.environments.staging!.hosting.gcpRuntimeSecretGrants = 'per-secret';
    f.setState('ready');
    const params = { project: f.project, spec: f.spec, specRevision: 1, environmentName: 'staging' };
    f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { engine: { pendingImportedSecrets: ['API_KEY'] } });
    const plan = await planInfrastructureEngine(f.ctx, params);
    if ('blocked' in plan) throw new Error(plan.blocked.join(', '));
    // Captured from 823a010e before the import was requested, with the same enabled secret version.
    const previous = JSON.parse(readFileSync(new URL('./fixtures/gcp-before-secret-import.json', import.meta.url), 'utf8'));
    expect(f.configurations.at(-1)!.files).toMatchObject(previous);

    f.setState('foreign');
    expect(await planInfrastructureEngine(f.ctx, params)).toMatchObject({ blocked: [expect.stringContaining('ownership')] });
    expect(f.configurations).toHaveLength(1);
  });

  it.each(['absent', 'empty'] as const)('keeps an %s secret out of the app until its migration value arrives', async state => {
    const f = fixture();
    f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { engine: { pendingImportedSecrets: ['API_KEY'] } });
    f.setState(state);
    const planned = await planInfrastructureEngine(f.ctx, { project: f.project, spec: f.spec, specRevision: 1, environmentName: 'staging' });
    expect(planned).not.toHaveProperty('blocked');
    expect(JSON.stringify(f.configurations.at(-1)!.files['cloudrun.tf.json'])).not.toContain('secret_key_ref');
  });

  it('leaves a new import out of the app even if an owned container already has a version', async () => {
    const f = fixture();
    f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { engine: { pendingImportedSecrets: ['NEW_IMPORT'] } });
    f.setState('ready');
    const plan = await planInfrastructureEngine(f.ctx, { project: f.project, spec: f.spec, specRevision: 1, environmentName: 'staging' });
    expect(plan).not.toHaveProperty('blocked');
    const web = JSON.stringify(f.configurations.at(-1)!.files['cloudrun.tf.json']);
    expect(web).toContain('"API_KEY"');
    expect(web).not.toContain('NEW_IMPORT');
  });

  it.each(['absent', 'unknown', 'foreign'] as const)('blocks collection before opening a page for %s containers', async (state) => {
    const f = fixture(); f.setState(state);
    const store = await gcpSecretStore(f.ctx, f.project, f.spec, 'staging');
    expect(store).toHaveProperty('blocked');
    expect(f.fetch.mock.calls.every(([, init]) => !init?.method)).toBe(true);
  });

  it('sends the agent straight to a plan, in plain words, when the keys have nowhere to be saved yet', async () => {
    const f = fixture(); f.setState('absent');
    f.ctx.repos.projects.update(f.project.id, { gitRemoteUrl: f.project.gitRemoteUrl });
    new SpecStore().replace(f.project, f.spec);
    const registry = new CommandRegistry();
    registerHvSecretsTools(registry, createToolContext());
    const result = await registry.execute('hv_secrets', { project: f.project.name, env: 'staging', action: 'collect' });
    expect(result).toMatchObject({ ok: false, agentInstruction: { action: 'continue', message: expect.stringContaining('No decision from the user is needed') }, next: ['hv_plan'],
      error: { details: { suggestedCall: { command: 'hv_plan', input: { project: f.project.name, env: 'staging', scope: 'infrastructure' } } } } });
    expect(JSON.stringify(result)).not.toMatch(/secret container|OpenTofu/i);
    expect(JSON.stringify(result)).toContain('API_KEY');
  });

  it.each(['unknown', 'foreign'] as const)('still stops for the user when the secret store is %s', async (state) => {
    const f = fixture(); f.setState(state);
    f.ctx.repos.projects.update(f.project.id, { gitRemoteUrl: f.project.gitRemoteUrl });
    new SpecStore().replace(f.project, f.spec);
    const registry = new CommandRegistry();
    registerHvSecretsTools(registry, createToolContext());
    expect(await registry.execute('hv_secrets', { project: f.project.name, env: 'staging', action: 'collect' }))
      .toMatchObject({ ok: false, agentInstruction: { action: 'stop_and_report' } });
  });

  it('collects only after ownership is verified and rechecks that boundary on observe', async () => {
    const f = fixture(); f.setState('empty');
    const store = await gcpSecretStore(f.ctx, f.project, f.spec, 'staging');
    if ('blocked' in store) throw new Error(store.blocked);
    expect(await store.observe('API_KEY')).toBe('absent');
    f.setState('ready');
    expect(await store.observe('API_KEY')).toBe('present');
    f.setState('foreign');
    expect(await store.observe('API_KEY')).toHaveProperty('unknown');
  });
});

it('plans separate Cloud Run claims and keeps the exact DNS selection for each hostname', async () => {
  const f = fixture();
  const dns = (name: string, id: string) => ({ provider: 'gcp', connectionScope: `dns/${id}`, zone: { id, name, projectId: 'dns-project' } });
  const desired = projectSpecSchema.parse({ ...f.spec, secrets: {}, environments: { staging: { ...f.spec.environments.staging,
    domain: 'api-test.example.com', dns: dns('example.com', 'example-zone'),
    domains: [{ domain: 'api.test-example.com', dns: dns('test-example.com', 'test-zone') }, { domain: 'app.other.org', dns: dns('other.org', 'other-zone') }] } } });
  vi.spyOn(domainPlanning, 'planDomain').mockResolvedValue({ before: [], after: [], mappingPresent: false, ownershipPresent: true });
  const plan = await planInfrastructureEngine(f.ctx, { project: f.project, spec: desired, specRevision: 1, environmentName: 'staging' });
  if ('blocked' in plan) throw new Error(plan.blocked.join(' '));
  const config = f.configurations.at(-1)!;
  const mappings = (config.files['cloudrun.tf.json'] as any).resource.google_cloud_run_domain_mapping;
  expect(Object.values(mappings).map((row: any) => row.name).sort()).toEqual(['api-test.example.com', 'api.test-example.com', 'app.other.org']);
  expect(new Set(Object.values(mappings).map((row: any) => row.spec[0].route_name)).size).toBe(1);
  expect(f.ctx.repos.runs.findById(plan.planRunId)?.plan).toMatchObject({ engine: { domainClaims: {
    'api-test.example.com': { owner: 'gcp-domain', connectionScope: 'dns/example-zone', zone: { zoneId: 'example-zone' } },
    'app.other.org': { owner: expect.stringMatching(/^gcp-domain-[a-f0-9]+$/), connectionScope: 'dns/other-zone', zone: { zoneId: 'other-zone' } },
  } } });
});

it.each(['example.com', 'other.org'])('keeps an existing primary DNS owner when a new primary in %s is selected', async zoneName => {
  const f = fixture();
  const old = 'a.example.com'; const next = `b.${zoneName}`;
  const selection = (name: string) => ({ provider: 'gcp', zone: { id: name.split('.')[0]!, name, projectId: 'dns-project' } });
  f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { engine: { kind: 'opentofu', domains: [old], domainClaims: {
    [old]: { zone: { provider: 'gcp', zoneName: 'example.com', zoneId: 'example', scope: { projectId: 'dns-project' } } },
  } } });
  const spec = projectSpecSchema.parse({ ...f.spec, secrets: {}, environments: { staging: { ...f.spec.environments.staging,
    domain: next, dns: selection(zoneName), domains: [{ domain: old, dns: selection('example.com') }] } } });
  vi.spyOn(domainPlanning, 'planDomain').mockResolvedValue({ before: [], after: [], ownershipPresent: true });
  const plan = await planInfrastructureEngine(f.ctx, { project: f.project, spec, specRevision: 2, environmentName: 'staging' });
  if ('blocked' in plan) throw new Error(plan.blocked.join(' '));
  expect(f.ctx.repos.runs.findById(plan.planRunId)?.plan).toMatchObject({ engine: { domainClaims: {
    [old]: { owner: 'gcp-domain', zone: { zoneName: 'example.com' } }, [next]: { owner: expect.stringMatching(/^gcp-domain-[a-f0-9]+$/), zone: { zoneName } },
  } } });
  expect(f.configurations.at(-1)!.resources['google_cloud_run_domain_mapping.domain_a_example_com']?.name).toBe(old);
});

it('asks for the Redis version of a cache Google would create, and never for one that exists', async () => {
  const f = fixture();
  const cache = (version?: string, region?: string) => projectSpecSchema.parse({ version: 1, project: f.project.name, environments: {
    staging: { hosting: { provider: 'cloudrun' }, services: {}, cache: { provider: 'memorystore', region, ...(version && { version }) } },
  } });
  const reports = (reason: string) => vi.spyOn(OpenTofuEngine.prototype, 'plan').mockImplementation(async ({ configuration }) => {
    f.configurations.push(configuration);
    return { ok: true, segmentId: 's', planFile: '/not-executed', blockers: [], unmanagedDeletes: [], actions: configuration.resources['google_redis_instance.cache']
      ? [{ id: 'cache:redis', type: reason.includes('create') ? 'create' as const : 'update' as const, resource: { kind: 'cache', name: 'redis', provider: 'gcp' }, verified: true, reason }] : [] } as never;
  });
  vi.spyOn(cloudPrepare, 'isCloudPreparedForCache').mockReturnValue(true);
  const planned = (version?: string, region?: string) => planInfrastructureEngine(f.ctx, { project: f.project, spec: cache(version, region), specRevision: 1, environmentName: 'staging' });
  reports('OpenTofu will create google_redis_instance.cache.');
  const issue = expect.stringMatching(/cache.*europe-west2.*us-central1/i);
  expect(await planned('8.0', 'europe-west2')).toEqual({ blocked: [issue] });
  expect(await planned()).toEqual({ blocked: [expect.stringMatching(/^The new cache for staging needs a Redis version, and Hypervibe has no default version\. Agent: do not ask the user to pick\. Find Google's current stable version.*environments\.staging\.cache\.version/)] });
  expect(await planned('8.0')).not.toHaveProperty('blocked');
  expect(JSON.stringify(f.configurations.at(-1)!.files)).toContain('"redis_version":"REDIS_8_0"');
  // An upgrade must not break an unchanged app: a cache that exists without a recorded version plans as before.
  reports('OpenTofu will update google_redis_instance.cache.');
  expect(await planned('8.0', 'europe-west2')).toMatchObject({ warnings: expect.arrayContaining([issue]) });
  expect(await planned()).not.toHaveProperty('blocked');
  expect(JSON.stringify(f.configurations.at(-1)!.files)).toContain('"redis_version":"REDIS_7_2"');
});

it('asks for the PostgreSQL version of a new server of its own instead of assuming one', async () => {
  const f = fixture();
  const spec = projectSpecSchema.parse({ version: 1, project: f.project.name, environments: {
    staging: { hosting: { provider: 'cloudrun' }, services: {}, database: { provider: 'cloudsql' } },
  } });
  const result = await planInfrastructureEngine(f.ctx, { project: f.project, spec, specRevision: 1, environmentName: 'staging' });
  expect(result).toEqual({ blocked: [expect.stringMatching(/The new database server for staging needs a PostgreSQL version, and Hypervibe has no default version\. Agent: do not ask the user to pick\. Find Google's current stable version on .*save it as environments\.staging\.database\.version/)] });
  expect(f.enginePlan).not.toHaveBeenCalled();
});
