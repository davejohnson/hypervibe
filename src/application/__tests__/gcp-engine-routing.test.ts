import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { createCommandContext } from '../context.js';
import { CommandRegistry } from '../commands.js';
import { registerCoreTools } from '../../tools/core.tools.js';
import { registerLifecycleTools } from '../../tools/lifecycle.tools.js';
import { registerHvDeployTools } from '../../tools/hv-deploy.tools.js';
import { CloudRunAdapter } from '../../adapters/providers/gcp/cloudrun.adapter.js';
import { adapterFactory } from '../../domain/services/adapter.factory.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { PlanService } from '../../domain/plan/plan.service.js';
import * as engine from '../infrastructure-engine.js';
import * as bootstrap from '../../domain/services/gcp-bootstrap.service.js';
import { launchEnvironment } from '../launch.js';
import { executePlanApply } from '../apply-plan.js';
import { ConvergeExecutor } from '../../domain/plan/converge.executor.js';
import { firstProviderSpecValidationFailure } from '../../domain/services/provider-spec-validation.js';
import { providerRegistry } from '../../domain/registry/provider.registry.js';
import {
  registerImperativeFixtureProvider,
  unregisterImperativeFixtureProvider,
} from '../../test/imperative-fixture-provider.js';

// The product contract selects OpenTofu for every Cloud Run environment.
// Public command routing is real; terminal operations prohibit cloud mutations.
let directory: string;
beforeEach(() => {
  registerImperativeFixtureProvider();
  directory = mkdtempSync(path.join(tmpdir(), 'hv-gcp-routing-'));
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'test.db')).migrate();
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Network forbidden in routing probe'); }));
});
afterEach(() => {
  unregisterImperativeFixtureProvider();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  SqliteAdapter.resetInstance();
  rmSync(directory, { recursive: true, force: true });
});

function fixture(provider: 'fixture-hosting' | 'cloudrun' | 'aws' | 'azure', engineChoice?: 'opentofu') {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'routing-investigation', defaultPlatform: provider });
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: {
    staging: { hosting: { provider, ...(engineChoice ? { engine: engineChoice } : {}) }, services: { web: {} } },
  } });
  const commands = new CommandRegistry();
  registerCoreTools(commands, ctx);
  registerHvDeployTools(commands, ctx);
  const release = vi.spyOn(engine, 'releaseEngineServices').mockResolvedValue({ blocked: 'ENGINE_RELEASE_REACHED' });
  const infrastructure = vi.spyOn(engine, 'planInfrastructureEngine').mockResolvedValue({ blocked: ['ENGINE_PLAN_REACHED'] });
  const plan = vi.spyOn(PlanService.prototype, 'plan').mockResolvedValue({ error: 'LEGACY_PLANNER_REACHED' } as never);
  return { ctx, project, spec, commands, release, plan, infrastructure };
}

