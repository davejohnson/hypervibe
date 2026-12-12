import { declareAppDatabases } from './app-database-default.fixture.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import { createCommandContext } from '../context.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { ConvergeExecutor } from '../../domain/plan/converge.executor.js';
import * as backend from '../../adapters/providers/aws/tofu/aws-engine.backend.js';
import * as native from '../../adapters/providers/aws/aws-engine.client.js';
import * as setup from '../../adapters/providers/aws/aws-setup.client.js';
import * as shared from '../engine-shared.js';
import { applyInfrastructureEngine } from '../infrastructure-engine.js';
import { planAwsInfrastructureEngine, planAwsTeardown } from '../infrastructure-engine-aws.js';

let directory: string;
beforeEach(() => {
  SqliteAdapter.resetInstance(); directory = mkdtempSync(path.join(tmpdir(), 'hv-db-query-upgrade-'));
  SqliteAdapter.getInstance(path.join(directory, 'db.sqlite')).migrate();
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('No live calls.'); }));
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '1');
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); SqliteAdapter.resetInstance(); rmSync(directory, { recursive: true, force: true }); });

function awsProject() {
  const ctx = createCommandContext(); const project = ctx.repos.projects.create({ name: 'db-app', defaultPlatform: 'aws' });
  const accountId = '111122223333'; const region = 'us-west-2';
  const connection = ctx.repos.connections.create({ provider: 'aws', scope: project.name, credentialsEncrypted: getSecretStore().encryptObject({ accountId, region,
    roleArn: `arn:aws:iam::${accountId}:role/hypervibe/hypervibe-deploy`, accessKeyId: 'LOCALACCESSKEY1234', secretAccessKey: 'private-local-secret-32-characters' }) });
  ctx.repos.connections.updateStatus(connection.id, 'verified');
  vi.spyOn(backend, 'awsEngineAuthentication').mockResolvedValue({ env: { AWS_ACCESS_KEY_ID: 'private-key', AWS_SECRET_ACCESS_KEY: 'private-secret', AWS_SESSION_TOKEN: 'private-session' }, redact: [] });
  vi.spyOn(setup, 'awsAccessCurrent').mockResolvedValue('current');
  vi.spyOn(native, 'newestAuroraVersion').mockResolvedValue('17.6'); vi.spyOn(native, 'tlsRequiredByDefault').mockResolvedValue(true);
  return { ctx, project, accountId, region };
}

it.each([
  { server: undefined, scaling: { min_capacity: 0, max_capacity: 2, seconds_until_auto_pause: 600 } },
  { server: { maxCapacity: 5.5, pauseAfterSeconds: 900, deletionProtection: false }, scaling: { min_capacity: 0, max_capacity: 5.5, seconds_until_auto_pause: 900 } },
  { server: { minCapacity: 0.5, maxCapacity: 8 }, scaling: { min_capacity: 0.5, max_capacity: 8 } },
])('plans the shared Aurora cluster with the project’s chosen capacity: $scaling', async ({ server, scaling }) => {
  const { ctx, project } = awsProject();
  ctx.repos.environments.create({ projectId: project.id, name: 'testing' });
  const plan = vi.fn(async (_request: { configuration: { files: Record<string, unknown> } }) => ({ ok: true, blockers: [], actions: [] }));
  vi.spyOn(shared, 'openTofuEngine').mockResolvedValue({ plan } as never);
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: {
    testing: { hosting: { provider: 'aws' }, services: {}, database: { provider: 'rds' } },
  }, ...(server ? { databaseServers: { aws: server } } : {}) });
  const result = await planAwsInfrastructureEngine(ctx, { project, spec, specRevision: 1, environmentName: 'testing' });
  expect(result).toHaveProperty('actions');
  expect(native.newestAuroraVersion).toHaveBeenCalledWith(expect.anything(), 17);
  const cluster = plan.mock.calls.map(([request]) => request.configuration.files['database.tf.json']).find(Boolean);
  expect(cluster).toHaveProperty('resource.aws_rds_cluster.postgres.serverlessv2_scaling_configuration', [scaling]);
  expect(cluster).toHaveProperty('resource.aws_rds_cluster.postgres.deletion_protection', false);
});

