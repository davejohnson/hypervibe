import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { createCommandContext } from '../context.js';
import { ownerAccessReview } from '../owner-access-review.js';
import { observeSecret, writeSecretVersion, planInfrastructureEngine, recordSecretVersionMetadata } from '../infrastructure-engine.js';
import * as infrastructure from '../infrastructure-engine.js';
import * as scope from '../gcp-secret-scope.js';
import { gcpServiceIdentityAccountId } from '../../domain/services/gcp-secret-scope.js';
import * as launch from '../launch.js';
import * as hosting from '../../domain/services/hosting-env.service.js';
import { migrateEnvironment } from '../migrate.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { CloudRunAdapter } from '../../adapters/providers/gcp/cloudrun.adapter.js';
import { ConnectionRepository } from '../../adapters/db/repositories/connection.repository.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import { mergeRepoPlatformBindings } from '../../domain/spec/repo-bindings-file.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { parseEnginePlan, translateEnginePlan } from '../../adapters/engine/opentofu/plan-mapping.js';
import { OpenTofuEngine } from '../../adapters/engine/opentofu/engine.js';
import * as install from '../../adapters/engine/opentofu/install.js';
import type { EngineConfiguration } from '../../domain/ports/infrastructure-engine.port.js';
import { buildCloudRunConfiguration, secretEngineKey } from '../../adapters/providers/gcp/tofu/gcp-engine.backend.js';
import { runtimeSecretGrantChanges } from '../../adapters/providers/gcp/gcp-runtime-secret-grants.js';
import { GCP_DATABASE_SETUP_ADDRESS, GCP_DATABASE_SETUP_LOGIN } from '../../adapters/providers/gcp/tofu/gcp-dedicated-database.js';
import { WORKER_WAKE_PREPARE_ADDON } from '../../domain/services/cloud-prepare.js';

vi.mock('node:timers/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:timers/promises')>(),
  setTimeout: vi.fn(async () => undefined),
}));

let directory: string;
beforeEach(() => { directory = mkdtempSync(path.join(tmpdir(), 'hv-engine-secrets-')); SqliteAdapter.resetInstance(); SqliteAdapter.getInstance(path.join(directory, 'test.db')).migrate(); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); SqliteAdapter.resetInstance(); rmSync(directory, { recursive: true, force: true }); });
function owned() {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'engine-secrets', defaultPlatform: 'cloudrun' });
  const environment = ctx.repos.environments.create({ projectId: project.id, name: 'staging' });
  return { ctx, project, environment, labels: { 'managed-by': 'hypervibe', 'hv-environment': environment.id } };
}
const ownedLabels = () => ({ labels: owned().labels });
const secret = 'hv-staging-jwt-secret';
const base = `https://secretmanager.googleapis.com/v1/projects/demo-project/secrets/${secret}`;

function engineFixture(perSecret = false) {
  const { ctx, project, environment, labels } = owned();
  project.gitRemoteUrl = 'https://github.com/example/secrets';
  const connection = new ConnectionRepository().create({ provider: 'cloudrun', scope: 'example/secrets', credentialsEncrypted: getSecretStore().encryptObject({
    projectId: 'demo-project', runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com',
    credentials: JSON.stringify({ type: 'service_account', private_key: 'test-private-key', client_email: 'deploy@demo-project.iam.gserviceaccount.com' }),
  }) });
  new ConnectionRepository().updateStatus(connection.id, 'verified');
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: {
    staging: { hosting: { provider: 'cloudrun', ...(perSecret ? { gcpRuntimeSecretGrants: 'per-secret' } : {}) }, services: { web: {} } },
  }, secrets: { JWT_SECRET: { ownership: 'hypervibe', generator: 'random-base64url-32-v1', generation: 1, environments: ['staging'] } } });
  vi.spyOn(CloudRunAdapter.prototype, 'engineAccessToken').mockResolvedValue('test-token');
  vi.spyOn(install, 'ensureEngineBinary').mockResolvedValue({ ok: true, binary: '/not-executed' });
  vi.spyOn(install, 'enginePluginCacheDir').mockReturnValue(directory);
  return { ctx, project, environment, labels, spec };
}

