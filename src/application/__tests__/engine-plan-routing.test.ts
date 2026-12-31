import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import { PlanService } from '../../domain/plan/plan.service.js';
import { registerCoreTools } from '../../tools/core.tools.js';
import { createCommandContext } from '../context.js';
import { CommandRegistry } from '../commands.js';
import { recordEnginePlan, specWithoutEnvironment } from '../engine-shared.js';
import { cloudEngines } from '../cloud-engines.js';
import { engineSecretStore } from '../engine-secrets.js';
import * as engine from '../infrastructure-engine.js';
import * as awsEngine from '../infrastructure-engine-aws.js';
import * as movedDomains from '../moved-domain-record.js';
import {
  registerImperativeFixtureProvider,
  unregisterImperativeFixtureProvider,
} from '../../test/imperative-fixture-provider.js';

let directory: string;
beforeEach(() => {
  registerImperativeFixtureProvider();
  directory = mkdtempSync(path.join(tmpdir(), 'hv-engine-plan-routing-'));
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'test.db')).migrate();
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Network forbidden in command routing tests'); }));
});
afterEach(() => {
  unregisterImperativeFixtureProvider();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  SqliteAdapter.resetInstance();
  rmSync(directory, { recursive: true, force: true });
});

function fixture(provider: 'aws' | 'cloudrun' | 'azure' | 'fixture-hosting', dependency?: 'migration' | 'traffic') {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'engine-plan-routing', defaultPlatform: provider });
  const bucket = (provider: string, region: string) => ({ files: { provider, region, type: 'bucket', injectInto: [] } });
  const storage = provider === 'aws' ? bucket('s3', 'us-east-1') : provider === 'azure' ? bucket('azureblob', 'eastus2') : bucket('gcs', 'us-central1');
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: {
    staging: { hosting: { provider }, services: { web: {} }, ...(dependency === 'migration' && { storage }) },
    ...(dependency && { live: { hosting: { provider: 'fixture-hosting' }, services: { web: {} }, ...(dependency === 'migration'
      ? { storage: bucket('fixture-hosting', 'us-east-1'), dataMigration: { id: 'copy', fromEnvironment: 'staging', include: { storage: ['files'] } } }
      : { domain: 'site.example.org', domainProxy: true, domainTarget: { environment: 'staging', service: 'web' },
        maintenance: { enabled: true, mode: 'application', page: 'off' } }) } }),
  } });
  new ProjectSpecRepository().insert(project.id, 1, spec);
  const commands = new CommandRegistry();
  registerCoreTools(commands, ctx);
  const infrastructure = vi.spyOn(engine, 'planInfrastructureEngine').mockResolvedValue({ blocked: ['INFRASTRUCTURE_REACHED'] });
  const teardown = vi.spyOn(awsEngine, 'planAwsTeardown').mockResolvedValue({ blocked: ['AWS_TEARDOWN_REACHED'] });
  const scoped = vi.spyOn(PlanService.prototype, 'plan').mockResolvedValue({ error: 'SCOPED_PLANNER_REACHED' } as never);
  return { ctx, project, spec, commands, infrastructure, teardown, scoped };
}