it('stops when AWS would create the cluster and no environment records a PostgreSQL version, then asks only for the one that lacks it', async () => {
  const { ctx, project } = awsProject();
  const spec = await declareAppDatabases(ctx, project, 'aws');
  // What the plan reports for a cluster that does not exist yet. An existing cluster reports no create and is never asked.
  const plan = vi.fn(async () => ({ ok: true, blockers: [], actions: [{ id: 'shared:database', type: 'create', verified: true,
    resource: { kind: 'database', name: 'postgres', provider: 'aws' }, reason: 'OpenTofu will create aws_security_group.postgres, create aws_rds_cluster.postgres.' }] }));
  vi.spyOn(shared, 'openTofuEngine').mockResolvedValue({ plan } as never);
  const planned = () => planAwsInfrastructureEngine(ctx, { project, spec, specRevision: 2, environmentName: 'staging' });
  expect(await planned()).toEqual({ blocked: [expect.stringMatching(/^The new database server for production and staging needs a PostgreSQL version.*do not ask the user to pick.*AWS's current stable version.*environments\.production\.database\.version and environments\.staging\.database\.version/)] });
  // One environment recording a version is not enough: the other is never left to follow silently.
  spec.environments.production!.database!.version = 18;
  expect(await planned()).toEqual({ blocked: [expect.stringMatching(/must use the same Postgres version \(production, staging use 18 and 17\)\. staging records no version, which is read as 17.*If this server is new, save the same version for every environment on it\./)] });
  spec.environments.production!.database!.version = 17;
  expect(await planned()).toEqual({ blocked: ['staging will use a new database server that the app\'s other environments record as PostgreSQL 17. Save 17 as environments.staging.database.version.'] });
  spec.environments.staging!.database!.version = 17;
  expect(await planned()).not.toHaveProperty('blocked');
});

it('plans both newly declared databases on one Aurora cluster and retires only the staging tenant', async () => {
  const { ctx, project } = awsProject();
  const spec = await declareAppDatabases(ctx, project, 'aws');
  const plan = vi.fn(async (_request: { state: { environmentId: string; partition?: string }; destroy?: boolean }) => ({ ok: true, blockers: [], actions: [] }));
  vi.spyOn(shared, 'openTofuEngine').mockResolvedValue({ plan } as never);
  const logins = [];
  for (const environmentName of ['production', 'staging']) {
    const result = await planAwsInfrastructureEngine(ctx, { project, spec, specRevision: 2, environmentName });
    if ('blocked' in result) throw new Error(result.blocked.join(' '));
    logins.push(result.actions.find(action => action.id === 'database-login:postgres')!.metadata!);
  }
  const [production, staging] = logins;
  expect(staging!.clusterIdentifier).toBe(production!.clusterIdentifier);
  expect(staging!.database).not.toEqual(production!.database);
  expect(staging!.parameter).not.toBe(production!.parameter);
  const removal = await planAwsTeardown(ctx, { project, spec, specRevision: 2, environmentName: 'staging' });
  if ('blocked' in removal) throw new Error(removal.blocked.join(' '));
  expect(removal.actions.find(action => action.metadata?.operation === 'awsDatabaseDrop')!.metadata)
    .toMatchObject({ database: staging!.database, clusterIdentifier: staging!.clusterIdentifier });
  expect(plan.mock.calls.some(([request]) => request.destroy && request.state.partition === 'project-shared')).toBe(false);
});

it.each(['production', 'staging', 'product-demo', 'green'])('plans and retires only its tenant on the app Aurora cluster for %s', async name => {
  const { ctx, project } = awsProject();
  const plan = vi.fn(async (_request: { state: { environmentId: string }; destroy?: boolean }) => ({ ok: true, blockers: [], actions: [] }));
  vi.spyOn(shared, 'openTofuEngine').mockResolvedValue({ plan } as never);
  const database = { hosting: { provider: 'aws' }, services: {}, database: { provider: 'rds', placement: 'app' } };
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: { [name]: database, 'production-west': database } });
  const params = { project, spec, specRevision: 1, environmentName: name };
  const result = await planAwsInfrastructureEngine(ctx, params);
  if ('blocked' in result) throw new Error(result.blocked.join(' '));
  expect(result.actions.find(action => action.id === 'database-login:postgres')?.metadata)
    .toMatchObject({ clusterIdentifier: 'hv-db-app-shared-postgres' });
  const teardown = await planAwsTeardown(ctx, params);
  if ('blocked' in teardown) throw new Error(teardown.blocked.join(' '));
  expect(teardown.actions).toContainEqual(expect.objectContaining({ metadata: expect.objectContaining({ operation: 'awsDatabaseDrop' }) }));
  expect(plan.mock.calls.some(([request]) => request.destroy && request.state.environmentId === 'shared-testing')).toBe(false);
});

it.each([
  { server: undefined, scaling: { min_capacity: 0.5, max_capacity: 2 } },
  { server: { minCapacity: 0, maxCapacity: 3.5, pauseAfterSeconds: 720 }, scaling: { min_capacity: 0, max_capacity: 3.5, seconds_until_auto_pause: 720 } },
])('isolates the dedicated cluster state, capacity and final snapshot ($scaling)', async ({server, scaling}) => {
  const { ctx, project } = awsProject();
  const env = ctx.repos.environments.create({ projectId: project.id, name: 'blue' });
  const plan = vi.fn(async (request: { state: { environmentId: string }; configuration: { files: Record<string, unknown> }; destroy?: boolean }) => ({
    ok: true, blockers: [], actions: request.destroy && request.configuration.files['database.tf.json'] ? [{
      id: 'database:cluster', type: 'destroy', verified: true, reason: 'Remove the environment’s database server.',
      resource: { kind: 'database', name: 'postgres', provider: 'aws' },
    }] : [],
  }));
  vi.spyOn(native, 'clusterSnapshotState').mockResolvedValue({state: 'absent'});
  vi.spyOn(shared, 'openTofuEngine').mockResolvedValue({ plan } as never);
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: {
    blue: { hosting: { provider: 'aws' }, database: { ...(server ? { server } : { placement: 'dedicated' }), version: 17 } },
    production: { hosting: { provider: 'aws', region: 'us-east-1' }, database: { placement: 'app', version: 16 } },
  } });
  const params = { project, spec, specRevision: 1, environmentName: env.name };
  for (const operation of [planAwsInfrastructureEngine, planAwsTeardown]) {
    const result = await operation(ctx, params);
    if ('blocked' in result) throw new Error(result.blocked.join(' '));
    if (operation === planAwsTeardown) {
      expect(result.actions).toContainEqual(expect.objectContaining({ metadata: expect.objectContaining({ finalSnapshot: expect.stringMatching(/^hv-db-.+-postgres-final$/) }) }));
      expect(result.actions.every(action => action.metadata?.operation !== 'awsDatabaseDrop')).toBe(true);
    }
  }
  const calls = plan.mock.calls.map(([request]) => request).filter(request => request.configuration.files['database.tf.json']);
  expect(calls).toHaveLength(2);
  expect(calls[0]!.state).toMatchObject({ environmentId: env.id, partition: 'project-shared' });
  expect(calls[1]).toMatchObject({ state: calls[0]!.state, destroy: true });
  const database = calls[0]!.configuration.files['database.tf.json'];
  expect(database).toHaveProperty('resource.aws_rds_cluster.postgres.serverlessv2_scaling_configuration', [scaling]);
  expect(database).toHaveProperty('resource.aws_rds_cluster.postgres.cluster_identifier', expect.not.stringContaining('shared-postgres'));
  expect(calls[0]!.configuration.files['provider.tf.json']).toHaveProperty('provider.aws.0.default_tags.0.tags.hv-environment', env.id.toLowerCase());
});