describe('engine-owned Secret Manager containers', () => {
  it('maps a retiring setup login only for the database that owns its refreshed state', async () => {
    const { ctx, project, environment, labels } = engineFixture();
    const instance = 'hv-staging-db-example';
    const nativeDatabases = ['app'];
    const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: { staging: { hosting: { provider: 'cloudrun' } } } });
    const params = { project, spec, specRevision: 1, environmentName: 'staging' };
    ctx.repos.environments.updatePlatformBindings(environment.id, { engine: { kind: 'opentofu', database: { instanceName: instance } } });
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method && init.method !== 'GET') throw new Error('The plan attempted to write to Google');
      if (url.includes('artifactregistry.googleapis.com')) return Response.json({ name: 'projects/demo-project/locations/us-central1/repositories/hypervibe', format: 'DOCKER' });
      if (url.includes('/secrets?')) return Response.json({ secrets: [] });
      if (url.endsWith('/instances/' + instance + '/databases')) return Response.json({ items: nativeDatabases.map(name => ({ project: 'demo-project', instance, name })) });
      if (url.endsWith('/instances/' + instance + '/users')) return Response.json({ items: [{ project: 'demo-project', instance, name: GCP_DATABASE_SETUP_LOGIN }] });
      if (url.endsWith('/instances/' + instance)) return Response.json({ settings: { deletionProtectionEnabled: false, userLabels: labels } });
      return new Response(null, { status: 404 });
    }));
    const setup = { name: GCP_DATABASE_SETUP_LOGIN, type: 'BUILT_IN', project: 'demo-project', instance, id: GCP_DATABASE_SETUP_LOGIN + '//' + instance };
    const rows = () => ({ resource_changes: [
      { address: GCP_DATABASE_SETUP_ADDRESS, type: 'google_sql_user', mode: 'managed', change: { actions: ['delete'], before: setup, after: null } },
      { address: 'google_sql_database_instance.db', type: 'google_sql_database_instance', mode: 'managed', change: { actions: ['delete'], before: { name: instance }, after: null } },
    ] });
    const mapped: boolean[] = [];
    vi.spyOn(OpenTofuEngine.prototype, 'plan').mockImplementation(async ({ configuration, planId, verifyPlannedChanges }) => {
      const shown = rows();
      mapped.push(Boolean(configuration.resources[GCP_DATABASE_SETUP_ADDRESS]));
      if (!verifyPlannedChanges?.(shown)) return { ok: false, stage: 'plan review', error: 'private plan rejected' };
      const segment = { id: 'opentofu:' + planId, engine: 'opentofu' as const, planDigest: 'a'.repeat(64), configurationDigest: 'b'.repeat(64), engineVersion: '1.13.9', providerVersions: { google: '8.9.0' } };
      return { ok: true, segment, segmentId: segment.id, planFile: 'synthetic', ...translateEnginePlan({
        provider: 'gcp', parsed: parseEnginePlan(JSON.stringify(shown)), configuration, segment,
      }) };
    });
    const planned = await planInfrastructureEngine(ctx, params);
    if ('blocked' in planned) throw new Error(planned.blocked.join(' '));
    expect(mapped).toEqual([false, true]);
    expect(planned.actions).toContainEqual(expect.objectContaining({ id: 'database:postgres', type: 'destroy', requiresConfirm: true }));
    setup.project = 'other-project';
    const foreign = await planInfrastructureEngine(ctx, params);
    expect(foreign).toMatchObject({ blocked: [expect.stringContaining('could not verify')] });
    expect(mapped).toEqual([false, true, false]);
    const apply = vi.spyOn(OpenTofuEngine.prototype, 'apply').mockImplementation(async request => {
      expect(request.verifySavedPlan?.(rows())).toBe(false);
      return { outcomes: Object.fromEntries(request.approvedAddresses.map(address => [address, 'not_started' as const])), diagnostics: ['private plan rejected'] };
    });
    const applied = await infrastructure.applyInfrastructureEngine(ctx, { ...params, planId: planned.planRunId, confirmActions: planned.confirmActions });
    expect(apply).toHaveBeenCalledOnce();
    expect(applied).toMatchObject({ kind: 'executed', result: { success: false } });
    setup.project = 'demo-project';
    nativeDatabases.push('app_preview_001122334455');
    expect(await planInfrastructureEngine(ctx, params)).toMatchObject({ blocked: [expect.stringContaining('still lists a tenant database')] });

  });

  it('reviews the fresh setup login, requires its exact engine-owned state before use, and skips it on an existing permission upgrade', async () => {
    const { ctx, project, environment, labels } = engineFixture();
    const instance = 'hv-staging-db-example';
    const id = 'hv-staging-database-url';
    const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: { staging: {
      hosting: { provider: 'cloudrun' }, database: { appAccess: 'database-only' },
      services: { worker: { workloadKind: 'worker', onDemand: { pendingWorkQuery: 'SELECT count(*) FROM jobs' } } },
    } } });
    ctx.repos.environments.updatePlatformBindings(environment.id, { engine: { kind: 'opentofu', database: { instanceName: instance } } });
    ctx.repos.projects.updatePolicies(project.id, () => ({ cloudPreparation: { cloudrun: { ...WORKER_WAKE_PREPARE_ADDON, preparedAt: '2026-05-01', version: 'gcp-cloudrun-v2' } } }));
    let version = false;
    let recordedSetup = false;
    let retainedInState = false;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method && init.method !== 'GET') throw new Error('A database or credential change reached Google');
      if (url.includes('artifactregistry.googleapis.com')) return Response.json({ name: 'projects/demo-project/locations/us-central1/repositories/hypervibe', format: 'DOCKER' });
      if (url.includes('/secrets?')) return Response.json({ secrets: [] });
      if (url.endsWith('/secrets/' + id)) return Response.json({ labels: { ...labels,
        ...(version ? { 'hv-db-instance': instance, 'hv-db-login': 'app_b', 'hv-db-generation': '2' } : {}),
        ...(recordedSetup ? { 'hv-db-access': 'database-only', 'hv-db-setup': 'managed' } : {}) } });
      if (version && url.endsWith('/secrets/' + id + '/versions/latest')) return Response.json({ state: 'ENABLED', name: 'projects/demo-project/secrets/' + id + '/versions/3' });
      return new Response(null, { status: 404 });
    }));
    const values = { id: GCP_DATABASE_SETUP_LOGIN + '//' + instance, project: 'demo-project', instance, name: GCP_DATABASE_SETUP_LOGIN, type: 'BUILT_IN' };
    const row = { address: GCP_DATABASE_SETUP_ADDRESS, mode: 'managed', type: 'google_sql_user',
      change: { before: values, after: values, actions: ['no-op'] } };
    const source = { name: instance, id: instance, project: 'demo-project', region: 'us-central1', instance_type: 'CLOUD_SQL_INSTANCE',
      connection_name: 'demo-project:us-central1:' + instance, database_version: 'POSTGRES_16', settings: [{ user_labels: labels }] };
    const dbRow = { address: 'google_sql_database_instance.db', mode: 'managed', type: 'google_sql_database_instance',
      change: { before: source, after: source, actions: ['no-op'] } };
    const rendered: boolean[] = [];
    const segment = { id: 'engine-segment', engine: 'opentofu' as const, planDigest: 'a'.repeat(64), configurationDigest: 'b'.repeat(64), engineVersion: '1.13.9', providerVersions: { google: '8.9.0' } };
    vi.spyOn(OpenTofuEngine.prototype, 'plan').mockImplementation(async request => {
      const managed = Boolean(request.configuration.resources[GCP_DATABASE_SETUP_ADDRESS]);
      rendered.push(managed);
      expect(request.configuration.files['cloudsql.tf.json']).toMatchObject({ resource: { google_sql_user: {
        worker_waker: { name: 'runtime@demo-project.iam', type: 'CLOUD_IAM_SERVICE_ACCOUNT' },
      } } });
      const removing = { ...row, change: { before: values, after: null, actions: ['delete'] } };
      const changes = managed ? [row, dbRow] : retainedInState ? [removing, dbRow] : [dbRow];
      if (!request.verifyPlannedChanges?.({ resource_changes: changes })) return { ok: false, stage: 'plan review', error: 'private plan rejected' };
      return { ok: true, segmentId: segment.id, segment, planFile: '/not-executed', blockers: [], unmanagedDeletes: [], actions: [] };
    });
    const params = { project, spec, specRevision: 1, environmentName: 'staging' };
    const fresh = await planInfrastructureEngine(ctx, params);
    if ('blocked' in fresh) throw new Error(fresh.blocked.join(' '));
    expect(fresh.actions).toContainEqual(expect.objectContaining({ metadata: expect.objectContaining({ mode: 'initialize', setupLogin: true, workerIamUser: 'runtime@demo-project.iam' }) }));
    expect(fresh.actions).toContainEqual(expect.objectContaining({ id: 'worker-wake-grant:postgres', dependsOn: ['database-credential:postgres'],
      metadata: expect.objectContaining({ appAccess: 'database-only', region: 'us-central1', labels, iamUser: 'runtime@demo-project.iam' }) }));
    const staleUser = { ...row, values: { ...values, project: 'another-project' } };
    vi.spyOn(OpenTofuEngine.prototype, 'inspectState').mockImplementation(async request =>
      ({ ok: true, present: true, value: request.project({ values: { root_module: { resources: [staleUser] } } }) }));
    const applied = await infrastructure.applyInfrastructureEngine(ctx, { ...params, planId: fresh.planRunId, confirmActions: fresh.confirmActions });
    expect(applied).toMatchObject({ kind: 'executed', result: { success: false,
      receipts: expect.arrayContaining([expect.objectContaining({ message: expect.stringContaining('setup login') })]) } });
    version = true;
    const existing = await planInfrastructureEngine(ctx, params);
    if ('blocked' in existing) throw new Error(existing.blocked.join(' '));
    expect(existing.actions).toContainEqual(expect.objectContaining({ id: 'database-access:postgres', requiresConfirm: true }));
    expect(existing.actions).toContainEqual(expect.objectContaining({ id: 'worker-wake-grant:postgres', dependsOn: ['database-access:postgres'] }));
    delete spec.environments.staging!.database!.appAccess;
    recordedSetup = true;
    const unchanged = await planInfrastructureEngine(ctx, params);
    if ('blocked' in unchanged) throw new Error(unchanged.blocked.join(' '));
    expect(unchanged.actions.some(action => action.metadata?.operation === 'gcpDatabaseCredentialEnsure')).toBe(false);
    // During a move, the connection secret may already describe its destination. Engine ownership survives this.
    recordedSetup = false;
    retainedInState = true;
    const preserved = await planInfrastructureEngine(ctx, params);
    if ('blocked' in preserved) throw new Error(preserved.blocked.join(' '));
    expect(preserved.actions.some(action => action.metadata?.operation === 'gcpDatabaseCredentialEnsure')).toBe(false);
    expect(rendered).toEqual([true, false, true, false, true]);
  });

  it('never creates a missing container while writing a value', async () => {
    const { labels } = owned();
    const writes: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method) { writes.push(`${init.method} ${url}`); return Response.json({ name: `projects/demo-project/secrets/${secret}/versions/1` }); }
      return new Response('', { status: 404 });
    }));
    const result = await writeSecretVersion('test-token', 'demo-project', secret, labels, 'private-value');
    expect(writes).toEqual([]);
    expect(result).toMatchObject({ success: false, status: 'blocked', message: expect.stringContaining('hv_plan') });
  });

  it('writes only a version and preserves exact version-bound credential metadata', async () => {
    const { labels } = owned();
    const writes: string[] = [];
    let version = '1';
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method) {
        writes.push(`${init.method} ${url}`);
        if (url.endsWith(':addVersion')) { version = '2'; return Response.json({ name: `projects/demo-project/secrets/${secret}/versions/2` }); }
        return Response.json({});
      }
      return Response.json(url.endsWith('/versions/latest') ? { state: 'ENABLED', name: `projects/demo-project/secrets/${secret}/versions/${version}` } : { labels });
    }));
    expect(await writeSecretVersion('test-token', 'demo-project', secret, { ...labels, 'hv-db-generation': '2', 'hv-db-login': 'app_b' }, 'private-value')).toBeUndefined();
    expect(writes).toEqual([`POST ${base}:addVersion`]);
    expect(await observeSecret('test-token', 'demo-project', secret)).toMatchObject({ state: 'present', value: { latestVersion: '2', labels: { ...labels, 'hv-db-generation': '2', 'hv-db-login': 'app_b' } } });
  });

  it('puts containers and their retirement in the saved engine graph without secret values', () => {
    const configuration = buildCloudRunConfiguration({ projectId: 'demo-project', region: 'us-central1', services: [], environmentId: 'env-123',
      secrets: [{ secretId: secret, labels: { 'managed-by': 'hypervibe', 'hv-environment': 'env-123' } }], retiredSecrets: ['hv-staging-retired'],
    } as Parameters<typeof buildCloudRunConfiguration>[0]);
    expect(configuration.files['secrets.tf.json']).toMatchObject({ resource: { google_secret_manager_secret: expect.any(Object) } });
    expect(Object.values(configuration.resources)).toEqual(expect.arrayContaining([
      expect.objectContaining({ actionId: `secret-container:${secret}`, kind: 'secret', dataBearing: true }),
      expect.objectContaining({ actionId: 'secret-container:hv-staging-retired', kind: 'secret', dataBearing: true }),
    ]));
    expect(JSON.stringify(configuration)).not.toContain('private-value');
  });

  it('limits a dedicated worker’s app secrets in its environment, Google grants and access review', () => {
    const { ctx, project, environment, labels } = owned();
    const runtime = 'runtime@demo-project.iam.gserviceaccount.com';
    const account = gcpServiceIdentityAccountId('staging', 'worker');
    const worker = account + '@demo-project.iam.gserviceaccount.com';
    const keys = ['SIGNING_KEY', 'MODEL_KEY', 'IMPORTED_TOKEN', 'DATABASE_URL', 'files_AWS_ACCESS_KEY_ID', 'files_AWS_SECRET_ACCESS_KEY'];
    const document = { version: 1, project: project.name, environments: { staging: {
      hosting: { provider: 'cloudrun', gcpRuntimeSecretGrants: 'per-secret' },
      services: { web: {}, worker: { workloadKind: 'worker', gcpRuntimeIdentity: 'dedicated' } },
      migrations: { mode: 'releaseCommand', command: 'node migrate.js' },
      storage: { files: { provider: 'gcs', type: 'bucket', region: 'us-central1', access: 's3', injectInto: ['web', 'worker'] } },
    } }, secrets: {
      SIGNING_KEY: { ownership: 'hypervibe', generator: 'random-base64url-32-v1', generation: 1, environments: ['staging'] },
      MODEL_KEY: { ownership: 'delegated', principal: 'operator', environments: ['staging'] },
    } };
    const render = (selection?: string[]) => {
      const staging = document.environments.staging;
      const service = selection ? { ...staging.services.worker, gcpRuntimeAppSecrets: selection } : staging.services.worker;
      const spec = projectSpecSchema.parse({ ...document, environments: { staging: { ...staging, services: { web: {}, worker: service } } } });
      const input = infrastructure.buildEngineInput(spec, 'staging', { gcpProjectId: 'demo-project', region: 'us-central1',
        runtimeServiceAccountEmail: runtime, resourceNameFor: name => name, databaseWired: true, s3WiredStorage: ['files'],
        serviceIdentities: { worker }, importedSecrets: ['MODEL_KEY', 'IMPORTED_TOKEN'],
        secretVersions: Object.fromEntries(keys.map(key => [key, '2'])) });
      const config = buildCloudRunConfiguration({ ...input, runtimeServiceAccountEmail: runtime, environmentId: environment.id,
        secrets: keys.map(key => ({ secretId: infrastructure.engineSecretId('staging', key), labels })), dedicatedRuntimeAccounts: [worker] });
      return { input, config, readers: ownerAccessReview(ctx, project.id, environment, spec, 'staging').declared?.secretReaders };
    };
    const original = render();
    const limited = render(['MODEL_KEY']);
    const workerKeys = (result: typeof limited) => Object.keys(result.input.services.find(s => s.logicalName === 'worker')?.secretEnv ?? {}).sort();
    const storageAndDb = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'DATABASE_URL'];
    expect(workerKeys(original)).toEqual([...storageAndDb, 'IMPORTED_TOKEN', 'MODEL_KEY', 'SIGNING_KEY']);
    expect(workerKeys(limited)).toEqual([...storageAndDb, 'MODEL_KEY']);
    expect(workerKeys(render([]))).toEqual(storageAndDb);
    expect(limited.input.services.find(s => s.logicalName === 'web')).toEqual(original.input.services.find(s => s.logicalName === 'web'));
    expect(limited.input.releaseJob).toEqual(original.input.releaseJob);
    expect(limited.readers).toEqual(expect.arrayContaining([{ name: 'MODEL_KEY', services: ['web', 'worker'] }, { name: 'SIGNING_KEY', services: ['web'] }]));
    const grants = limited.config.files['secrets.tf.json'];
    for (const key of keys) {
      const id = infrastructure.engineSecretId('staging', key);
      const grant = (key: string) => ['resource', 'google_secret_manager_secret_iam_member', secretEngineKey(key)];
      expect(grants).toHaveProperty(grant(id), expect.objectContaining({ member: 'serviceAccount:' + runtime }));
      const path = grant(id + ':' + account);
      if (['SIGNING_KEY', 'IMPORTED_TOKEN'].includes(key)) expect(grants).not.toHaveProperty(path);
      else expect(grants).toHaveProperty(path, expect.objectContaining({ member: 'serviceAccount:' + worker }));
    }
  });

  it.each([
    ['importedSecrets', 'JWT__SECRET', 'JWT_SECRET'],
    ['pendingImportedSecrets', 'DATABASE__URL', 'DATABASE_URL'],
    ['importedSecrets', 'DATABASE_URL', 'DATABASE_URL'],
    ['importedSecrets', 'FILES_AWS_ACCESS_KEY_ID', 'files_AWS_ACCESS_KEY_ID'],
  ])('blocks planning and secret collection when %s contains %s sharing the Google id of %s', async (source, key, other) => {
    const { ctx, project, environment, spec, labels } = engineFixture(true);
    const updated = projectSpecSchema.parse({ ...spec, environments: { staging: { ...spec.environments.staging,
      services: { web: {}, worker: { workloadKind: 'worker', gcpRuntimeIdentity: 'dedicated', gcpRuntimeAppSecrets: ['JWT_SECRET'] } },
      database: { provider: 'cloudsql' },
      storage: { files: { provider: 'gcs', type: 'bucket', region: 'us-central1', access: 's3', injectInto: ['worker'] } },
    } } });
    ctx.repos.environments.updatePlatformBindings(environment.id, { engine: { kind: 'opentofu', [source]: [key] } });
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected provider call'); }));
    expect(infrastructure.engineSecretId('staging', key)).toEqual(infrastructure.engineSecretId('staging', other));
    const problem = expect.stringContaining('same Google secret');
    expect(await planInfrastructureEngine(ctx, { project, spec: updated, specRevision: 1, environmentName: 'staging' }))
      .toMatchObject({ blocked: [problem] });
    expect(await infrastructure.gcpSecretStore(ctx, project, updated, 'staging')).toMatchObject({ blocked: problem });
    expect(fetch).not.toHaveBeenCalled();

    ctx.repos.environments.updatePlatformBindings(environment.id, { engine: { kind: 'opentofu', [source]: ['OTHER_KEY'] } });
    const name = 'projects/demo-project/secrets/hv-staging-other-key';
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith(name)) return Response.json({ name, labels });
      if (url.endsWith(name + '/versions/latest')) return Response.json({ name: name + '/versions/2', state: 'ENABLED' });
      throw new Error('Unexpected provider request');
    }));
    expect(await infrastructure.gcpSecretStore(ctx, project, updated, 'staging')).toMatchObject({ name: 'Google Secret Manager' });
  });

  it('stages only consumed runtime grants from the saved environment spec', () => {
    const runtime = 'runtime@demo-project.iam.gserviceaccount.com';
    const keys = ['JWT_SECRET', 'PARTNER_TOKEN', 'DATABASE_URL', 'REDIS_URL', 'files_AWS_ACCESS_KEY_ID', 'files_AWS_SECRET_ACCESS_KEY'];
    const spec = projectSpecSchema.parse({ version: 1, project: 'example', environments: { staging: {
      hosting: { provider: 'cloudrun', gcpRuntimeSecretGrants: 'per-secret' }, services: {
        web: {}, worker: { workloadKind: 'worker' }, schedule: { workloadKind: 'cron', cronSchedule: '0 1 * * *', startCommand: 'node task.js' },
      }, migrations: { mode: 'releaseCommand', command: 'node migrate.js' },
      storage: { files: { provider: 'gcs', type: 'bucket', region: 'us-central1', access: 's3', injectInto: ['web'] } },
    } }, secrets: { JWT_SECRET: { ownership: 'hypervibe', generator: 'random-base64url-32-v1', generation: 1, environments: ['staging'] } } });
    const input = infrastructure.buildEngineInput(spec, 'staging', { gcpProjectId: 'demo-project', region: 'us-central1',
      runtimeServiceAccountEmail: runtime, resourceNameFor: name => name, databaseWired: true, cacheWired: true, s3WiredStorage: ['files'],
      importedSecrets: ['PARTNER_TOKEN', 'NODE_AUTH_TOKEN'], secretVersions: Object.fromEntries([...keys, 'NODE_AUTH_TOKEN'].map(key => [key, '2'])) });
    const ids = keys.map(key => `hv-staging-${key.toLowerCase().replaceAll('_', '-')}`);
    const allIds = [...ids, 'hv-staging-node-auth-token', 'unused-transfer-location', 'pending-import'];
    const labels = { 'managed-by': 'hypervibe', 'hv-environment': 'env-123' };
    const config = buildCloudRunConfiguration({ ...input, runtimeServiceAccountEmail: runtime, environmentId: 'env-123',
      secrets: allIds.map(secretId => ({ secretId, labels })) });
    const grants = (config.files['secrets.tf.json'] as any).resource.google_secret_manager_secret_iam_member;
    expect(grants).toEqual(Object.fromEntries(ids.map(id => [secretEngineKey(id), {
      project: 'demo-project', secret_id: `\${google_secret_manager_secret.${secretEngineKey(id)}.secret_id}`,
      member: `serviceAccount:${runtime}`, role: 'roles/secretmanager.secretAccessor',
    }])));
    for (const id of ids) expect(config.resources[`google_secret_manager_secret_iam_member.${secretEngineKey(id)}`]).toMatchObject({
      actionId: `secret-runtime-access:${id}`, requiresConfirm: true,
    });
    expect(JSON.stringify(config.files)).not.toContain('google_project_iam_member');
    const resources = (file: string) => (config.files[file] as { resource: Record<string, Record<string, { depends_on: string[] }>> }).resource;
    const grantsFor = (selected: string[]) => selected.sort().map(id => `google_secret_manager_secret_iam_member.${secretEngineKey(id)}`);
    const app = ids.filter(id => !id.includes('files-aws'));
    expect(resources('cloudrun.tf.json').google_cloud_run_v2_service!.web!.depends_on).toEqual(grantsFor([...ids]));
    expect(resources('workerpools.tf.json').google_cloud_run_v2_worker_pool!.worker!.depends_on).toEqual(grantsFor([...app]));
    expect(resources('jobs.tf.json').google_cloud_run_v2_job!.schedule!.depends_on).toEqual(grantsFor([...app]));
    expect(resources('jobs.tf.json').google_cloud_run_v2_job!.release_command!.depends_on).toEqual(grantsFor([...ids]));

    const worker = 'hv-staging-worker-01234567@demo-project.iam.gserviceaccount.com';
    const split = buildCloudRunConfiguration({
      ...input, runtimeServiceAccountEmail: runtime, environmentId: 'env-123',
      services: input.services.map(s => s.logicalName === 'worker' ? { ...s, runtimeServiceAccountEmail: worker } : s),
      secrets: allIds.map(secretId => ({ secretId, labels })), dedicatedRuntimeAccounts: [worker],
    });
    // Engine files are opaque JSON. Check the Google provider's resource and dependency fields.
    const byPrincipal = (split.files['secrets.tf.json'] as {
      resource: { google_secret_manager_secret_iam_member: Record<string, { member: string; secret_id: string }> };
    }).resource.google_secret_manager_secret_iam_member;
    expect(byPrincipal).toMatchObject(grants);
    expect(Object.values(byPrincipal)).toHaveLength(ids.length + app.length);
    expect(Object.values(byPrincipal).filter(g => g.member === 'serviceAccount:' + worker).map(g => g.secret_id).sort())
      .toEqual(app.map(id => grants[secretEngineKey(id)].secret_id).sort());
    const pool = (split.files['workerpools.tf.json'] as { resource: ReturnType<typeof resources> }).resource;
    expect(pool.google_cloud_run_v2_worker_pool!.worker!.depends_on).toEqual([...app].sort().map(id =>
      'google_secret_manager_secret_iam_member.' + secretEngineKey(id + ':hv-staging-worker-01234567')));
  });

  it.each(['aws', 'azure'])('accepts ordinary %s hosting and rejects the Cloud Run grant setting', (provider) => {
    const spec = { version: 1, project: 'example', environments: { staging: { hosting: { provider }, services: { web: {} } } } };
    expect(projectSpecSchema.safeParse(spec).success).toBe(true);
    const result = projectSpecSchema.safeParse({ ...spec, environments: { staging: {
      ...spec.environments.staging, hosting: { provider, gcpRuntimeSecretGrants: 'per-secret' },
    } } });
    expect(result.error?.issues.map(issue => issue.path)).toEqual([['environments', 'staging', 'hosting', 'gcpRuntimeSecretGrants']]);
  });

  it('binds the secret, worker account and saved address together for additions and removals', () => {
    const shared = 'runtime@demo-project.iam.gserviceaccount.com';
    const accountId = 'hv-staging-worker-01234567';
    const worker = accountId + '@demo-project.iam.gserviceaccount.com';
    const type = 'google_secret_manager_secret_iam_member';
    const address = type + '.' + secretEngineKey(secret + ':' + accountId);
    const reader = (email: string) => ({ project: 'demo-project', role: 'roles/secretmanager.secretAccessor',
      secret_id: secret, member: 'serviceAccount:' + email });
    const check = (before: string | null, after: string | null, accounts = [worker]) =>
      runtimeSecretGrantChanges({ resource_changes: [{ type, address, change: {
        actions: after ? ['create'] : ['delete'], before: before && reader(before), after: after && reader(after),
      } }] }, 'demo-project', shared, accounts);
    expect(check(null, worker)).toEqual([{ accountId, secretId: secret, after: 'serviceAccount:' + worker }]);
    expect(check(worker, null)).toEqual([{ accountId, secretId: secret, before: 'serviceAccount:' + worker }]);
    expect(() => check(null, worker, [])).toThrow(/unexpected identity/);
    expect(() => check(shared, worker)).toThrow(/unexpected identity/);
    expect(() => check(null, shared)).toThrow(/unexpected identity/);
    expect(() => check(shared, null)).toThrow(/unexpected identity/);
  });

  it('retains existing imported alias containers without requesting or recreating their versions', async () => {
    const { ctx, project, environment, labels, spec } = engineFixture();
    const alias = 'hv-staging-job-db-url';
    const name = `projects/demo-project/secrets/${alias}`;
    const updated = projectSpecSchema.parse({ ...spec, environments: { staging: { ...spec.environments.staging,
      database: { provider: 'cloudsql' },
      services: { web: { databaseEnvAliases: { JOB_DB_URL: 'DATABASE_URL', LEGACY_URL: 'DIRECT_URL' } } },
    } } });
    ctx.repos.environments.updatePlatformBindings(environment.id, { engine: {
      kind: 'opentofu', database: { instanceName: 'staging-db' }, secrets: [alias], importedSecrets: ['JOB_DB_URL'], pendingImportedSecrets: ['LEGACY_URL'],
    } });
    let observedLabels = labels;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method) throw new Error('Planning cannot write to Google.');
      if (url.includes('/secrets?')) return Response.json({ secrets: [{ name }] });
      if (url.endsWith('/' + alias)) return Response.json({ name, labels: observedLabels });
      for (const key of [secret, 'hv-staging-database-url', 'hv-staging-partner-token']) {
        const path = `projects/demo-project/secrets/${key}`;
        if (url.endsWith(path)) return Response.json({ name: path, labels: { ...labels, 'hv-db-login': 'app_a', 'hv-db-instance': 'staging-db' } });
        if (url.endsWith(path + '/versions/latest')) return Response.json({ name: path + '/versions/3', state: 'ENABLED' });
      }
      if (url.includes('artifactregistry.googleapis.com')) return Response.json({ name: 'projects/demo-project/locations/us-central1/repositories/hypervibe', format: 'DOCKER' });
      return new Response('', { status: 404 });
    }));
    const segment = { id: 'engine-segment', engine: 'opentofu' as const, planDigest: 'a'.repeat(64), configurationDigest: 'b'.repeat(64), engineVersion: '1.13.9', providerVersions: { google: '8.9.0' } };
    const enginePlan = vi.spyOn(OpenTofuEngine.prototype, 'plan').mockResolvedValue({ ok: true, segmentId: segment.id, segment,
      planFile: '/not-executed', blockers: [], unmanagedDeletes: [], actions: [] });
    const params = { project, spec: updated, specRevision: 1, environmentName: environment.name };
    const previous = ctx.repos.runs.create({ projectId: project.id, environmentId: environment.id, type: 'plan', plan: {
      kind: 'hv_plan', scope: 'infrastructure-engine', environmentName: environment.name, specRevision: 1, observedFingerprint: null,
      engine: { planId: 'old-plan', state: { provider: 'gcp', projectId: project.id, environmentId: environment.id, partition: 'environment' },
        gcpProjectId: 'demo-project', region: 'us-central1' }, actions: [{ id: 'service:web', type: 'update', verified: true, requiresConfirm: true,
        resource: { kind: 'service', name: 'web', provider: 'gcp' }, reason: 'Reviewed service update',
        metadata: { engineSegment: { ...segment, addresses: ['google_cloud_run_v2_service.web'] } } }],
    } });
    expect(await infrastructure.applyInfrastructureEngine(ctx, { ...params, planId: previous.id, confirmActions: [] }))
      .toMatchObject({ kind: 'blocked', reason: expect.stringContaining('hv_plan') });
    const first = await planInfrastructureEngine(ctx, params);
    if ('blocked' in first) throw new Error(first.blocked.join(' '));
    const files = enginePlan.mock.calls[0]![0].configuration.files as Record<string, any>;
    const containers = Object.values(files['secrets.tf.json'].resource.google_secret_manager_secret).map((item: any) => item.secret_id);
    expect(containers).toContain(alias);
    expect(containers).not.toContain('hv-staging-legacy-url');
    await expect(infrastructure.applyInfrastructureEngine(ctx, { project, spec: updated, specRevision: 1,
      planId: first.planRunId, confirmActions: first.confirmActions })).resolves.toMatchObject({ kind: 'executed', result: { success: true } });
    expect(ctx.repos.environments.findById(environment.id)?.platformBindings.engine).toMatchObject({
      importedSecrets: [], pendingImportedSecrets: [], retainedDatabaseAliasImports: ['JOB_DB_URL', 'LEGACY_URL'],
    });
    delete updated.environments.staging!.services.web!.databaseEnvAliases;
    const next = await planInfrastructureEngine(ctx, { ...params, specRevision: 2 });
    if ('blocked' in next) throw new Error(next.blocked.join(' '));
    const nextFiles = enginePlan.mock.calls.at(-1)![0].configuration.files;
    expect(JSON.stringify(nextFiles['secrets.tf.json'])).toContain(alias);
    expect(JSON.stringify(nextFiles['cloudrun.tf.json'])).not.toMatch(/JOB_DB_URL|LEGACY_URL/);
    const reuse = projectSpecSchema.parse({ ...updated, secrets: { ...updated.secrets, JOB_DB_URL: {
      ownership: 'delegated', principal: 'app administrator', environments: ['staging'],
    } } });
    expect(await planInfrastructureEngine(ctx, { ...params, spec: reuse, specRevision: 3 })).toMatchObject({ blocked: [expect.stringContaining('previous database alias import')] });
    expect(await infrastructure.gcpSecretStore(ctx, project, reuse, environment.name)).toMatchObject({ blocked: expect.stringContaining('previous database alias import') });
    const renamed = { ...updated, secrets: { ...updated.secrets, PARTNER_TOKEN: reuse.secrets.JOB_DB_URL! } };
    expect(await planInfrastructureEngine(ctx, { ...params, spec: renamed, specRevision: 4 })).not.toHaveProperty('blocked');
    observedLabels = { ...labels, 'hv-environment': 'other' };
    expect(await planInfrastructureEngine(ctx, { ...params, specRevision: 2 })).toMatchObject({ blocked: [expect.stringContaining('ownership')] });
    expect(enginePlan).toHaveBeenCalledTimes(3);
  });

  it('switches a migrated Anthropic key to workload identity in one reviewed Google plan', async () => {
    const { ctx, project, environment, labels, spec } = engineFixture(true);
    const key = 'ANTHROPIC_API_KEY';
    const id = 'hv-staging-anthropic-api-key';
    const name = `projects/12345/secrets/${id}`;
    const createTime = '2026-01-02T00:00:00Z';
    const member = 'serviceAccount:runtime@demo-project.iam.gserviceaccount.com';
    const role = 'roles/secretmanager.secretAccessor';
    const updated = projectSpecSchema.parse({ ...spec, secrets: { [key]: {
      ownership: 'federated', provider: 'anthropic', environments: ['staging'],
      federation: { federationRuleId: 'fdrl_demo', organizationId: '11111111-1111-1111-1111-111111111111' },
    } } });
    const params = { project, spec: updated, specRevision: 2, environmentName: 'staging' };
    const binding = { kind: 'opentofu', importedSecrets: [key], secrets: [id], runtimeSecretGrantOrigins: { [id]: { name, createTime } } };
    ctx.repos.environments.updatePlatformBindings(environment.id, { engine: binding });
    let version = 3;
    let owner = labels;
    let removed = false;
    let grantRemoved = false;
    let created = createTime;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method && init.method !== 'GET') throw new Error('Unexpected provider write');
      if (url.includes('cloudresourcemanager.googleapis.com')) return Response.json({ projectId: 'demo-project', name: 'projects/12345' });
      if (url.includes('artifactregistry.googleapis.com')) return Response.json({ name: 'projects/demo-project/locations/us-central1/repositories/hypervibe', format: 'DOCKER' });
      if (url.includes('/secrets?')) return Response.json({ secrets: removed ? [] : [{ name }] });
      if (!removed && url.endsWith('/' + id)) return Response.json({ name, labels: owner, createTime: created });
      if (!removed && url.endsWith(id + '/versions/latest')) return Response.json({ name: name + '/versions/' + version, state: 'ENABLED' });
      if (!removed && url.includes(id + ':getIamPolicy')) return Response.json({ bindings: grantRemoved ? [] : [{ role, members: [member] }] });
      return new Response('', { status: 404 });
    }));
    const container = 'google_secret_manager_secret.' + secretEngineKey(id);
    const grant = 'google_secret_manager_secret_iam_member.' + secretEngineKey(id);
    const service = 'google_cloud_run_v2_service.web';
    const planEngine = vi.spyOn(OpenTofuEngine.prototype, 'plan').mockImplementation(async ({ configuration, planId, verifyPlannedChanges }) => {
      const segment = { id: 'opentofu:' + planId, engine: 'opentofu' as const, planDigest: 'a'.repeat(64),
        configurationDigest: 'b'.repeat(64), engineVersion: '1.13.9', providerVersions: { google: '8.9.0' } };
      const runtime = JSON.stringify(configuration.files['cloudrun.tf.json']);
      expect(runtime).toContain('ANTHROPIC_FEDERATION_RULE_ID');
      expect(runtime).not.toContain(key);
      expect(JSON.stringify(configuration.files['secrets.tf.json'])).not.toContain(id);
      const unchanged = { template: [{ scaling: [] }] };
      const shown = { format_version: '1.2', resource_changes: removed ? [
        { address: service, type: 'google_cloud_run_v2_service', change: { actions: ['no-op'], before: unchanged, after: unchanged } },
      ] : [
        { address: service, type: 'google_cloud_run_v2_service', change: { actions: ['update'],
          before: { template: [{ scaling: [], containers: [{ env: [{ name: key }] }] }] },
          after: { template: [{ scaling: [], containers: [{ env: [{ name: 'ANTHROPIC_FEDERATION_RULE_ID' }] }] }] } } },
        ...grantRemoved ? [] : [{ address: grant, type: 'google_secret_manager_secret_iam_member', change: { actions: ['delete'],
          before: { project: 'demo-project', secret_id: id, member, role }, after: null } }],
        { address: container, type: 'google_secret_manager_secret', change: { actions: ['delete'],
          before: { project: 'demo-project', secret_id: id, labels }, after: null } },
      ] };
      expect(verifyPlannedChanges?.(shown)).toBe(true);
      return { ok: true, segment, segmentId: segment.id, planFile: 'synthetic', ...translateEnginePlan({
        provider: 'gcp', parsed: parseEnginePlan(JSON.stringify(shown)), configuration, segment,
      }) };
    });
    const applyEngine = vi.spyOn(OpenTofuEngine.prototype, 'apply').mockImplementation(async () => {
      if (!grantRemoved) {
        grantRemoved = true;
        return { outcomes: { [container]: 'failed', [grant]: 'succeeded', [service]: 'succeeded' }, diagnostics: ['Interrupted cleanup'] };
      }
      removed = true;
      return { outcomes: { [container]: 'succeeded', [service]: 'succeeded' }, diagnostics: [] };
    });
    const plan = async () => {
      const result = await planInfrastructureEngine(ctx, params);
      if ('blocked' in result) throw new Error(result.blocked.join(' '));
      return result;
    };
    const first = await plan();
    expect(first.actions).toContainEqual(expect.objectContaining({ id: 'secret-container:' + id, type: 'destroy', requiresConfirm: true }));
    expect(first.confirmActions).toEqual(expect.arrayContaining(['secret-container:' + id, 'secret-runtime-access:' + id]));
    const apply = (planId: string, confirmActions: string[]) => infrastructure.applyInfrastructureEngine(ctx, { ...params, planId, confirmActions });
    await apply(first.planRunId, first.confirmActions.filter(action => action !== 'secret-container:' + id));
    expect(applyEngine).not.toHaveBeenCalled();
    const stale = await plan();
    version++;
    await apply(stale.planRunId, stale.confirmActions);
    expect(applyEngine).not.toHaveBeenCalled();
    owner = { ...labels, 'hv-environment': 'other' };
    await expect(plan()).rejects.toThrow(/ownership|owned/);
    owner = labels;
    ctx.repos.environments.updatePlatformBindings(environment.id, { engine: { ...binding, secrets: [] } });
    await expect(plan()).rejects.toThrow(/secret/i);
    ctx.repos.environments.updatePlatformBindings(environment.id, { engine: binding });
    expect(planEngine).toHaveBeenCalledTimes(2);
    const interrupted = await plan();
    await apply(interrupted.planRunId, interrupted.confirmActions);
    expect(grantRemoved).toBe(true);
    expect(removed).toBe(false);
    expect(ctx.repos.environments.findById(environment.id)?.platformBindings.engine).toMatchObject({ importedSecrets: [key], secrets: [id] });
    created = '2026-02-01T00:00:00Z';
    await expect(plan()).rejects.toThrow(/original secret/);
    created = createTime;
    const retry = await plan();
    expect(retry.confirmActions).not.toContain('secret-runtime-access:' + id);
    created = '2026-03-01T00:00:00Z';
    await apply(retry.planRunId, retry.confirmActions);
    expect(removed).toBe(false);
    created = createTime;
    const current = await plan();
    expect(await apply(current.planRunId, current.confirmActions)).toMatchObject({ kind: 'executed', result: { success: true } });
    expect(ctx.repos.environments.findById(environment.id)?.platformBindings.engine).toMatchObject({
      importedSecrets: [], secrets: [], runtimeSecretGrantOrigins: {},
    });
    expect((await plan()).actions.filter(action => action.type !== 'noop')).toEqual([]);
    expect(applyEngine).toHaveBeenCalledTimes(2);
  });

  it('plans containers before value writes and wires services only after enabled versions exist', async () => {
    const { ctx, project, environment, labels, spec } = engineFixture();
    const configurations: EngineConfiguration[] = [];
    const enginePlan = vi.spyOn(OpenTofuEngine.prototype, 'plan').mockImplementation(async ({ configuration }) => {
      configurations.push(configuration);
      const segment = { id: 'engine-segment', engine: 'opentofu' as const, planDigest: 'a'.repeat(64), configurationDigest: 'b'.repeat(64), engineVersion: '1.13.9', providerVersions: { google: '8.9.0' } };
      return { ok: true, segmentId: segment.id, segment, planFile: '/not-executed', blockers: [], unmanagedDeletes: [],
        actions: Object.entries(configuration.resources).filter(([address]) => address.startsWith('google_secret_manager_secret.') || address.startsWith('google_cloud_run_v2_service.') || address.startsWith('google_artifact_registry_repository.'))
          .map(([address, resource]) => ({ id: resource.actionId, type: 'create' as const, resource: { kind: resource.kind, name: resource.name, provider: 'gcp' }, verified: true, reason: 'engine preview', metadata: { engineSegment: { ...segment, addresses: [address] } } })),
      };
    });
    let ready = false;
    let repository: 'present' | 'absent' | 'unreadable' = 'present';
    let registryReads = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method) throw new Error('Planning cannot write to Google.');
      if (url.includes('artifactregistry.googleapis.com')) {
        if (++registryReads === 1) return new Response('', { status: 403 });
        return repository === 'present'
          ? Response.json({ name: 'projects/demo-project/locations/us-central1/repositories/hypervibe', format: 'DOCKER' })
          : new Response('', { status: repository === 'absent' ? 404 : 403 });
      }
      if (url.includes('/secrets?')) return Response.json({ secrets: ready ? [{ name: `projects/demo-project/secrets/${secret}` }] : [] });
      if (!ready) return new Response('', { status: 404 });
      return Response.json(url.endsWith('/versions/latest') ? { state: 'ENABLED', name: `projects/demo-project/secrets/${secret}/versions/2` } : { labels });
    }));
    const first = await planInfrastructureEngine(ctx, { project, spec, specRevision: 1, environmentName: environment.name });
    expect(first).not.toHaveProperty('blocked');
    expect(registryReads).toBe(2);
    if ('blocked' in first) throw new Error(first.blocked.join('; '));
    const value = first.actions.find((action) => action.id === 'secret:JWT_SECRET')!;
    expect(value.dependsOn).toEqual([`secret-container:${secret}`]);
    expect(first.actions.indexOf(value)).toBeGreaterThan(first.actions.findIndex((action) => action.id === `secret-container:${secret}`));
    expect(JSON.stringify(configurations[0]!.files['cloudrun.tf.json'])).not.toContain('secret_key_ref');
    ready = true;
    const second = await planInfrastructureEngine(ctx, { project, spec, specRevision: 1, environmentName: environment.name });
    expect(second).not.toHaveProperty('blocked');
    expect(JSON.stringify(configurations.at(-1)!.files['cloudrun.tf.json'])).toContain('secret_key_ref');
    expect(JSON.stringify(configurations.at(-1)!.files['cloudrun.tf.json'])).toContain('"version":"2"');
    expect(enginePlan).toHaveBeenCalledTimes(2);

    // A release needs the image repository in this environment's region; project setup may have made it elsewhere.
    repository = 'absent';
    const third = await planInfrastructureEngine(ctx, { project, spec, specRevision: 1, environmentName: environment.name });
    if ('blocked' in third) throw new Error(third.blocked.join('; '));
    expect(third.actions[0]).toMatchObject({ id: 'artifact-repository:us-central1', type: 'create' });
    expect(enginePlan.mock.calls.at(-1)![0].state).toEqual({ provider: 'gcp', projectId: project.id, environmentId: 'image-repository-us-central1', partition: 'project-shared' });
    repository = 'unreadable';
    const calls = enginePlan.mock.calls.length;
    expect(await planInfrastructureEngine(ctx, { project, spec, specRevision: 1, environmentName: environment.name })).toMatchObject({ blocked: [expect.stringContaining('did not confirm')] });
    expect(enginePlan.mock.calls.length).toBe(calls + 1);
  });

  it.each(['shared', 'dedicated'])('reviews and rechecks the secret, policy and %s principal before the saved apply', async kind => {
    const { ctx, project, environment, labels, spec } = engineFixture(true);
    const dedicated = kind === 'dedicated';
    const accountId = dedicated ? gcpServiceIdentityAccountId('staging', 'web') : 'runtime';
    const email = accountId + '@demo-project.iam.gserviceaccount.com';
    const member = 'serviceAccount:' + email;
    const key = dedicated ? secret + ':' + accountId : secret;
    let subject = '1234567890';
    let removing = false;
    if (dedicated) {
      vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
      spec.environments.staging!.services.web!.gcpRuntimeIdentity = 'dedicated';
      vi.spyOn(scope, 'gcpSecretScopeGate').mockImplementation(async (): Promise<scope.GcpSecretScopeGate> => ({
        active: true, warnings: [], identities: removing ? {} : { web: email }, dedicatedRuntimeAccounts: { [email]: subject },
      }));
    }
    const name = `projects/12345/secrets/${secret}`;
    const role = 'roles/secretmanager.secretAccessor';
    const address = `google_secret_manager_secret_iam_member.${secretEngineKey(key)}`;
    const requested = `secret-runtime-access:${key}`;
    const params = { project, spec, specRevision: 2, environmentName: environment.name };
    const actor = { project: 'demo-project', secret_id: secret, member, role };
    const originalTime = '2026-01-02T00:00:00Z';
    let createTime = originalTime;
    let projectNumber = '12345';
    const otherMember = 'serviceAccount:other@demo-project.iam.gserviceaccount.com';
    const independent = { role, members: [member], condition: { expression: 'false' } };
    let policy: unknown = { version: 3, bindings: [independent, { role, members: [otherMember] }] };
    const read = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method && init.method !== 'GET') throw new Error('Review attempted a write.');
      if (url === 'https://cloudresourcemanager.googleapis.com/v3/projects/demo-project') return Response.json({ projectId: 'demo-project', name: `projects/${projectNumber}` });
      if (url.includes('/services/collision')) return Response.json({ generation: '1' });
      if (url === base) return Response.json({ name, labels, createTime });
      if (url === `${base}/versions/latest`) return Response.json({ name: `${name}/versions/2`, state: 'ENABLED' });
      if (url === `${base}:getIamPolicy?options.requestedPolicyVersion=3`) return Response.json(policy);
      if (url.includes('/secrets?')) return Response.json({ secrets: [{ name }] });
      if (url.includes('artifactregistry.googleapis.com')) return Response.json({ name: 'projects/demo-project/locations/us-central1/repositories/hypervibe', format: 'DOCKER' });
      throw new Error('Unexpected provider request');
    });
    vi.stubGlobal('fetch', read);
    vi.spyOn(OpenTofuEngine.prototype, 'plan').mockImplementation(async ({ configuration, planId, verifyPlannedChanges }) => {
      const segment = { id: `opentofu:${planId}`, engine: 'opentofu' as const, planDigest: 'a'.repeat(64),
        configurationDigest: 'b'.repeat(64), engineVersion: '1.13.9', providerVersions: { google: '8.9.0' } };
      const seen = { format_version: '1.2', resource_changes: [
        { address, type: 'google_secret_manager_secret_iam_member', change: removing ? { actions: ['delete'], before: actor, after: null } : { actions: ['create'], before: null, after: actor } },
        { address: 'google_cloud_run_v2_service.web', type: 'google_cloud_run_v2_service',
          change: { actions: ['no-op'], before: { template: [{ scaling: [] }] }, after: { template: [{ scaling: [] }] } } },
      ] };
      expect(verifyPlannedChanges?.(seen)).toBe(true);
      return { ok: true, segment, segmentId: segment.id, planFile: 'synthetic', ...translateEnginePlan({
        provider: 'gcp', parsed: parseEnginePlan(JSON.stringify(seen)), configuration, segment,
      }) };
    });
    const applyEngine = vi.spyOn(OpenTofuEngine.prototype, 'apply').mockResolvedValue({ outcomes: { [address]: 'succeeded' }, diagnostics: [] });
    const plan = async () => {
      const result = await planInfrastructureEngine(ctx, params);
      if ('blocked' in result) throw new Error(result.blocked.join(' '));
      expect(result.confirmActions).toEqual([requested]);
      expect(result.actions.find(action => action.id === requested)?.reason).toContain(member);
      return result.planRunId;
    };
    const apply = (planId: string, confirmActions = [requested]) => infrastructure.applyInfrastructureEngine(ctx, { ...params, planId, confirmActions });
    const initial = await plan();
    await apply(initial, []);
    expect(applyEngine).not.toHaveBeenCalled();
    createTime = '2026-02-02T00:00:00Z';
    await apply(initial);
    expect(applyEngine).not.toHaveBeenCalled();
    createTime = originalTime;
    const reviewed = await plan();
    policy = { bindings: [{ role, members: [member] }] };
    await apply(reviewed);
    expect(applyEngine).not.toHaveBeenCalled();
    await expect(planInfrastructureEngine(ctx, params)).resolves.toMatchObject({ blocked: [expect.stringContaining('existing grant')] });
    policy = { bindings: 'malformed' };
    await expect(planInfrastructureEngine(ctx, params)).resolves.toMatchObject({ blocked: [expect.stringContaining('could not be verified')] });
    policy = {};
    projectNumber = '99999';
    await expect(planInfrastructureEngine(ctx, params)).resolves.toMatchObject({ blocked: [expect.stringContaining('could not be verified')] });
    projectNumber = '12345';
    const firstGrant = await plan();
    subject = '9876543210';
    const original = CloudRunAdapter.prototype.engineConnection;
    const changed = !dedicated && vi.spyOn(CloudRunAdapter.prototype, 'engineConnection').mockImplementation(function (this: CloudRunAdapter) {
      return { ...original.call(this), runtimeServiceAccountEmail: 'another@demo-project.iam.gserviceaccount.com' };
    });
    await apply(firstGrant);
    expect(applyEngine).not.toHaveBeenCalled();
    if (changed) changed.mockRestore();
    subject = '1234567890';
    const result = await apply(await plan());
    expect(result).toMatchObject({ kind: 'executed', result: { success: true } });
    expect(applyEngine).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ approvedAddresses: [address] }));
    expect(read.mock.calls.some(([url]) => url.endsWith(':access'))).toBe(false);
    const grantBinding = ctx.repos.environments.findById(environment.id)!.platformBindings;
    expect(() => mergeRepoPlatformBindings({}, { engine: { runtimeSecretGrantOrigins: { [key]: { name, createTime } } } })).toThrow(/local/);
    expect(() => mergeRepoPlatformBindings(grantBinding, { engine: null })).toThrow(/local/);
    expect(mergeRepoPlatformBindings(grantBinding, { engine: { kind: 'opentofu' } }).engine).toMatchObject({
      runtimeSecretGrantOrigins: { [key]: { name, createTime } },
    });
    // An unsuccessful create on a replacement cannot transfer ownership of a later independent grant.
    createTime = '2026-03-02T00:00:00Z';
    applyEngine.mockResolvedValueOnce({ outcomes: { [address]: 'not_started' }, diagnostics: ['Stale state'] });
    expect(await apply(await plan())).toMatchObject({ kind: 'executed', result: { success: false } });
    expect(ctx.repos.environments.findById(environment.id)?.platformBindings.engine).toMatchObject({
      runtimeSecretGrantOrigins: { [key]: { name, createTime: originalTime } },
    });
    // Opting out removes the engine-owned IAM member without retiring an unrelated service of the same name.
    removing = true;
    delete params.spec.environments.staging!.services.web!.gcpRuntimeIdentity;
    delete params.spec.environments.staging!.hosting.gcpRuntimeSecretGrants;
    policy = { bindings: [{ role, members: [member, otherMember] }] };
    const services = { [secret]: { serviceId: 'collision' } };
    ctx.repos.environments.updatePlatformBindings(environment.id, { services });
    createTime = '2026-03-02T00:00:00Z';
    await expect(planInfrastructureEngine(ctx, params)).resolves.toMatchObject({ blocked: [expect.stringContaining('original secret')] });
    createTime = originalTime;
    const withdrawn = await apply(await plan());
    expect(withdrawn).toMatchObject({ kind: 'executed', result: { success: true } });
    expect(ctx.repos.environments.findById(environment.id)?.platformBindings.services).toEqual(services);
    expect(ctx.repos.environments.findById(environment.id)?.platformBindings.engine).toMatchObject({ runtimeSecretGrantOrigins: {} });
  });

  it('blocks unknown or foreign containers without writing versions', async () => {
    const { labels } = owned();
    for (const response of [new Response('', { status: 403 }), Response.json({ labels: { ...labels, 'managed-by': 'another-owner' } })]) {
      const fetch = vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method) throw new Error('Unowned container must not be mutated.');
        return url.endsWith('/versions/latest') ? new Response('', { status: 404 }) : response;
      });
      vi.stubGlobal('fetch', fetch);
      expect(await writeSecretVersion('test-token', 'demo-project', secret, labels, 'private-value')).toMatchObject({ success: false, status: 'blocked' });
      expect(fetch.mock.calls.every(([, init]) => !init?.method)).toBe(true);
    }
  });


  it.each([false, true])('prepares imported secret containers before copying values (legacy database alias: %s)', async legacyAlias => {
    const { ctx, project, environment } = owned();
    const target = ctx.repos.environments.create({ projectId: project.id, name: 'gcp',
      ...(legacyAlias ? { platformBindings: { engine: { pendingImportedSecrets: ['APP_DB'], retainedDatabaseAliasImports: ['OLD_DB'] } } } : {}) });
    ctx.repos.services.create({ projectId: project.id, name: 'web' });
    const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: {
      staging: { hosting: { provider: 'cloudrun' }, services: { web: {} } },
      gcp: { hosting: { provider: 'cloudrun' }, ...(legacyAlias ? { database: { provider: 'cloudsql' } } : {}),
        services: { web: legacyAlias ? { databaseEnvAliases: { APP_DB: 'DATABASE_URL' } } : {} } },
    } });
    new ProjectSpecRepository().insert(project.id, 1, spec);
    const events: string[] = [];
    const engineContext = { environment: target, gcpProjectId: 'demo-project', region: 'us-central1',
      adapter: { engineAccessToken: async () => 'test-token' } } as unknown as infrastructure.EngineContext;
    vi.spyOn(infrastructure, 'resolveEngineContext').mockResolvedValue(engineContext);
    vi.spyOn(hosting, 'readHostingEnvVars').mockResolvedValue({ success: true, provider: 'cloudrun',
      variables: { API_KEY: 'private-value', ...(legacyAlias ? { OLD_DB: 'service=legacy', old__db: 'service=renamed' } : {}) } });
    const write = vi.spyOn(infrastructure, 'writeSecretVersion').mockImplementation(async () => { events.push('copy-value'); return undefined; });
    let authorized = false;
    let rounds = 0;
    vi.spyOn(launch, 'launchEnvironment').mockImplementation(async (_ctx, params) => {
      if (params.stopAfter === 'prepare') return { status: 'ready', phase: 'prepare', infrastructureRounds: 0 };
      events.push('container-plan');
      const binding = ctx.repos.environments.findById(target.id)!.platformBindings as { engine?: infrastructure.EngineBinding };
      if (!authorized) {
        expect(binding.engine?.pendingImportedSecrets?.sort()).toEqual(legacyAlias ? ['API_KEY', 'APP_DB'] : ['API_KEY']);
        return { status: 'needs_confirmation', confirmActions: ['secret-container:hv-gcp-api-key'], changes: [], estimatedMonthlyCost: {} } as unknown as launch.LaunchResult;
      }
      rounds++;
      if (legacyAlias && rounds === 1) {
        ctx.repos.environments.updatePlatformBindings(target.id, { engine: infrastructure.retainDatabaseAliasImports(binding.engine!, ['APP_DB']) });
      }
      return rounds === 1 ? { status: 'ready', phase: 'infrastructure', infrastructureRounds: 1 }
        : { status: 'blocked', message: 'WIRE_ROUND_REACHED' };
    });
    const params = { project, from: environment.name, to: target.name, importSecrets: true };
    expect(await migrateEnvironment(ctx, params)).toMatchObject({ status: 'needs_confirmation' });
    expect(write).not.toHaveBeenCalled();
    authorized = true;
    events.length = 0;
    expect(await migrateEnvironment(ctx, params)).toMatchObject({ status: 'blocked', message: 'WIRE_ROUND_REACHED' });
    expect(events).toEqual(['container-plan', 'copy-value', 'container-plan']);
    expect((ctx.repos.environments.findById(target.id)!.platformBindings as { engine: infrastructure.EngineBinding }).engine).toMatchObject({ importedSecrets: ['API_KEY'], pendingImportedSecrets: [] });
  });


  it('does not apply old credential metadata to an unacknowledged new version', async () => {
    const { labels, ctx, environment } = owned();
    let version = '1';
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method) { version = '2'; throw new Error('Acknowledgement lost'); }
      return Response.json(url.endsWith('/versions/latest') ? { state: 'ENABLED', name: `projects/demo-project/secrets/${secret}/versions/${version}` }
        : { labels: { ...labels, 'hv-db-generation': '1', 'hv-db-login': 'app_a' } });
    }));
    expect(await writeSecretVersion('test-token', 'demo-project', secret, { ...labels, 'hv-db-generation': '2', 'hv-db-login': 'app_b' }, 'private-value')).toMatchObject({ success: false, status: 'pending' });
    expect(await observeSecret('test-token', 'demo-project', secret)).toMatchObject({ state: 'unknown', reason: expect.stringContaining('unrecognized version') });
    expect(JSON.stringify(ctx.repos.environments.findById(environment.id)!.platformBindings)).not.toContain('private-value');
  });

  // #573: a save whose response was lost may have been stored. Read what is stored before ever adding another version.
  describe('a value write whose response was lost', () => {
    function cloud(options: { committed: boolean; readable?: boolean }) {
      let version = '1'; let stored = 'old-value'; const posts: string[] = []; let failNext = true;
      vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          posts.push(url);
          if (failNext) { failNext = false; if (options.committed) { version = '2'; stored = 'private-value'; } throw new Error('Acknowledgement lost'); }
          version = String(Number(version) + 1); stored = JSON.parse(String(init.body)).payload ? Buffer.from(JSON.parse(String(init.body)).payload.data, 'base64').toString('utf8') : stored;
          return Response.json({ name: `projects/demo-project/secrets/${secret}/versions/${version}` });
        }
        if (url.endsWith('/versions/latest:access')) return options.readable === false ? new Response('no', { status: 503 })
          : Response.json({ name: `projects/demo-project/secrets/${secret}/versions/${version}`, payload: { data: Buffer.from(stored).toString('base64') } });
        if (url.endsWith('/versions/latest')) return Response.json({ state: 'ENABLED', name: `projects/demo-project/secrets/${secret}/versions/${version}` });
        return Response.json({ name: `projects/demo-project/secrets/${secret}`, labels: current.labels });
      }));
      return { posts };
    }
    let current: { labels: Record<string, string> };

    it('counts as saved when the stored value is the one being written, with no second version', async () => {
      const fixture = ownedLabels(); current = fixture;
      const { posts } = cloud({ committed: true });
      expect(await writeSecretVersion('test-token', 'demo-project', secret, fixture.labels, 'private-value')).toBeUndefined();
      expect(posts).toHaveLength(1);
      expect(await observeSecret('test-token', 'demo-project', secret)).toMatchObject({ state: 'present', value: { latestVersion: '2' } });
    });

    it('stays unknown, not saved and not failed, when the stored value cannot be read', async () => {
      const fixture = ownedLabels(); current = fixture;
      const { posts } = cloud({ committed: true, readable: false });
      expect(await writeSecretVersion('test-token', 'demo-project', secret, fixture.labels, 'private-value')).toMatchObject({ success: false, status: 'pending' });
      expect(posts).toHaveLength(1);
      expect((await observeSecret('test-token', 'demo-project', secret)).state).toBe('unknown');
    });

    it('reports a save that did not go through as safe to repeat', async () => {
      const fixture = ownedLabels(); current = fixture;
      cloud({ committed: false });
      expect(await writeSecretVersion('test-token', 'demo-project', secret, fixture.labels, 'private-value')).toMatchObject({ success: false, status: 'pending', message: expect.stringMatching(/was not stored/) });
      // Nothing changed remotely, so the next attempt is an ordinary write.
      expect(await writeSecretVersion('test-token', 'demo-project', secret, fixture.labels, 'private-value')).toBeUndefined();
    });

    it('a retry with the value that is already stored adopts it; a different value stays blocked; neither adds a version', async () => {
      const fixture = ownedLabels(); current = fixture;
      cloud({ committed: true, readable: false });
      await writeSecretVersion('test-token', 'demo-project', secret, fixture.labels, 'private-value');
      // Same cloud state, now readable: version 2 holds private-value and Hypervibe has not recorded it.
      const posts: string[] = [];
      vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === 'POST') { posts.push(url); return Response.json({ name: `projects/demo-project/secrets/${secret}/versions/3` }); }
        if (url.endsWith('/versions/latest:access')) return Response.json({ payload: { data: Buffer.from('private-value').toString('base64') } });
        if (url.endsWith('/versions/latest')) return Response.json({ state: 'ENABLED', name: `projects/demo-project/secrets/${secret}/versions/2` });
        return Response.json({ name: `projects/demo-project/secrets/${secret}`, labels: fixture.labels });
      }));
      expect(await writeSecretVersion('test-token', 'demo-project', secret, fixture.labels, 'a-different-value')).toMatchObject({ success: false, status: 'blocked' });
      expect(await writeSecretVersion('test-token', 'demo-project', secret, fixture.labels, 'private-value')).toBeUndefined();
      expect(posts).toEqual([]);
      expect(await observeSecret('test-token', 'demo-project', secret)).toMatchObject({ state: 'present', value: { latestVersion: '2' } });
    });
  });

  it('preserves adopted labels while exact-version metadata clears a completed retirement', async () => {
    const { labels } = owned();
    const legacy = { ...labels, 'hv-db-generation': '2', 'hv-db-login': 'app_b', 'hv-db-retire': 'app_a' };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json(url.endsWith('/versions/latest')
      ? { state: 'ENABLED', name: `projects/demo-project/secrets/${secret}/versions/7` } : { labels: legacy })));
    expect(await observeSecret('test-token', 'demo-project', secret)).toMatchObject({ state: 'present', value: { labels: legacy } });
    expect(recordSecretVersionMetadata('demo-project', secret, '7', { ...labels, 'hv-db-generation': '2', 'hv-db-login': 'app_b' })).toBe(true);
    const observed = await observeSecret('test-token', 'demo-project', secret);
    expect(observed).toMatchObject({ state: 'present', value: { containerLabels: legacy, labels: { 'hv-db-generation': '2', 'hv-db-login': 'app_b' } } });
    if (observed.state !== 'present') throw new Error('Expected owned container');
    expect(observed.value.labels).not.toHaveProperty('hv-db-retire');
  });

});
