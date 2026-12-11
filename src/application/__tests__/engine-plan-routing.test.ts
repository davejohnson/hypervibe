import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { PlanService } from '../../domain/plan/plan.service.js';
import { registerCoreTools } from '../../tools/core.tools.js';
import { createCommandContext } from '../context.js';
import { CommandRegistry } from '../commands.js';
import { recordEnginePlan } from '../engine-shared.js';
import * as engine from '../infrastructure-engine.js';
import * as awsEngine from '../infrastructure-engine-aws.js';

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-engine-plan-routing-'));
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'test.db')).migrate();
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Network forbidden in command routing tests'); }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  SqliteAdapter.resetInstance();
  rmSync(directory, { recursive: true, force: true });
});

function fixture(provider: 'aws' | 'cloudrun' | 'railway') {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'engine-plan-routing', defaultPlatform: provider });
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: {
    staging: { hosting: { provider }, services: { web: {} } },
  } });
  new ProjectSpecRepository().insert(project.id, 1, spec);
  const commands = new CommandRegistry();
  registerCoreTools(commands, ctx);
  const infrastructure = vi.spyOn(engine, 'planInfrastructureEngine').mockResolvedValue({ blocked: ['INFRASTRUCTURE_REACHED'] });
  const teardown = vi.spyOn(awsEngine, 'planAwsTeardown').mockResolvedValue({ blocked: ['AWS_TEARDOWN_REACHED'] });
  const scoped = vi.spyOn(PlanService.prototype, 'plan').mockResolvedValue({ error: 'SCOPED_PLANNER_REACHED' } as never);
  return { ctx, project, spec, commands, infrastructure, teardown, scoped };
}

// Contracts: GCP selects its engine automatically (ARCHITECTURE.md); AWS teardown
// includes optional final-snapshot deletion, including after spec removal
// (docs/opentofu-engine-aws.md). Terminal planners are replaced to forbid writes;
// the public command validation, persisted spec selection and dispatch stay real.
describe('engine hv_plan command boundaries', () => {
  it.each([
    ['gcp', { gcpProjectId: 'reviewed-project' }],
    ['aws', { aws: { accountId: '123456789012' } }],
    ['azure', { azure: { subscriptionId: '12345678-1234-4234-8234-123456789012' } }],
    ['hypervibe', {}],
    ['hypervibe', { gcpProjectId: 'reviewed-project', aws: { accountId: '123456789012' } }],
  ] as const)('attributes a blocked apply to %s using the saved review', async (provider, target) => {
    const f = fixture('aws');
    const env = f.ctx.repos.environments.create({ projectId: f.project.id, name: 'staging' });
    const plan = recordEnginePlan({ projectId: f.project.id, environmentId: env.id, environmentName: env.name,
      specRevision: 1, actions: [], warnings: [], engine: { planId: 'reviewed-plan', ...target } });
    vi.spyOn(engine, 'applyInfrastructureEngine').mockResolvedValue({ kind: 'blocked', reason: 'Target changed.' });
    const result = await f.commands.execute('hv_apply', { project: f.project.name, planId: plan.planRunId });
    expect(result).toMatchObject({ ok: false, error: { details: { blocked: [
      { category: 'prerequisite', provider, reason: 'Target changed.' },
    ] } } });
  });

  it('keeps another project’s cloud out of a blocked apply result', async () => {
    const f = fixture('aws');
    const other = f.ctx.repos.projects.create({ name: 'other-project', defaultPlatform: 'azure' });
    const env = f.ctx.repos.environments.create({ projectId: other.id, name: 'staging' });
    const plan = recordEnginePlan({ projectId: other.id, environmentId: env.id, environmentName: env.name,
      specRevision: 1, actions: [], warnings: [], engine: { planId: 'other-plan', azure: { subscriptionId: 'other' } } });
    vi.spyOn(engine, 'applyInfrastructureEngine').mockResolvedValue({ kind: 'blocked', reason: 'This plan belongs to another project.' });
    const result = await f.commands.execute('hv_apply', { project: f.project.name, planId: plan.planRunId });
    expect(result).toMatchObject({ ok: false, error: { details: { blocked: [{ category: 'prerequisite', provider: 'hypervibe' }] } } });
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

  it.each(['railway'] as const)('rejects teardown of %s before any planner', async provider => {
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
    ['railway', undefined], ['railway', 'backups'],
  ] as const)('rejects teardown-only inputs for %s scope=%s', async (provider, scope) => {
    const f = fixture(provider);
    const result = await f.commands.execute('hv_plan', { project: f.project.name, env: 'staging',
      ...(scope ? { scope } : {}), deleteFinalSnapshot: false });
    expect(result).toMatchObject({ ok: false, error: { message: 'deleteFinalSnapshot applies to scope="teardown" only.' } });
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