it('can later remove the retained final snapshot after its environment settings have been retired', async () => {
  const { ctx, project, region } = awsProject();
  const identifier = 'hv-db-0123456789abcdef-postgres-final';
  const retired = ctx.repos.environments.create({ projectId: project.id, name: 'blue', platformBindings: {
    aws: { tornDownAt: '2026-11-01', finalSnapshot: { identifier, region } },
  } });
  const spec = projectSpecSchema.parse({version: 1, project: project.name, environments: { green: { hosting: { provider: 'aws' } } } });
  const planned = await planAwsTeardown(ctx, { project, spec, specRevision: 1, environmentName: 'blue', deleteFinalSnapshot: true });
  if ('blocked' in planned) throw new Error(planned.blocked.join(' '));
  expect(planned.confirmActions).toEqual(['database-snapshot:final']);
  vi.spyOn(shared, 'openTofuEngine').mockResolvedValue({} as never);
  const run = ctx.repos.runs.findById(planned.planRunId)!;
  vi.spyOn(ConvergeExecutor.prototype, 'loadPlan').mockReturnValue({ run, document: run.plan } as never);
  vi.spyOn(ConvergeExecutor.prototype, 'execute').mockImplementation(async params => {
    const action = await params.handler!(planned.actions[0]!, {} as never);
    return { success: action.success, receipts: [] };
  });
  const remove = vi.spyOn(native, 'deleteFinalSnapshot').mockResolvedValue({ success: true, message: 'Removed the retained snapshot.' });
  const applied = await applyInfrastructureEngine(ctx, { project, spec, specRevision: 1, planId: planned.planRunId, confirmActions: planned.confirmActions });
  expect(applied).toMatchObject({ kind: 'executed', result: { success: true } });
  expect(remove).toHaveBeenCalledWith(expect.anything(), identifier);
  expect(ctx.repos.environments.findById(retired.id)!.platformBindings.aws).not.toHaveProperty('finalSnapshot');
});