describe('saved cloud ownership at hv_apply', () => {
  const google = { gcpProjectId: 'reviewed-project', region: 'us-central1' };
  const aws = { aws: { accountId: '123456789012', region: 'us-east-1', prefix: 'app' } };
  const azure = { azure: { subscriptionId: 'subscription', resourceGroup: 'app', prefix: 'app' } };

  async function dispatch(hosting: Parameters<typeof fixture>[0], target: Record<string, unknown>, dependency?: 'migration') {
    const { ctx, project, commands } = fixture(hosting, dependency);
    const env = ctx.repos.environments.create({ projectId: project.id, name: 'staging' });
    const state = { projectId: project.id, environmentId: env.id, partition: 'environment',
      provider: target.gcpProjectId ? 'gcp' : target.aws ? 'aws' : 'azure' };
    const actions = target.serverRemoval ? [{ id: 'shared-database:unprotect-server', type: 'update', requiresConfirm: true,
      verified: true, reason: 'Review removal protection.', resource: { kind: 'database', name: 'shared', provider: 'gcp' },
      metadata: { operation: 'gcpSharedDatabase', step: 'unprotect-server' } }]
      : [{ id: 'dns:site', type: 'noop', verified: true, reason: 'DNS already matches.',
          resource: { kind: 'domain', name: 'app.example.com', provider: 'cloudflare' } }];
    const plan = ctx.repos.runs.create({ projectId: project.id, environmentId: env.id, type: 'plan', plan: {
      kind: 'hv_plan', scope: 'infrastructure-engine', environmentName: env.name, specRevision: 1,
      observedFingerprint: null, actions, warnings: [], engine: { planId: 'saved', state, ...target },
    } });
    ctx.repos.runs.updateStatus(plan.id, 'succeeded');
    const reached: string[] = [];
    for (const cloud of cloudEngines) vi.spyOn(cloud, 'apply').mockImplementation(async () => {
      reached.push(cloud.id);
      return { kind: 'blocked', reason: 'Stopped before cloud access.' };
    });
    const result = await commands.execute('hv_apply', { project: project.name, planId: plan.id, confirmActions: target.serverRemoval ? [actions[0]!.id] : [] });
    expect(fetch).not.toHaveBeenCalled();
    return { reached, result, displayed: ctx.repos.runs.planCloudTarget(plan.id)?.provider };
  }

  it.each([['cloudrun', google], ['aws', aws], ['azure', azure]] as const)(
    'rechecks a saved %s teardown before dispatch while a migration still needs it', async (host, target) => {
      const { reached, result } = await dispatch(host, { ...target, teardown: true }, 'migration');
      expect(reached).toEqual([]);
      expect(result).toMatchObject({ ok: false, error: { details: { blocked: [{ reason: expect.stringMatching(/live.*migration/i) }] } } });
    });

  it.each(['cloudrun', 'aws', 'azure'] as const)('allows a renamed %s preview to leave during an unrelated migration', async provider => {
    const f = fixture(provider, 'migration');
    f.teardown.mockRestore();
    const store = new SpecStore();
    const { spec } = store.merge(f.project, {
      primaryEnvironment: 'review', environmentNames: { review: 'preview' },
      environments: { review: { hosting: { provider }, services: { web: {} } } },
      secrets: {
        SHARED: { ownership: 'delegated', principal: 'owner', environments: ['staging', 'review'] },
        REVIEW_ONLY: { ownership: 'delegated', principal: 'owner', environments: ['review'] },
      },
    });
    // The public command boundary resolves a renamed environment before selecting its engine.
    const commands = new CommandRegistry(f.ctx);
    registerCoreTools(commands, f.ctx);
    const plan = await commands.execute('hv_plan', { project: f.project.name, env: 'preview', scope: 'teardown' });
    expect(plan).toMatchObject({ error: { details: { blocked: [expect.stringContaining('hv_connections')] } } });
    expect(store.get(f.project)?.spec).toEqual(spec);
    const remaining = store.merge(f.project, specWithoutEnvironment(spec, 'review')).spec;
    expect(remaining.environments).toEqual(f.spec.environments);
    expect(remaining.secrets.SHARED?.environments).toEqual(['staging']);
    expect(remaining.secrets.REVIEW_ONLY).toBeUndefined();
    expect(remaining.primaryEnvironment).toBeUndefined();
    expect(remaining.environmentNames?.review).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['cloudrun', 'migration'], ['aws', 'migration'], ['azure', 'migration'], ['aws', 'traffic'], ['azure', 'traffic'],
  ] as const)('blocks %s teardown until the %s reference is removed', async (provider, dependency) => {
    const f = fixture(provider, dependency);
    f.teardown.mockRestore();
    const plan = () => f.commands.execute('hv_plan', { project: f.project.name, env: 'staging', scope: 'teardown' });
    const reason = dependency === 'traffic' ? /live.*traffic.*staging.*hv_spec/i : /live.*migration.*hv_spec/i;
    expect(await plan()).toMatchObject({ ok: false, error: { details: { blocked: [expect.stringMatching(reason)] } } });
    const live = dependency === 'traffic' ? { domainTarget: null, maintenance: { page: 'active' } } : { dataMigration: null };
    const edited = await f.commands.execute('hv_spec', { project: f.project.name, spec: { environments: { live } } });
    expect(edited.ok, JSON.stringify(edited)).toBe(true);
    // Once unblocked, the real planner reaches the cloud connection check in this offline project.
    expect(await plan()).toMatchObject({ error: { details: { blocked: [expect.stringContaining('hv_connections')] } } });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('protects a recorded repository owner while allowing an unpinned main environment to leave', async () => {
    const f = fixture('aws');
    f.teardown.mockRestore();
    const store = new SpecStore();
    const { spec } = store.merge(f.project, { github: { canonicalEnvironment: 'staging' },
      environments: { live: { hosting: { provider: 'aws' }, services: { web: {} } } } });
    const staging = f.ctx.repos.environments.create({ projectId: f.project.id, name: 'staging' });
    const plan = () => f.commands.execute('hv_plan', { project: f.project.name, env: 'staging', scope: 'teardown' });
    expect(await plan()).toMatchObject({ error: { details: { blocked: [expect.stringContaining('hv_connections')] } } });
    f.ctx.repos.environments.updatePlatformBindings(staging.id, { github: {
      delegatedActionsBindings: [{ name: 'CI_TOKEN', target: 'repository', principal: 'github:owner', valueHash: 'a'.repeat(64),
        actionId: 'secret:github:repository:CI_TOKEN', syncedAt: '2025-01-01' }],
    } });
    const reason = /Repository ownership is recorded in "staging"/;
    expect(() => store.merge(f.project, specWithoutEnvironment(spec, 'staging'))).toThrow(reason);
    expect(await plan()).toMatchObject({ error: { details: { blocked: [expect.stringMatching(reason)] } } });
    expect(store.get(f.project)?.spec).toEqual(spec);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['cloudrun', google, 'gcp'], ['aws', aws, 'aws'], ['azure', azure, 'azure'],
    ['cloudrun', { ...google, teardown: true }, 'gcp'], ['aws', { ...aws, teardown: true }, 'aws'],
    ['azure', { ...azure, teardown: true }, 'azure'],
    // The environment is just where the app-wide database review is filed.
    ['aws', { ...google, serverRemoval: true, state: undefined }, 'gcp'],
  ] as const)('uses the reviewed %s target for %s', async (host, target, provider) => {
    const { reached, displayed } = await dispatch(host, target);
    expect({ reached, displayed }).toEqual({ reached: [provider], displayed: provider });
  });

  it.each([
    ['aws', {}], ['aws', { ...aws, ...azure }], ['cloudrun', { ...google, aws: {} }],
    ['aws', { ...aws, state: { provider: 'gcp' } }], ['aws', { accountId: aws.aws.accountId }],
    ['aws', { accountId: aws.aws.accountId, aws: { region: 'us-east-1', prefix: 'app' } }],
    ['azure', { subscriptionId: azure.azure.subscriptionId, azure: { resourceGroup: 'app', prefix: 'app' } }],
    ['azure', { azure: { ...azure.azure, prefix: ' ' } }], ['aws', { aws: { ...aws.aws, region: 5 } }],
    ['aws', { aws: { accountId: aws.aws.accountId } }], ['cloudrun', { gcpProjectId: google.gcpProjectId }],
    ['azure', aws], ['aws', google], ['cloudrun', azure], ['aws', { ...aws, state: undefined }],
    ['azure', { ...azure, state: { provider: 'azure', projectId: 'another', environmentId: 'previous', partition: 'environment' } }],
  ] as const)('blocks missing or conflicting ownership before calling a cloud for %s %s', async (host, target) => {
    const { reached, result } = await dispatch(host, target);
    expect(reached).toEqual([]);
    expect(result).toMatchObject({ ok: false, error: { details: { blocked: [{ reason: expect.stringContaining('hv_plan') }] } } });
  });

  it.each([['azure', {}], ['aws', google]] as const)('rejects conflicting project store targets (%s, %s)', async (provider, extra) => {
    const { ctx, project, commands } = fixture('aws');
    const env = ctx.repos.environments.create({ projectId: project.id, name: 'staging' });
    const plan = ctx.repos.runs.create({ projectId: project.id, environmentId: env.id, type: 'plan', plan: {
      kind: 'hv_plan', scope: 'project-engine-state', environmentName: env.name, specRevision: 1, observedFingerprint: null,
      actions: [{ id: 'project-state:transfer', type: 'update', verified: true, requiresConfirm: true, reason: 'Transfer storage.',
        resource: { kind: 'storage', name: 'store', provider } }],
      engine: { ...extra, projectManagement: { step: 'transfer', configuration: 'config', repository: 'example/site',
        sources: [], bindingDigest: 'digest', label: 'store' } },
    } });
    ctx.repos.runs.updateStatus(plan.id, 'succeeded');
    expect(ctx.repos.runs.planCloudTarget(plan.id)).toBeUndefined();
    const result = await commands.execute('hv_apply', { project: project.name, planId: plan.id, confirmActions: ['project-state:transfer'] });
    expect(result).toMatchObject({ ok: false, error: { details: { blocked: [{ reason: expect.stringContaining('cloud target') }] } } });
  });

  it('does not open a Google secret store for an unmanaged environment', async () => {
    const { ctx, project, spec } = fixture('fixture-hosting');
    const stores = cloudEngines.map(cloud => vi.spyOn(cloud, 'secretStore').mockResolvedValue({ blocked: 'reached' }));
    expect(await engineSecretStore(ctx, project, spec, 'staging')).toHaveProperty('blocked');
    for (const store of stores) expect(store).not.toHaveBeenCalled();
  });
});

// Contracts: GCP selects its engine automatically (ARCHITECTURE.md); AWS teardown
// includes optional final-snapshot deletion, including after spec removal
// (docs/opentofu-engine-aws.md). Terminal planners are replaced to forbid writes;
// the public command validation, persisted spec selection and dispatch stay real.
describe('engine hv_plan command boundaries', () => {
  it('asks for a new infrastructure plan after an ordinary spec edit before contacting the cloud', async () => {
    const f = fixture('aws');
    const env = f.ctx.repos.environments.create({ projectId: f.project.id, name: 'staging' });
    const review = (revision: number) => recordEnginePlan({ projectId: f.project.id, environmentId: env.id,
      environmentName: env.name, specRevision: revision, actions: [], warnings: [],
      engine: { planId: 'offline-review',
        state: { provider: 'aws', projectId: f.project.id, environmentId: env.id, partition: 'environment' },
        aws: { accountId: '123456789012', region: 'us-east-1', prefix: 'app' } } });
    const original = review(1);
    new ProjectSpecRepository().insert(f.project.id, 2, projectSpecSchema.parse({ ...f.spec, environments: {
      staging: { ...f.spec.environments.staging, services: { web: { healthCheckPath: '/ready' } } },
    } }));
    const apply = vi.spyOn(awsEngine, 'applyAwsInfrastructureEngine').mockResolvedValue({ kind: 'blocked', reason: 'Reached AWS.' });
    const syncDomain = vi.spyOn(movedDomains, 'syncMovedDomainRecord');
    const browser = await f.commands.execute('hv_apply', { project: f.project.name, planId: original.planRunId, useBrowserApproval: true });
    expect(browser).toMatchObject({ ok: false, error: { details: { planId: original.planRunId } }, next: ['hv_runs'] });
    const result = await f.commands.execute('hv_apply', { project: f.project.name, planId: original.planRunId });
    expect(result).toMatchObject({ ok: false, error: { code: 'VALIDATION', message: expect.stringContaining('hv_plan') },
      agentInstruction: { action: 'continue' }, next: ['hv_plan'] });
    expect(apply).not.toHaveBeenCalled();
    expect(syncDomain).not.toHaveBeenCalled();
    await f.commands.execute('hv_apply', { project: f.project.name, planId: review(2).planRunId });
    expect(apply).toHaveBeenCalledOnce();
  });

  it('rejects a cache outside the default Google region before looking for a connection', async () => {
    const { ctx, spec, project } = fixture('cloudrun');
    spec.environments.staging!.cache = { provider: 'memorystore', engine: 'redis', region: 'europe-west2' };
    expect(await engine.planGcpInfrastructureEngine(ctx, { project, spec, specRevision: 1, environmentName: 'staging' }))
      .toEqual({ blocked: [expect.stringMatching(/cache.*europe-west2.*us-central1/i)] });
  });

  it('shows a newly declared secret reader alongside exact, dated applied controls', async () => {
    const f = fixture('aws');
    const env = f.ctx.repos.environments.create({ projectId: f.project.id, name: 'staging', platformBindings: { provider: 'aws' } });
    const original = projectSpecSchema.parse({ ...f.spec, environments: { staging: { ...f.spec.environments.staging,
      services: { web: {}, worker: { workloadKind: 'worker' } } } }, secrets: {
        API_KEY: { principal: 'owner', environments: ['staging'], services: ['web'] } } });
    const store = new ProjectSpecRepository();
    store.insert(f.project.id, 2, original);
    const action = { id: 'storage:uploads', type: 'noop' as const, verified: true, reason: 'Refreshed.',
      resource: { kind: 'storage' as const, name: 'uploads', provider: 'aws' }, metadata: { access: [
        { field: 'aws_s3_bucket_public_access_block.uploads.block_public_policy', from: 'bucket safeguard enabled', to: 'bucket safeguard enabled' },
        { field: 'hidden', from: 'sensitive-value', to: 'sensitive-value' }] } };
    const last = recordEnginePlan({ projectId: f.project.id, environmentId: env.id, environmentName: env.name, specRevision: 2,
      actions: [action], warnings: [], engine: { planId: 'old' } });
    const reservation = f.ctx.repos.runs.reserveApply({ projectId: f.project.id, environmentId: env.id, environmentName: env.name, specRevision: 2, planRunId: last.planRunId });
    if (!reservation.reserved) throw new Error('Expected a new apply');
    f.ctx.repos.runs.updateStatus(reservation.run.id, 'succeeded');
    const updated = projectSpecSchema.parse({ ...original, secrets: { API_KEY: { ...original.secrets.API_KEY, services: ['web', 'worker'] } } });
    store.insert(f.project.id, 3, updated);
    const second = recordEnginePlan({ projectId: f.project.id, environmentId: env.id, environmentName: env.name, specRevision: 3,
      actions: [action], warnings: [], engine: { planId: 'failed' } });
    const failed = f.ctx.repos.runs.reserveApply({ projectId: f.project.id, environmentId: env.id, environmentName: env.name, specRevision: 3, planRunId: second.planRunId });
    if (!failed.reserved) throw new Error('Expected another apply');
    f.ctx.repos.runs.updateStatus(failed.run.id, 'failed');
    for (let i = 0; i < 51; i++) f.ctx.repos.runs.create({ type: 'diagnostic', projectId: f.project.id, environmentId: env.id });
    f.infrastructure.mockResolvedValue({ ...last, planRunId: 'next', specRevision: 3 });
    const plan = await f.commands.execute('hv_plan', { project: f.project.name, env: env.name, scope: 'infrastructure' });
    expect(plan).toMatchObject({ ok: true, data: { accessReview: { secretReaderChangesSinceAppliedSpec: [
      { name: 'API_KEY', previous: ['web'], current: ['web', 'worker'] }] } } });
    const status = await f.commands.execute('hv_status', { project: f.project.name, env: env.name });
    expect(status).toMatchObject({ ok: true, data: { accessReview: { lastCloudObservation: { controls: [{ observed: 'bucket safeguard enabled' }] },
      latestApply: { status: 'failed' }, lastSuccessfulApply: { recordedControls: [{ applied: 'bucket safeguard enabled' }] } } } });
    expect(JSON.stringify(status)).not.toContain('sensitive-value');
  });
  it.each([undefined, false, true])('reaches AWS teardown with deleteFinalSnapshot=%s', async deleteFinalSnapshot => {
    const f = fixture('aws');
    const result = await f.commands.execute('hv_plan', { project: f.project.name, env: 'staging', scope: 'teardown',
      ...(deleteFinalSnapshot !== undefined ? { deleteFinalSnapshot } : {}) });
    expect(result).toMatchObject({ ok: false, error: { details: { blocked: ['AWS_TEARDOWN_REACHED'] } } });
    expect(f.teardown).toHaveBeenCalledExactlyOnceWith(f.ctx, {
      project: expect.objectContaining({ id: f.project.id }), spec: f.spec, specRevision: 1, environmentName: 'staging',
      ...(deleteFinalSnapshot ? { deleteFinalSnapshot } : {}),
    });
    expect(f.infrastructure).not.toHaveBeenCalled();
    expect(f.scoped).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps final snapshot cleanup reachable after the AWS environment leaves the spec', async () => {
    const f = fixture('aws');
    const result = await f.commands.execute('hv_plan', { project: f.project.name, env: 'removed-environment',
      scope: 'teardown', deleteFinalSnapshot: true });
    expect(result).toMatchObject({ ok: false, error: { details: { blocked: ['AWS_TEARDOWN_REACHED'] } } });
    expect(f.teardown).toHaveBeenCalledWith(f.ctx, expect.objectContaining({ environmentName: 'removed-environment', deleteFinalSnapshot: true }));
    expect(f.infrastructure).not.toHaveBeenCalled();
    expect(f.scoped).not.toHaveBeenCalled();
  });

  it('keeps AWS explicit infrastructure dispatch available', async () => {
    const f = fixture('aws');
    const result = await f.commands.execute('hv_plan', { project: f.project.name, env: 'staging', scope: 'infrastructure' });
    expect(result).toMatchObject({ ok: false, error: { details: { blocked: ['INFRASTRUCTURE_REACHED'] } } });
    expect(f.infrastructure).toHaveBeenCalledOnce();
    expect(f.teardown).not.toHaveBeenCalled();
    expect(f.scoped).not.toHaveBeenCalled();
  });

  // Contract: unsupported desired state fails explicitly before any effect
  // (ARCHITECTURE.md, Provider Boundary). The real engine planner runs; only the
  // network is forbidden, so a missing admission check would surface as a
  // connection blocker instead of naming the field.
  it.each([
    ['backups', { backups: { mode: 'daily' } }],
    ['email', { email: { enabled: true } }],
    ['webhooks', { webhooks: { twilio: { vendor: 'twilio', service: 'web', path: '/webhooks/twilio' } } }],
    ['deploy.promoteFrom', { deploy: { strategy: 'branch', trigger: 'ci', autoDeploy: false, promoteFrom: 'source' } }],
    ['database.seedCommand', { database: { engine: 'postgres', provider: 'rds', seedCommand: 'npm run seed' } }],
  ] as const)('blocks AWS infrastructure planning that declares unsupported %s', async (field, extra) => {
    const f = fixture('aws');
    f.infrastructure.mockRestore();
    // The unsupported field is set on the parsed spec: admission, not schema shape, is under test.
    const spec = projectSpecSchema.parse({ version: 1, project: f.project.name, environments: {
      testing: { hosting: { provider: 'aws', engine: 'opentofu' }, services: { web: {} } },
      source: { hosting: { provider: 'aws', engine: 'opentofu' }, services: { web: {} }, deploy: { strategy: 'branch', trigger: 'ci' } },
    } });
    Object.assign(spec.environments.testing!, extra);
    new ProjectSpecRepository().insert(f.project.id, 2, spec);
    const result = await f.commands.execute('hv_plan', { project: f.project.name, env: 'testing', scope: 'infrastructure' });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toContain(`${field} is not yet`);
    expect(fetch).not.toHaveBeenCalled();
  });

  // Contract: the engine is not a setting (ARCHITECTURE.md, Provider Scope). An AWS
  // or Azure environment with no engine flag is accepted and plans through OpenTofu.
  it.each(['aws', 'azure'] as const)('accepts %s hosting with no engine flag and routes default planning to the engine', async (provider) => {
    const f = fixture('aws');
    const spec = { version: 1, project: f.project.name, environments: { cloud: { hosting: { provider }, services: { web: {} } } } };
    const saved = await f.commands.execute('hv_spec', { project: f.project.name, spec }) as { ok: boolean; error?: { message?: string } };
    expect(saved.error?.message ?? '').not.toContain('Unknown hosting provider');
    expect(saved.ok).toBe(true);
    for (const scope of [undefined, 'full', 'infrastructure'] as const) {
      f.infrastructure.mockClear();
      const result = await f.commands.execute('hv_plan', { project: f.project.name, env: 'cloud', ...(scope ? { scope } : {}) });
      expect(result).toMatchObject({ ok: false, error: { details: { blocked: ['INFRASTRUCTURE_REACHED'] } } });
      expect(f.infrastructure).toHaveBeenCalledOnce();
    }
    expect(f.scoped).not.toHaveBeenCalled();
  });

  it('reports the recorded state store only for the selected environment without exposing its identity or changing the plan', async () => {
    const f = fixture('cloudrun');
    const env = f.ctx.repos.environments.create({ projectId: f.project.id, name: 'staging' });
    const bucket = 'hv-state-' + 'a'.repeat(24);
    const binding = { version: 1, repository: 'example/app', stage: 'active', project: f.project.id, environment: env.id,
      store: { provider: 'gcp', project: 'cloud-project', bucket, region: 'us-east1' },
      partitions: [{ environmentId: env.id, partition: 'environment' }] };
    const spec = projectSpecSchema.parse({ ...f.spec, environments: { staging: { ...f.spec.environments.staging,
      hosting: { provider: 'cloudrun', region: 'europe-west1', allowedRegions: ['europe-west1'] },
      database: { provider: 'cloudsql', automatedBackups: true } } } });
    new ProjectSpecRepository().insert(f.project.id, 2, spec);
    for (const owner of [env.id, f.project.id]) {
      f.ctx.repos.environments.update(env.id, { platformBindings: { projectState: { ...binding, environment: owner,
        partitions: [{ environmentId: owner, partition: 'environment' }] } } });
      const result = await f.commands.execute('hv_plan', { project: f.project.name, env: env.name, scope: 'backups' });
      expect(result).toMatchObject({ ok: true, data: { mode: 'observation' } });
      expect(result.warnings).toContainEqual(expect.stringContaining('backup location is unverified'));
      expect(result.warnings?.some(w => w.includes('state store is in us-east1, outside europe-west1'))).toBe(owner === env.id);
      expect(JSON.stringify(result.warnings)).not.toContain(bucket);
    }
  });

  it('rejects legacy backups.mode reviews without creating a mutation plan', async () => {
    const f = fixture('aws');
    const environment = f.spec.environments.staging!;
    const spec = { ...f.spec, environments: { staging: { ...environment, backups: { mode: 'daily' } } } };
    new ProjectSpecRepository().insert(f.project.id, 2, spec);
    const result = await f.commands.execute('hv_plan', { project: f.project.name, env: 'staging', scope: 'backups' });
    expect(result).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    expect(f.scoped).not.toHaveBeenCalled();
    expect(f.infrastructure).not.toHaveBeenCalled();
    expect(f.teardown).not.toHaveBeenCalled();
  });

  it('reaches Google Cloud teardown, and no other planner', async () => {
    const f = fixture('cloudrun');
    const gcpTeardown = vi.spyOn(engine, 'planGcpTeardown').mockResolvedValue({ blocked: ['GCP_TEARDOWN_REACHED'] });
    const result = await f.commands.execute('hv_plan', { project: f.project.name, env: 'staging', scope: 'teardown' });
    expect(JSON.stringify(result)).toContain('GCP_TEARDOWN_REACHED');
    expect(gcpTeardown).toHaveBeenCalledExactlyOnceWith(f.ctx, expect.objectContaining({ environmentName: 'staging' }));
    expect(f.infrastructure).not.toHaveBeenCalled();
    expect(f.teardown).not.toHaveBeenCalled();
    expect(f.scoped).not.toHaveBeenCalled();
  });

  it.each(['fixture-hosting'] as const)('rejects teardown of %s before any planner', async provider => {
    const f = fixture(provider);
    const result = await f.commands.execute('hv_plan', { project: f.project.name, env: 'staging', scope: 'teardown' });
    expect(result.ok).toBe(false);
    expect(f.infrastructure).not.toHaveBeenCalled();
    expect(f.teardown).not.toHaveBeenCalled();
    expect(f.scoped).not.toHaveBeenCalled();
  });

  it.each([
    ['cloudrun', undefined], ['cloudrun', 'full'], ['cloudrun', 'infrastructure'],
    ['aws', 'full'], ['aws', 'infrastructure'],
    ['fixture-hosting', undefined], ['fixture-hosting', 'backups'],
  ] as const)('rejects teardown-only inputs for %s scope=%s', async (provider, scope) => {
    const f = fixture(provider);
    const result = await f.commands.execute('hv_plan', { project: f.project.name, env: 'staging',
      ...(scope ? { scope } : {}), deleteFinalSnapshot: false });
    expect(result).toMatchObject({ ok: false, error: { message: 'deleteFinalSnapshot applies to scope="teardown" only.' },
      agentInstruction: { action: 'continue', message: expect.stringContaining('That is yours to fix') } });
    expect(f.infrastructure).not.toHaveBeenCalled();
    expect(f.teardown).not.toHaveBeenCalled();
    expect(f.scoped).not.toHaveBeenCalled();
  });

  it.each([
    { services: [] }, { envVars: {} }, { envFile: '' }, { includeEnvFile: false },
    { secretRefs: {} }, { intent: 'remove' },
  ])('rejects deploy/extra inputs on AWS teardown: %j', async input => {
    const f = fixture('aws');
    const result = await f.commands.execute('hv_plan', { project: f.project.name, env: 'staging', scope: 'teardown', ...input });
    expect(result.ok).toBe(false);
    expect(f.infrastructure).not.toHaveBeenCalled();
    expect(f.teardown).not.toHaveBeenCalled();
    expect(f.scoped).not.toHaveBeenCalled();
  });
});
