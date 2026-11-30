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
import { planAwsInfrastructureEngine, applyAwsInfrastructureEngine, planAwsTeardown } from '../infrastructure-engine-aws.js';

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
  if (siblingRegion !== region) {
    expect(await planAwsTeardown(ctx, params)).toMatchObject({ blocked: [expect.stringMatching(/same account and region/)] });
  }
});

it.each(['fresh', 'upgrade', 'wrong-native', 'complete'] as const)('plans and records the reviewed application-credential capability: %s', async scenario => {
  const { ctx, project, accountId, region } = awsProject();
  const env = ctx.repos.environments.create({ projectId: project.id, name: 'testing', platformBindings: { aws: { kind: 'opentofu', sharedDatabase: true, ...(scenario === 'fresh' ? {} : { databaseLoginAt: '2026-01-01T00:00:00Z' }) } } });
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
  if (scenario === 'complete') spec.environments.testing!.database!.placement = 'dedicated';
  const planned = await planAwsInfrastructureEngine(ctx, { project, spec, specRevision: 1, environmentName: 'testing' });
  if ('blocked' in planned) throw new Error(JSON.stringify(planned));
  // Observed live on 2026-11-19: containers that start before DATABASE_URL is stored never start ("invalid ssm parameters"),
  // and the web service's creation waits for them. So a new environment's login comes before everything in its own plan,
  // and the query credential, which that plan creates, is filled in afterwards.
  const first = planned.actions.find(action => action.id === 'database-login:postgres');
  if (scenario === 'fresh') {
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
  expect(action).toMatchObject({ dependsOn: [...(scenario === 'fresh' ? ['database-login:postgres'] : []), 'database-query:credential'], metadata: { appLogin: false, queryCredential: true } });
  expect(planned.confirmActions).toContain('database-query:credential');
  expect(planned.confirmActions).toContain(action!.id);
  const login = vi.spyOn(native, 'ensureDatabaseLogin').mockResolvedValue({ success: true, message: 'Stored the app credential.' });
  vi.spyOn(native, 'describeDatabaseCluster').mockResolvedValue({ clusterArn: `arn:aws:rds:${region}:${accountId}:cluster:hv-db-app-shared-postgres`, secretArn: 'private-administrator-reference', endpoint: 'accepted.cluster.us-west-2.rds.amazonaws.com' });
  const run = ctx.repos.runs.findById(planned.planRunId)!;
  vi.spyOn(ConvergeExecutor.prototype, 'loadPlan').mockReturnValue({ run, document: run.plan } as never);
  vi.spyOn(ConvergeExecutor.prototype, 'execute').mockImplementation(async params => {
    const result = await params.handler!(action!, {} as never); return { success: result.success, receipts: [] };
  });
  const applied = await applyAwsInfrastructureEngine(ctx, { project, spec, specRevision: 1, planId: planned.planRunId, confirmActions: planned.confirmActions });
  if (scenario === 'wrong-native') { expect(login).not.toHaveBeenCalled(); expect((ctx.repos.environments.findById(env.id)!.platformBindings.aws as any).database).toBeUndefined(); }
  else {
    expect(login, JSON.stringify(applied)).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ appLogin: false, queryCredential: { arn: querySecretArn, accountId, environmentId: env.id } }));
    expect((ctx.repos.environments.findById(env.id)!.platformBindings.aws as any).database.querySecretArn).toBe(querySecretArn);
  }
});