it('cannot address a sibling’s existing tenant through a label that normalizes to the same SQL name', async () => {
  const { ctx, project, accountId, region } = awsProject();
  const clusterArn = `arn:aws:rds:${region}:${accountId}:cluster:hv-db-app-shared-postgres`;
  ctx.repos.environments.create({projectId: project.id, name: 'blue_prod', platformBindings: {
    aws: { kind: 'opentofu', sharedDatabase: true, databaseLoginAt: '2026-11-01', database: { name: 'app_blue_prod', owner: 'app_blue_prod_owner', clusterArn, region, accountId } },
  } });
  const plan = vi.fn(async () => ({ ok: true, blockers: [], actions: [] }));
  vi.spyOn(shared, 'openTofuEngine').mockResolvedValue({ plan } as never);
  const tenant = { hosting: { provider: 'aws' }, database: { placement: 'app' } };
  const spec = projectSpecSchema.parse({version: 1, project: project.name, environments: { 'blue-prod': tenant, blue_prod: tenant } });
  const params = { project, spec, specRevision: 1, environmentName: 'blue-prod' };
  const result = await planAwsInfrastructureEngine(ctx, params);
  if ('blocked' in result) throw new Error(result.blocked.join(' '));
  const identity = result.actions.find(action => action.id === 'database-login:postgres')?.metadata?.database;
  expect(identity).toMatchObject({ name: expect.stringMatching(/^tenant_[a-f0-9]+$/) });
  const teardown = await planAwsTeardown(ctx, params);
  if ('blocked' in teardown) throw new Error(teardown.blocked.join(' '));
  expect(teardown.actions.find(action => action.metadata?.operation === 'awsDatabaseDrop')?.metadata?.database).toEqual(identity);
});

it('stops an approved last-tenant cluster teardown when a sibling claim arrives after review', async () => {
  const { ctx, project } = awsProject();
  const engine = { apply: vi.fn(), plan: vi.fn(async (request: {state: {environmentId: string}}) => ({
    ok: true, blockers: [], actions: request.state.environmentId === 'shared-testing' ? [{
      id: 'shared:database', type: 'destroy', verified: true, reason: 'Remove the last tenant’s cluster.',
      resource: { kind: 'database', name: 'postgres', provider: 'aws' },
    }] : [],
  })) };
  vi.spyOn(shared, 'openTofuEngine').mockResolvedValue(engine as never);
  vi.spyOn(native, 'clusterSnapshotState').mockResolvedValue({state: 'absent'});
  const spec = projectSpecSchema.parse({version: 1, project: project.name, environments: { blue: { hosting: { provider: 'aws' }, database: { placement: 'app' } } } });
  const planned = await planAwsTeardown(ctx, {project, spec, specRevision: 1, environmentName: 'blue'});
  if ('blocked' in planned) throw new Error(planned.blocked.join(' '));
  const run = ctx.repos.runs.findById(planned.planRunId)!;
  const reviewed = run.plan as {engine: {shared: {planId: string}}};
  ctx.repos.environments.create({projectId: project.id, name: 'green', platformBindings: { aws: { databasePlacement: 'app' } } });
  vi.spyOn(ConvergeExecutor.prototype, 'loadPlan').mockReturnValue({ run, document: run.plan } as never);
  vi.spyOn(ConvergeExecutor.prototype, 'execute').mockImplementation(async params => {
    const segment = await params.segmentHandler!({ id: 'opentofu:' + reviewed.engine.shared.planId } as never, planned.actions, {} as never);
    expect(segment).toMatchObject({ outcomes: {}, diagnostics: [expect.stringContaining('Another environment')] });
    return { success: false, receipts: [] };
  });
  const result = await applyInfrastructureEngine(ctx, { project, spec, specRevision: 1, planId: planned.planRunId, confirmActions: planned.confirmActions });
  expect(result).toMatchObject({kind: 'executed', result: {success: false}});
  expect(engine.apply).not.toHaveBeenCalled();
});