describe('GCP engine public routing', () => {
  it.each([['cloudrun', 'gcp'], ['aws', 'aws'], ['azure', 'azure']] as const)('releases a named %s environment once with its saved settings', async (provider, cloud) => {
    const f = fixture(provider);
    new ProjectSpecRepository().insert(f.project.id, 1, f.spec);
    f.release.mockResolvedValue({ applyRunId: 'release', results: [{ service: 'web', status: 'released', message: 'Running' }] });
    const result = await f.commands.execute('hv_deploy', { project: f.project.name, env: 'staging', cloud, includeEnvFile: false });
    expect(result).toMatchObject({ ok: true, data: { environment: 'staging', status: 'succeeded' }, next: ['hv_health'] });
    expect(f.release).toHaveBeenCalledOnce();
    expect(f.infrastructure).not.toHaveBeenCalled();
    expect(f.plan).not.toHaveBeenCalled();
  });

  it.each(['fixture-hosting', 'aws', 'azure'] as const)('refuses a Google release to %s before planning or deploying', async provider => {
    const f = fixture(provider);
    new ProjectSpecRepository().insert(f.project.id, 1, f.spec);
    const result = await f.commands.execute('hv_deploy', { project: f.project.name, env: 'staging', cloud: 'gcp', confirm: true });
    expect(result).toMatchObject({ ok: false, error: { code: 'VALIDATION', message: expect.stringContaining('staging') } });
    expect(f.release).not.toHaveBeenCalled();
    expect(f.plan).not.toHaveBeenCalled();
    expect(f.infrastructure).not.toHaveBeenCalled();
  });

  it.each([['cloudrun', 'gcp'], ['aws', 'aws'], ['azure', 'azure']] as const)('directs a %s branch release to the reviewed workflow', async (provider, cloud) => {
    const f = fixture(provider);
    const spec = projectSpecSchema.parse({ ...f.spec, gitRemoteUrl: 'https://github.com/example/app',
      environments: { staging: { ...f.spec.environments.staging, deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' } } } });
    new ProjectSpecRepository().insert(f.project.id, 1, spec);
    for (const route of [{ cloud, includeEnvFile: false }, {}]) {
      const result = await f.commands.execute('hv_deploy', { project: f.project.name, env: 'staging', confirm: true, ...route });
      expect(result).toMatchObject({ ok: false, agentInstruction: { action: 'continue' },
        error: { details: { suggestedCall: { command: 'hv_ci_status', input: { project: f.project.name } } } } });
    }
    expect(f.release).not.toHaveBeenCalled();
    expect(f.infrastructure).not.toHaveBeenCalled();
  });

  it('retains the protected deployment gate and releases exactly once with confirmation', async () => {
    const f = fixture('cloudrun');
    f.ctx.repos.projects.updatePolicies(f.project.id, () => ({ protectedEnvironments: ['staging'] }));
    new ProjectSpecRepository().insert(f.project.id, 1, f.spec);
    const input = { project: f.project.name, env: 'staging', cloud: 'gcp' };
    expect(await f.commands.execute('hv_deploy', input)).toMatchObject({ ok: false, error: { code: 'CONFIRM_REQUIRED' } });
    expect(f.release).not.toHaveBeenCalled();
    await f.commands.execute('hv_deploy', { ...input, confirm: true });
    expect(f.release).toHaveBeenCalledOnce();
  });

  it('refuses a conflicting saved binding even when the requested cloud matches the spec', async () => {
    const f = fixture('cloudrun');
    new ProjectSpecRepository().insert(f.project.id, 1, f.spec);
    f.ctx.repos.environments.create({ projectId: f.project.id, name: 'staging', platformBindings: { provider: 'aws' } });
    const result = await f.commands.execute('hv_deploy', { project: f.project.name, env: 'staging', cloud: 'gcp', confirm: true });
    expect(result).toMatchObject({ ok: false, agentInstruction: { action: 'ask_user' }, error: { details: { boundProvider: 'aws' } } });
    expect(f.release).not.toHaveBeenCalled();
  });

  it('honors an explicit opt-out from local settings on an existing manual release', async () => {
    const f = fixture('cloudrun');
    new ProjectSpecRepository().insert(f.project.id, 1, f.spec);
    const result = await f.commands.execute('hv_deploy', { project: f.project.name, env: 'staging', includeEnvFile: false });
    expect(result.error?.message).toBe('ENGINE_RELEASE_REACHED');
    expect(f.release).toHaveBeenCalledOnce();
  });

  it('keeps a named cloud release separate from runtime configuration changes', async () => {
    const f = fixture('cloudrun');
    new ProjectSpecRepository().insert(f.project.id, 1, f.spec);
    for (const input of [{ includeEnvFile: true }, { envFile: '.env' }, { envVars: { FOO: 'bar' } }, { secretRefs: {} }]) {
      expect(await f.commands.execute('hv_deploy', { project: f.project.name, env: 'staging', cloud: 'gcp', ...input }))
        .toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    }
    expect(f.release).not.toHaveBeenCalled();
  });

  it('blocks Cloud SQL aliases that take managed settings and lets an owner repair a saved spec', async () => {
    const f = fixture('cloudrun');
    const keys = [
      'NPM_TOKEN', 'NODE_AUTH_TOKEN', 'CLOUD_SQL_CONNECTION_NAME', 'PGHOST', 'PORT',
      'REDIS_URL', 'QUEUE_BACKEND', 'QUEUE_TOPIC_SEND_EMAIL', 'QUEUE_SUBSCRIPTION_SEND_EMAIL',
      'OBJECT_STORAGE_BUCKET', 'GOOGLE_CLOUD_STORAGE_BUCKET', 'AWS_SECRET_ACCESS_KEY',
      'AWS_ENDPOINT_URL', 'AWS_REQUEST_CHECKSUM_CALCULATION',
    ];
    const stored = projectSpecSchema.parse({ ...f.spec, environments: { staging: {
      hosting: { provider: 'cloudrun' }, database: { provider: 'cloudsql' },
      services: { web: { databaseEnvAliases: Object.fromEntries(keys.map(key => [key, 'DATABASE_URL'])) }, worker: { workloadKind: 'worker' } },
      cache: { provider: 'memorystore' }, queues: { 'send-email': {} },
      storage: { uploads: { provider: 'gcs', type: 'bucket', region: 'US', access: 's3', injectInto: ['web'] } },
    } } });
    const saved = new ProjectSpecRepository();
    saved.insert(f.project.id, 1, stored);
    const environmentLookup = vi.spyOn(f.ctx.repos.environments, 'findByProjectAndName');
    const result = await engine.planGcpInfrastructureEngine(f.ctx, { project: f.project, spec: stored, specRevision: 1, environmentName: 'staging' });
    expect(result).toMatchObject({ blocked: keys.map(key => expect.stringContaining(`"${key}"`)) });
    expect(environmentLookup).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();

    const corrected = structuredClone(stored);
    const environment = corrected.environments.staging;
    environment.services.web!.databaseEnvAliases = { APP_DATABASE_URL: 'DATABASE_URL' };
    environment.services.worker!.databaseEnvAliases = { OBJECT_STORAGE_BUCKET: 'DIRECT_URL' };
    const repair = await f.commands.execute('hv_spec', { project: f.project.name, spec: corrected, replace: true });
    expect(repair.ok, repair.error?.message).toBe(true);
    expect(saved.findLatest(f.project.id)?.document).toMatchObject({ environments: { staging: { services: {
      web: { databaseEnvAliases: { APP_DATABASE_URL: 'DATABASE_URL' } },
      worker: { databaseEnvAliases: { OBJECT_STORAGE_BUCKET: 'DIRECT_URL' } },
    } } } });
  });

  it.each([['web', true], ['worker', true], ['web', false]] as const)(
    'checks database alias destinations for each Cloud Run workload and the release job (%s, release %s)', async (primaryKind, release) => {
      const f = fixture('cloudrun');
      // https://docs.cloud.google.com/run/docs/container-contract#env-vars
      const jobKeys = ['CLOUD_RUN_JOB', 'CLOUD_RUN_EXECUTION', 'CLOUD_RUN_TASK_INDEX', 'CLOUD_RUN_TASK_ATTEMPT', 'CLOUD_RUN_TASK_COUNT'];
      const poolKeys = ['CLOUD_RUN_WORKER_POOL', 'CLOUD_RUN_REVISION'];
      const aliases = (...keys: string[]) => Object.fromEntries(keys.map(key => [key, 'DATABASE_URL']));
      const spec = projectSpecSchema.parse({ ...f.spec, environments: { staging: {
        hosting: { provider: 'cloudrun' }, database: { provider: 'cloudsql' },
        ...(release ? { migrations: { mode: 'releaseCommand', command: 'npm run migrate' } } : {}),
        services: {
          zeta: { workloadKind: primaryKind, databaseEnvAliases: aliases('CLOUD_RUN_EXECUTION') },
          alpha: { workloadKind: primaryKind, databaseEnvAliases: aliases('CLOUD_RUN_TASK_INDEX', 'X_GOOGLE_APP_DB') },
          worker: { workloadKind: 'worker', databaseEnvAliases: aliases(...poolKeys) },
          scheduled: { workloadKind: 'cron', cronSchedule: '0 1 * * *', startCommand: 'npm run daily', databaseEnvAliases: aliases(...jobKeys, 'CLOUD_RUN_REVISION') },
        },
      } } });
      const plan = await engine.planGcpInfrastructureEngine(f.ctx, { project: f.project, spec, specRevision: 1, environmentName: 'staging' });
      expect(plan).toMatchObject({ blocked: [
        ...(release ? [expect.stringMatching(/"CLOUD_RUN_TASK_INDEX".*"alpha"/)] : []),
        expect.stringMatching(/"X_GOOGLE_APP_DB".*"alpha"/),
        ...poolKeys.map(key => expect.stringContaining(`"${key}" for another setting on service "worker"`)),
        ...jobKeys.map(key => expect.stringContaining(`"${key}" for another setting on service "scheduled"`)),
      ] });
      expect(fetch).not.toHaveBeenCalled();
    });

  it.each([undefined, 'opentofu'] as const)('accepts hv_spec with engine=%s', async engineChoice => {
    const f = fixture('cloudrun', engineChoice);
    const result = await f.commands.execute('hv_spec', { project: f.project.name, spec: f.spec });
    expect(result.ok, 'Every Cloud Run spec selects OpenTofu').toBe(true);
    expect(f.release).not.toHaveBeenCalled();
    expect(f.plan).not.toHaveBeenCalled();
  });

  it.each(['aws', 'azure', 'cloudrun'] as const)('offers a settings review instead of restarting %s', async provider => {
    const f = fixture(provider);
    new ProjectSpecRepository().insert(f.project.id, 1, f.spec);
    const request = { project: f.project.name, env: 'staging' };
    const result = await f.commands.execute('hv_deploy', { ...request, redeployCurrent: true, confirm: true });
    expect(result).toMatchObject({ ok: false, agentInstruction: { action: 'continue' }, next: ['hv_plan'] });
    expect(result.error?.details).toEqual({ suggestedCall: { command: 'hv_plan', input: { ...request, scope: 'infrastructure' } } });
    expect(f.release).not.toHaveBeenCalled();
    expect(f.infrastructure).not.toHaveBeenCalled();
    const { suggestedCall } = result.error?.details as { suggestedCall: { command: string; input: Record<string, string> } };
    f.infrastructure.mockResolvedValue({ planRunId: 'review', environmentName: 'staging', specRevision: 1,
      actions: [], confirmActions: [], warnings: [] });
    expect(await f.commands.execute(suggestedCall.command, suggestedCall.input)).toMatchObject({
      ok: true, data: { planId: 'review', environment: 'staging', scope: 'infrastructure' } });
    expect(f.release).not.toHaveBeenCalled();
    const blocked = await f.commands.execute('hv_deploy', request);
    expect(blocked).toMatchObject({ ok: false, agentInstruction: { action: 'stop_and_report' } });
  });

  it.each([undefined, 'opentofu'] as const)('routes hv_deploy with persisted engine=%s', async engineChoice => {
    const f = fixture('cloudrun', engineChoice);
    // Existing persisted specs can predate the current provider maturity gate.
    new ProjectSpecRepository().insert(f.project.id, 1, f.spec);
    const result = await f.commands.execute('hv_deploy', { project: f.project.name, env: 'staging' });
    expect(f.release, 'Every Cloud Run deployment reaches the engine release boundary').toHaveBeenCalledOnce();
    expect(result).toMatchObject({ ok: false, error: { message: 'ENGINE_RELEASE_REACHED' } });
    expect(f.plan).not.toHaveBeenCalled();
  });

  it('retains non-engine public spec writes and legacy deploy routing', async () => {
    const f = fixture('fixture-hosting');
    const saved = await f.commands.execute('hv_spec', { project: f.project.name, spec: f.spec });
    expect(saved.ok).toBe(true);
    const deployed = await f.commands.execute('hv_deploy', { project: f.project.name, env: 'staging' });
    expect(deployed).toMatchObject({ ok: false, error: { message: 'LEGACY_PLANNER_REACHED' } });
    expect(f.plan).toHaveBeenCalledOnce();
    expect(f.release).not.toHaveBeenCalled();
  });

  it('infers the engine from the GCP provider for previously saved specs', () => {
    const absent = projectSpecSchema.parse({ version: 1, project: 'routing-probe', environments: { staging: { hosting: { provider: 'cloudrun' }, services: { web: {} } } } });
    const explicit = projectSpecSchema.parse({ version: 1, project: 'routing-probe', environments: { staging: { hosting: { provider: 'cloudrun', engine: 'opentofu' }, services: { web: {} } } } });
    // An older spec's engine flag is dropped on read; the two specs are the same document.
    expect(explicit.environments.staging.hosting).toEqual(absent.environments.staging.hosting);
    expect(explicit.environments.staging.hosting).not.toHaveProperty('engine');
    expect(engine.isEngineManaged(absent.environments.staging)).toBe(true);
    expect(engine.isEngineManaged(explicit.environments.staging)).toBe(true);
  });
  it.each([undefined, 'full', 'infrastructure'] as const)('routes hv_plan scope=%s to OpenTofu', async scope => {
    const f = fixture('cloudrun');
    new ProjectSpecRepository().insert(f.project.id, 1, f.spec);
    const result = await f.commands.execute('hv_plan', { project: f.project.name, env: 'staging', ...(scope ? { scope } : {}) });
    expect(f.infrastructure).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ ok: false, error: { details: { blocked: ['ENGINE_PLAN_REACHED'] } } });
    expect(f.plan).not.toHaveBeenCalled();
  });

  it.each(['secrets'])('rejects unsupported GCP scope=%s before either planner', async scope => {
    const f = fixture('cloudrun');
    new ProjectSpecRepository().insert(f.project.id, 1, f.spec);
    const result = await f.commands.execute('hv_plan', { project: f.project.name, env: 'staging', scope });
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining(`scope="${scope}" is not supported`) } });
    expect(f.plan).not.toHaveBeenCalled();
    expect(f.infrastructure).not.toHaveBeenCalled();
  });

  it('requires explicit backup intent on GCP without admitting either infrastructure planner', async () => {
    const f = fixture('cloudrun');
    new ProjectSpecRepository().insert(f.project.id, 1, f.spec);
    const result = await f.commands.execute('hv_plan', { project: f.project.name, env: 'staging', scope: 'backups' });
    expect(result).toMatchObject({ ok: false, error: { code: 'VALIDATION', message: expect.stringContaining('database.automatedBackups') } });
    expect(f.plan).not.toHaveBeenCalled();
    expect(f.infrastructure).not.toHaveBeenCalled();
  });

  it('rejects infrastructure actions relabeled as a credential plan before any executor', async () => {
    const f = fixture('cloudrun');
    const environment = f.ctx.repos.environments.create({ projectId: f.project.id, name: 'staging' });
    const run = f.ctx.repos.runs.create({ projectId: f.project.id, environmentId: environment.id, type: 'plan',
      plan: { kind: 'hv_plan', scope: 'credentials', environmentName: 'staging', specRevision: 1,
        observedFingerprint: null, lockEnvironmentIds: [environment.id], overrides: { delegatedSecretVarsEncrypted: 'not-a-credential-plan' },
        actions: [{ id: 'service:web', type: 'create', resource: { kind: 'service', name: 'web', provider: 'cloudrun' }, verified: true, reason: 'Unreviewed infrastructure' }] } });
    const execute = vi.spyOn(ConvergeExecutor.prototype, 'execute').mockRejectedValue(new Error('UNAUTHORIZED_EXECUTOR_REACHED'));
    const result = await executePlanApply(f.ctx, { project: f.project, spec: f.spec, specRevision: 1, planId: run.id, confirmActions: ['service:web'] });
    expect(result).toMatchObject({ kind: 'plan_not_found' });
    expect(execute).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('ignores an older engine flag on non-engine hosts: the spec is accepted and the engine is never reached', async () => {
    const f = fixture('fixture-hosting', 'opentofu');
    const result = await f.commands.execute('hv_spec', { project: f.project.name, spec: f.spec });
    expect(result.ok).toBe(true);
    expect(f.release).not.toHaveBeenCalled();
    expect(f.plan).not.toHaveBeenCalled();
  });
  it('admits engine-supported GCP capabilities while keeping legacy writers planned', () => {
    const f = fixture('cloudrun');
    const supported = projectSpecSchema.parse({ ...f.spec, environments: { staging: {
      ...f.spec.environments.staging,
      database: { provider: 'cloudsql' }, cache: { provider: 'memorystore' },
      storage: { uploads: { provider: 'gcs', type: 'bucket', region: 'us-central1', injectInto: ['web'] } }, queues: { jobs: {} },
    } } });
    expect(firstProviderSpecValidationFailure(supported)).toBeUndefined();
    expect(providerRegistry.lifecycleMaturity('cloudrun', 'hosting')?.status).toBe('planned');
    expect(providerRegistry.lifecycleMaturity('cloudsql', 'database')?.status).toBe('planned');
  });

  it('keeps validation scoped in a mixed non-engine/GCP project', async () => {
    const f = fixture('fixture-hosting');
    const mixed = projectSpecSchema.parse({ ...f.spec, environments: { ...f.spec.environments,
      gcp: { hosting: { provider: 'cloudrun' }, services: {}, email: { enabled: true } },
    } });
    new ProjectSpecRepository().insert(f.project.id, 1, mixed);
    const deployed = await f.commands.execute('hv_deploy', { project: f.project.name, env: 'staging' });
    expect(deployed).toMatchObject({ ok: false, error: { message: 'LEGACY_PLANNER_REACHED' } });
    expect(firstProviderSpecValidationFailure(mixed, 'gcp')).toMatchObject({ message: expect.stringContaining('email is not yet managed') });
    expect(f.release).not.toHaveBeenCalled();
  });

  it('fails closed for direct legacy PlanService calls with an old GCP spec', async () => {
    const f = fixture('cloudrun');
    f.plan.mockRestore();
    new ProjectSpecRepository().insert(f.project.id, 1, f.spec);
    const result = await new PlanService().plan(f.project, 'staging');
    expect(result).toMatchObject({ error: expect.stringContaining('managed by the OpenTofu engine') });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([['cloudrun', 'gcp'], ['aws', 'aws'], ['azure', 'azure']] as const)(
    'identifies the %s environment when blocking a legacy plan before its executor can mutate', async (provider, engineId) => {
      const f = fixture(provider);
      const environment = f.ctx.repos.environments.create({ projectId: f.project.id, name: 'staging' });
      const run = f.ctx.repos.runs.create({ projectId: f.project.id, environmentId: environment.id, type: 'plan',
        plan: { kind: 'hv_plan', scope: 'full', environmentName: 'staging', specRevision: 1,
          observedFingerprint: null, actions: [{ id: 'service:web', type: 'create', resource: { kind: 'service', name: 'web', provider }, verified: true, reason: 'Old provider plan' }] } });
      const execute = vi.spyOn(ConvergeExecutor.prototype, 'execute').mockRejectedValue(new Error('LEGACY_EXECUTOR_REACHED'));
      const result = await executePlanApply(f.ctx, { project: f.project, spec: f.spec, specRevision: 1, planId: run.id, confirmActions: ['service:web'] });
      expect(result).toMatchObject({ kind: 'blocked', applyBlocked: [{ provider: engineId, reason: expect.stringContaining('requires an OpenTofu plan') }] });
      new ProjectSpecRepository().insert(f.project.id, 1, f.spec);
      const reply = await f.commands.execute('hv_apply', { project: f.project.name, planId: run.id, confirmActions: ['service:web'] });
      expect(reply).toMatchObject({ ok: false, agentInstruction: { action: 'continue' }, next: ['hv_plan'],
        error: { details: { blocked: [{ provider: engineId }], suggestedCall: { command: 'hv_plan',
          input: { project: f.project.name, env: 'staging', scope: 'infrastructure' } } } } });
      expect(execute).not.toHaveBeenCalled();
    });

  it('does not suggest a new plan when the recorded environment differs from the saved target', async () => {
    const f = fixture('aws');
    new ProjectSpecRepository().insert(f.project.id, 1, f.spec);
    f.ctx.repos.environments.create({ projectId: f.project.id, name: 'staging' });
    const other = f.ctx.repos.environments.create({ projectId: f.project.id, name: 'other' });
    const run = f.ctx.repos.runs.create({ projectId: f.project.id, environmentId: other.id, type: 'plan',
      plan: { kind: 'hv_plan', scope: 'full', environmentName: 'staging', specRevision: 1, observedFingerprint: null, actions: [] } });
    const result = await f.commands.execute('hv_apply', { project: f.project.name, planId: run.id });
    expect(result).toMatchObject({ ok: false, agentInstruction: { action: 'stop_and_report' } });
    expect(result.error?.details).not.toHaveProperty('suggestedCall');
  });

  it('launches a saved GCP spec without an engine flag', async () => {
    const f = fixture('cloudrun');
    vi.spyOn(engine, 'engineGcpAdapter').mockResolvedValue(undefined);
    const prepare = vi.spyOn(bootstrap, 'runGcpBootstrap').mockResolvedValue({ success: false, mode: 'preview', error: 'BOOTSTRAP_REACHED' });
    const result = await launchEnvironment(f.ctx, { project: f.project, spec: f.spec, specRevision: 1, environmentName: 'staging' });
    expect(prepare).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ status: 'blocked', message: 'BOOTSTRAP_REACHED' });
  });

  it('blocks unsupported GCP intent before launch creates an account or grants access', async () => {
    const f = fixture('cloudrun');
    const unsupported = projectSpecSchema.parse({ ...f.spec, environments: { staging: { ...f.spec.environments.staging, email: { enabled: true } } } });
    const adapter = vi.spyOn(engine, 'engineGcpAdapter').mockResolvedValue(undefined);
    const prepare = vi.spyOn(bootstrap, 'runGcpBootstrap').mockResolvedValue({ success: false, mode: 'preview', error: 'BOOTSTRAP_REACHED' });
    const result = await launchEnvironment(f.ctx, { project: f.project, spec: unsupported, specRevision: 1, environmentName: 'staging' });
    expect(result).toMatchObject({ status: 'blocked', message: expect.stringContaining('email is not yet managed') });
    expect(prepare).not.toHaveBeenCalled();
    expect(adapter).not.toHaveBeenCalled();
  });

  it('reads Google workload status without opening the engine to inspect secret versions', async () => {
    const f = fixture('cloudrun');
    new ProjectSpecRepository().insert(f.project.id, 1, f.spec);
    vi.spyOn(engine, 'engineWorkerStatus').mockResolvedValue({ workers: [], warnings: [] });
    const credentials = vi.spyOn(engine, 'resolveEngineContext').mockResolvedValue({ blocked: 'No secret access.' });
    expect(await f.commands.execute('hv_status', { project: f.project.name, env: 'staging' })).toMatchObject({ ok: true });
    expect(credentials).not.toHaveBeenCalled();
  });

  it('uses engine status for a saved GCP spec without an engine flag', async () => {
    const f = fixture('cloudrun');
    new ProjectSpecRepository().insert(f.project.id, 1, f.spec);
    const status = vi.spyOn(engine, 'engineWorkerStatus').mockResolvedValue({ blocked: 'ENGINE_STATUS_REACHED' });
    const result = await f.commands.execute('hv_status', { project: f.project.name, env: 'staging' });
    expect(status).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ ok: false, error: { message: 'ENGINE_STATUS_REACHED' } });
  });

  it('routes Cloud Run retained-resource cleanup through hv_import, hv_plan scope="retained-cleanup", and hv_apply without opening OpenTofu', async () => {
    vi.stubEnv('HYPERVIBE_RETAINED_DELETE_DELAY_MS', '0');
    const f = fixture('cloudrun');
    f.plan.mockRestore();
    registerLifecycleTools(f.commands, f.ctx);
    const spec = projectSpecSchema.parse({
      version: 1,
      project: f.project.name,
      environments: {
        staging: {
          hosting: { provider: 'cloudrun', region: 'us-west1' },
          services: { web: {} },
        },
      },
    });
    new ProjectSpecRepository().insert(f.project.id, 1, spec);
    const env = f.ctx.repos.environments.create({
      projectId: f.project.id,
      name: 'staging',
      platformBindings: {
        provider: 'cloudrun',
        projectId: 'gcp-project',
        environmentId: 'us-west1',
        services: { web: { serviceId: 'web-prod' } },
      },
    });
    const conn = f.ctx.repos.connections.create({
      provider: 'cloudrun',
      scope: null,
      credentialsEncrypted: getSecretStore().encryptObject({
        projectId: 'gcp-project',
        credentials: JSON.stringify({
          type: 'service_account',
          project_id: 'gcp-project',
          private_key: 'dummy',
          client_email: 'deploy@gcp-project.iam.gserviceaccount.com',
        }),
      }),
    });
    f.ctx.repos.connections.updateStatus(conn.id, 'verified');

    const makeAdapter = async (): Promise<CloudRunAdapter> => {
      const adapter = new CloudRunAdapter();
      await adapter.connect({
        projectId: 'gcp-project',
        region: 'us-west1',
        credentials: JSON.stringify({
          type: 'service_account',
          project_id: 'gcp-project',
          private_key: 'dummy',
          client_email: 'deploy@gcp-project.iam.gserviceaccount.com',
        }),
      });
      (adapter as unknown as { accessToken: string; tokenExpiry: Date }).accessToken = 'token';
      (adapter as unknown as { accessToken: string; tokenExpiry: Date }).tokenExpiry = new Date(Date.now() + 60_000);
      vi.spyOn(adapter, 'observe').mockResolvedValue({
        provider: 'cloudrun',
        observedAt: '2026-12-29T00:00:00Z',
        projectExists: true,
        projectId: 'gcp-project',
        environmentId: 'us-west1',
        services: [],
        databases: [],
        partial: false,
        warnings: [],
      });
      return adapter;
    };
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockImplementation(async () => ({ success: true, adapter: await makeAdapter() }));
    vi.spyOn(f.ctx.adapterFactory, 'getProviderAdapter').mockImplementation(async () => ({ success: true, adapter: await makeAdapter() }));

    let present = true;
    const targetId = 'projects/gcp-project/locations/us-central1/services/papercut-l4';
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === `https://run.googleapis.com/v2/${targetId}` && method === 'GET') {
        if (!present) return new Response('not found', { status: 404 });
        return Response.json({ name: targetId, uid: 'uid-legacy', generation: '1', uri: 'https://papercut-l4-uc.a.run.app' });
      }
      if (url === `https://run.googleapis.com/v2/${targetId}` && method === 'DELETE') {
        present = false;
        return Response.json({ name: 'projects/gcp-project/locations/us-central1/operations/op-del', done: true });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }));

    const imported = await f.commands.execute('hv_import', {
      provider: 'cloudrun',
      mode: 'retained-resource-cleanup',
      project: f.project.name,
      env: 'staging',
      resource: 'service',
      id: targetId,
      region: 'us-central1',
      confirm: true,
    });
    expect(imported).toMatchObject({ ok: true });

    const planned = await f.commands.execute('hv_plan', {
      project: f.project.name,
      env: 'staging',
      scope: 'retained-cleanup',
    });
    expect(planned).toMatchObject({
      ok: true,
      data: {
        scope: 'retained-cleanup',
        verified: true,
        actions: [{
          id: 'retained-resource:cloudrun:service:destroy',
          type: 'destroy',
          verified: true,
          dataBearing: true,
          requiresConfirm: true,
        }],
      },
    });
    expect(f.infrastructure).not.toHaveBeenCalled();

    const planId = (planned.data as { planId: string }).planId;
    const applied = await f.commands.execute('hv_apply', {
      project: f.project.name,
      planId,
      confirmActions: ['retained-resource:cloudrun:service:destroy'],
    });
    expect(applied).toMatchObject({ ok: true });
    expect(present).toBe(false);
    expect(f.ctx.repos.environments.findById(env.id)?.platformBindings.previousResource).toBeUndefined();
  });


});