it('retains the app cluster when another environment still owns a database but is missing from the spec', async () => {
  const { ctx, project } = awsProject();
  ctx.repos.environments.create({projectId: project.id, name: 'production', platformBindings: { aws: { sharedDatabase: true, databaseLoginAt: '2026-11-01' } } });
  const plan = vi.fn(async (_request: { state: { environmentId: string } }) => ({ ok: true, blockers: [], actions: [] }));
  vi.spyOn(shared, 'openTofuEngine').mockResolvedValue({ plan } as never);
  const spec = projectSpecSchema.parse({version: 1, project: project.name, environments: { blue: { hosting: { provider: 'aws' }, database: { placement: 'app' } } } });
  const result = await planAwsTeardown(ctx, {project, spec, specRevision: 1, environmentName: 'blue'});
  if ('blocked' in result) throw new Error(result.blocked.join(' '));
  expect(result.actions).toContainEqual(expect.objectContaining({ metadata: expect.objectContaining({ operation: 'awsDatabaseDrop' }) }));
  expect(plan.mock.calls.some(([request]) => request.state.environmentId === 'shared-testing')).toBe(false);
});

it.each([
  { sharedDatabase: false, siblingRegion: 'us-east-1' },
  { sharedDatabase: false, siblingRegion: 'us-west-2' },
  { sharedDatabase: true, siblingRegion: 'us-east-1' },
  { sharedDatabase: true, siblingRegion: 'us-west-2' },
])('uses only shared Aurora siblings for version and region (shared: $sharedDatabase, region: $siblingRegion)', async ({ sharedDatabase, siblingRegion }) => {
  const { ctx, project, region } = awsProject();
  ctx.repos.environments.create({ projectId: project.id, name: 'older', platformBindings: {
    aws: { databaseLoginAt: '2026-10-01T00:00:00Z', ...(sharedDatabase ? { sharedDatabase: true } : {}) },
  } });
  vi.spyOn(shared, 'openTofuEngine').mockResolvedValue({ plan: async () => ({ ok: true, blockers: [], actions: [] }) } as never);
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: {
    older: { hosting: { provider: 'aws', region: siblingRegion }, database: { version: 16 } },
    preview: { hosting: { provider: 'aws', region }, database: { version: 17, placement: 'app' } },
  } });
  const params = { project, spec, specRevision: 1, environmentName: 'preview' };
  const result = await planAwsInfrastructureEngine(ctx, params);
  if (sharedDatabase) {
    expect(result).toMatchObject({ blocked: [expect.stringMatching(siblingRegion === region ? /same Postgres version/ : /same account and region/)] });
  } else {
    expect(result, JSON.stringify(result)).toHaveProperty('actions');
    expect(native.newestAuroraVersion).toHaveBeenCalledWith(expect.anything(), 17);
  }
  if (sharedDatabase && siblingRegion !== region) {
    expect(await planAwsTeardown(ctx, params)).toMatchObject({ blocked: [expect.stringMatching(/same account and region/)] });
  } else if (!sharedDatabase) {
    expect(await planAwsTeardown(ctx, params)).toHaveProperty('actions');
  }
});

it.each(['fresh', 'dedicated', 'upgrade', 'wrong-native', 'complete'] as const)('plans and records the reviewed application-credential capability: %s', async scenario => {
  const { ctx, project, accountId, region } = awsProject();
  const fresh = scenario === 'fresh' || scenario === 'dedicated';
  const env = ctx.repos.environments.create({ projectId: project.id, name: 'testing', platformBindings: { aws: { kind: 'opentofu', ...(scenario !== 'dedicated' && { sharedDatabase: true }), ...(fresh ? {} : { databaseLoginAt: '2026-01-01T00:00:00Z' }) } } });
  const querySecretArn = `arn:aws:secretsmanager:${region}:${accountId}:secret:hypervibe/${env.id.toLowerCase()}/database-query-AbCd12`;
  if (scenario === 'complete') ctx.repos.environments.updatePlatformBindings(env.id, { aws: { ...env.platformBindings.aws as object, database: { querySecretArn, accountId, region, clusterArn: `arn:aws:rds:${region}:${accountId}:cluster:hv-db-app-shared-postgres`, name: 'app_testing', owner: 'app_testing_owner' } } });
  const engine = { plan: vi.fn(async ({ configuration }: any) => ({ ok: true, blockers: [], actions: configuration.files['database-access.tf.json'] ? [{
    id: 'database-query:credential', type: scenario === 'complete' ? 'noop' : 'create', verified: true, requiresConfirm: true, reason: 'Create the reviewed query credential resource.',
    resource: { kind: 'secret', name: 'database query access', provider: 'aws' },
  }] : [] })), inspectState: vi.fn(async (request: any) => ({ ok: true, present: true, value: request.project({ values: { root_module: { resources: [{
    address: 'aws_secretsmanager_secret.database_query', mode: 'managed', type: 'aws_secretsmanager_secret', values: {
      arn: querySecretArn, name: `hypervibe/${env.id.toLowerCase()}/database-query`, tags_all: { 'managed-by': 'hypervibe', 'hv-environment': scenario === 'wrong-native' ? 'foreign' : env.id.toLowerCase() },
    },
  }] } } }) })) };
  vi.spyOn(shared, 'openTofuEngine').mockResolvedValue(engine as never);
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: { testing: { hosting: { provider: 'aws', engine: 'opentofu' }, services: {}, database: { provider: 'rds' } } } });
  if (scenario === 'complete' || scenario === 'dedicated') spec.environments.testing!.database!.placement = 'dedicated';
  const planned = await planAwsInfrastructureEngine(ctx, { project, spec, specRevision: 1, environmentName: 'testing' });
  if ('blocked' in planned) throw new Error(JSON.stringify(planned));
  // Observed live on 2026-11-19: containers that start before DATABASE_URL is stored never start ("invalid ssm parameters"),
  // and the web service's creation waits for them. So a new environment's login comes before everything in its own plan,
  // and the query credential, which that plan creates, is filled in afterwards.
  const first = planned.actions.find(action => action.id === 'database-login:postgres');
  if (fresh) {
    expect(first).toMatchObject({ metadata: { appLogin: true, queryCredential: false, wakerSecrets: [] } });
    expect(first!.dependsOn ?? []).not.toContain('database-query:credential');
    expect(planned.actions.find(action => action.id === 'database-query:credential')!.dependsOn).toContain('database-login:postgres');
  } else expect(first).toBeUndefined();
  const action = planned.actions.find(action => action.id === 'database-login:query');
  if (scenario === 'complete') {
    expect(action).toBeUndefined();
    expect(planned.actions.every(action => action.type === 'noop')).toBe(true);
    expect(planned.warnings).toContainEqual(expect.stringMatching(/dedicated.*shared.*placement.*app/i));
    return;
  }
  expect(action).toMatchObject({ dependsOn: [...(fresh ? ['database-login:postgres'] : []), 'database-query:credential'], metadata: { appLogin: false, queryCredential: true } });
  expect(planned.confirmActions).toContain('database-query:credential');
  expect(planned.confirmActions).toContain(action!.id);
  const login = vi.spyOn(native, 'ensureDatabaseLogin').mockResolvedValue({ success: true, message: 'Stored the app credential.' });
  vi.spyOn(native, 'describeDatabaseCluster').mockResolvedValue({ clusterArn: `arn:aws:rds:${region}:${accountId}:cluster:${action!.metadata!.clusterIdentifier}`, secretArn: 'private-administrator-reference', endpoint: 'accepted.cluster.us-west-2.rds.amazonaws.com' });
  const run = ctx.repos.runs.findById(planned.planRunId)!;
  vi.spyOn(ConvergeExecutor.prototype, 'loadPlan').mockReturnValue({ run, document: run.plan } as never);
  vi.spyOn(ConvergeExecutor.prototype, 'execute').mockImplementation(async params => {
    const result = await params.handler!(action!, {} as never); return { success: result.success, receipts: [] };
  });
  const applied = await applyInfrastructureEngine(ctx, { project, spec, specRevision: 1, planId: planned.planRunId, confirmActions: planned.confirmActions });
  if (scenario === 'wrong-native') { expect(login).not.toHaveBeenCalled(); expect((ctx.repos.environments.findById(env.id)!.platformBindings.aws as any).database).toBeUndefined(); }
  else {
    expect(login, JSON.stringify(applied)).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ appLogin: false, queryCredential: { arn: querySecretArn, accountId, environmentId: env.id } }));
    expect(ctx.repos.environments.findById(env.id)!.platformBindings.aws).toMatchObject({
      databasePlacement: scenario === 'dedicated' ? 'dedicated' : 'app',
      sharedDatabase: scenario !== 'dedicated',
      database: { querySecretArn, clusterArn: `arn:aws:rds:${region}:${accountId}:cluster:${action!.metadata!.clusterIdentifier}` },
    });
  }
});
