import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { OpenTofuEngine } from '../../adapters/engine/opentofu/engine.js';
import { engineStatePaths } from '../../adapters/engine/opentofu/workspace.js';
import * as install from '../../adapters/engine/opentofu/install.js';
import { CloudRunAdapter } from '../../adapters/providers/gcp/cloudrun.adapter.js';
import { SecretStore } from '../../adapters/secrets/secret-store.js';
import { resourceName } from '../../domain/services/resource-names.js';
import type { PlanAction } from '../../domain/plan/plan.types.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { createCommandContext } from '../context.js';
import { applyInfrastructureEngine, resolveEngineContext } from '../infrastructure-engine.js';
import { gcpRuntimeEmail } from '../gcp-environment-runtime.js';
import { launchEnvironment } from '../launch.js';

let directory: string;
const production = 'project-production';
const staging = 'project-staging';
const region = 'us-central1';
const prior = { engine: { importedSecrets: ['API_TOKEN'] } };

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'hv-apply-target-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  SecretStore.resetInstance();
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(join(directory, 'test.db')).migrate();
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected provider call'); }));
  vi.spyOn(install, 'ensureEngineBinary').mockResolvedValue({ ok: true, binary: '/unused' });
  vi.spyOn(install, 'enginePluginCacheDir').mockReturnValue(directory);
  vi.spyOn(CloudRunAdapter.prototype, 'engineAccessToken').mockResolvedValue('synthetic-token');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  SecretStore.resetInstance();
  SqliteAdapter.resetInstance();
  rmSync(directory, { recursive: true, force: true });
});

function fixture(type: 'noop' | 'create' = 'create', options?: { bindings: Record<string, unknown>; actions: PlanAction[]; teardown?: boolean; teardownResourceIds?: string[]; observedGenerations?: Record<string, string | null> }) {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'target-test', gitRemoteUrl: 'https://github.com/example/app' });
  const environment = ctx.repos.environments.create({ projectId: project.id, name: 'production', platformBindings: options?.bindings ?? prior });
  for (const [scope, projectId] of [['example/app#gcp:' + production, production], ['example/app#gcp:' + staging, staging], ['example/app', staging]] as const) {
    const row = ctx.repos.connections.create({ provider: 'cloudrun', scope,
      credentialsEncrypted: ctx.secretStore.encryptObject({ projectId,
        runtimeServiceAccountEmail: 'runtime@' + projectId + '.iam.gserviceaccount.com',
        credentials: JSON.stringify({ type: 'service_account', project_id: projectId,
          client_email: 'deployer@' + projectId + '.iam.gserviceaccount.com', private_key: 'synthetic-key' }) }) });
    ctx.repos.connections.updateStatus(row.id, 'verified');
  }
  const specFor = (gcpProjectId?: string) => projectSpecSchema.parse({ version: 1, project: project.name, environments: {
    production: { hosting: { provider: 'cloudrun', gcpProjectId, region }, services: { web: {}, ...(options ? { worker: { workloadKind: 'worker', startCommand: 'node worker.js' }, cron: { workloadKind: 'cron', startCommand: 'node job.js', cronSchedule: '0 5 * * *' } } : {}) } },
  } });
  const run = ctx.repos.runs.create({ projectId: project.id, environmentId: environment.id, type: 'plan', plan: {
    kind: 'hv_plan', scope: 'infrastructure-engine', environmentName: environment.name, specRevision: 1, observedFingerprint: null,
    engine: { planId: 'tofu-plan', state: { provider: 'gcp', projectId: project.id, environmentId: environment.id, partition: 'environment' },
      gcpProjectId: production, region, ...(options?.teardown ? { teardown: true, teardownResourceIds: options.teardownResourceIds, observedGenerations: {} } : options ? { observedGenerations: options.observedGenerations ?? { web: '1', worker: '1', cron: '1' } } : {}) },
    actions: options?.actions ?? [{ id: 'service:web', type, requiresConfirm: true, resource: { kind: 'service', name: 'web', provider: 'gcp' },
      verified: true, reason: 'Reviewed service', metadata: { engineSegment: { id: 'opentofu:tofu-plan', engine: 'opentofu',
        planDigest: 'p', configurationDigest: 'c', engineVersion: '1.13.9', providerVersions: {}, addresses: ['google_cloud_run_v2_service.web'] } } }],
  } });
  return {
    run, runs: ctx.repos.runs, project, environment,
    owner: environment.id.toLowerCase(),
    state: engineStatePaths({ provider: 'gcp', projectId: project.id, environmentId: environment.id, partition: 'environment' }),
    context: (selected?: string) => resolveEngineContext(ctx, project, specFor(selected), environment.name),
    launch: () => launchEnvironment(ctx, { project, spec: specFor(production), environmentName: environment.name, specRevision: 1 }),
    apply: (confirmActions: string[]) => applyInfrastructureEngine(ctx, { project, spec: specFor(production), specRevision: 1, planId: run.id, confirmActions }),
    read: () => ctx.repos.environments.findById(environment.id)!.platformBindings,
    retry: () => resolveEngineContext(ctx, project, specFor(staging), environment.name),
    bindElsewhere: () => ctx.repos.environments.updatePlatformBindings(environment.id, { provider: 'cloudrun', projectId: staging, region, environmentId: region }),
    isolateRuntime: () => ctx.repos.environments.updatePlatformBindings(environment.id, { gcpRuntime: {
      projectId: production, email: gcpRuntimeEmail(production, environment), onDemand: false, queues: false,
    } }),
  };
}

it('rejects a saved plan that predates the environment’s separate runtime', async () => {
  const f = fixture();
  f.isolateRuntime();
  const apply = vi.spyOn(OpenTofuEngine.prototype, 'apply');
  expect(await f.apply(['service:web'])).toMatchObject({
    kind: 'blocked', reason: expect.stringContaining('runtime account changed'),
  });
  expect(apply).not.toHaveBeenCalled();
});

it('retains the reviewed project across interruption of the first provider write and blocks a retargeted retry', async () => {
  const f = fixture();
  let atDispatch: Record<string, unknown> | undefined;
  const provider = vi.spyOn(OpenTofuEngine.prototype, 'apply').mockImplementation(async () => {
    atDispatch = f.read();
    throw new Error('Interrupted before a resource receipt');
  });
  expect(await f.apply(['service:web'])).toMatchObject({ kind: 'executed', result: { success: false } });
  expect(provider).toHaveBeenCalledOnce();
  expect(atDispatch).toEqual({ ...prior, provider: 'cloudrun', projectId: production, region, environmentId: region });
  expect(f.read()).toEqual(atDispatch);
  expect(await f.retry()).toEqual({ blocked: expect.stringContaining(production) });
});

const subscriptionId = `projects/${production}/subscriptions/recorded-subscription`;
const queueAddress = 'google_pubsub_subscription.queue_events';
const queueDestroy: PlanAction = { id: 'queue:events', type: 'destroy', requiresConfirm: true, verified: true,
  resource: { kind: 'queue', name: 'events', provider: 'gcp' }, reason: 'Remove the queue',
  metadata: { engineSegment: { id: 'opentofu:tofu-plan', engine: 'opentofu', planDigest: 'p', configurationDigest: 'c',
    engineVersion: '1.13.9', providerVersions: {}, addresses: [queueAddress] } } };

it('remembers the reviewed provider IDs across an interrupted deletion', async () => {
  const previous = `projects/${production}/locations/${region}/jobs/old-schedule`;
  const f = fixture('create', { teardown: true, teardownResourceIds: [subscriptionId],
    bindings: { engine: { teardownResourceIds: [previous] } }, actions: [queueDestroy] });
  const provider = vi.spyOn(OpenTofuEngine.prototype, 'apply').mockRejectedValue(new Error('Interrupted after dispatch'));
  const result = await f.apply(['queue:events']);
  expect(provider, JSON.stringify(result)).toHaveBeenCalledOnce();
  expect(result).toMatchObject({ kind: 'executed', result: { success: false } });
  expect(f.read().engine).toMatchObject({ teardownResourceIds: [previous, subscriptionId] });
});

it('recovers the subscriptions from an older attempted teardown before a cleanup-only retry', async () => {
  const cleanup: PlanAction = { id: 'cleanup:leftovers', type: 'destroy', verified: true, requiresConfirm: true,
    resource: { kind: 'secret', name: 'environment leftovers', provider: 'gcp' }, reason: 'Finish teardown',
    metadata: { operation: 'gcpTeardownCleanup', gcpProjectId: production, workloads: [], buckets: [] } };
  const f = fixture('create', { bindings: {}, teardown: true, teardownResourceIds: [], actions: [cleanup] });
  const { engine } = f.run.plan as { engine: Record<string, unknown> };
  const { teardownResourceIds: _ids, ...legacyEngine } = engine;
  const scope = { projectId: f.project.id, environmentId: f.environment.id };
  const old = f.runs.create({ ...scope, type: 'plan', plan: { ...f.run.plan, engine: legacyEngine, actions: [queueDestroy, cleanup] } });
  const reserved = f.runs.reserveApply({ ...scope, planRunId: old.id, environmentName: f.environment.name, specRevision: 1 });
  if (!reserved.reserved) throw new Error(reserved.reason);
  const unconfirmed = reserved.run;
  const missingConfirmation = 'Requires explicit confirmation: pass confirmActions: ["queue:events"]';
  f.runs.addReceipt(unconfirmed.id, { step: 'queue:events', status: 'blocked', result: { message: missingConfirmation }, timestamp: new Date().toISOString() });
  f.runs.updateStatus(unconfirmed.id, 'blocked', missingConfirmation);
  expect(f.runs.unfinishedGoogleTeardowns(f.project.id, f.environment.id, production, region)).toEqual([]);
  const retry = f.runs.reserveApply({ ...scope, planRunId: old.id, environmentName: f.environment.name, specRevision: 1 });
  if (!retry.reserved) throw new Error(retry.reason);
  const interrupted = retry.run;
  f.runs.updateStatus(interrupted.id, 'failed');
  const inspect = vi.spyOn(OpenTofuEngine.prototype, 'inspectReviewedPlan');
  inspect.mockResolvedValueOnce({ ok: false, stage: 'plan inspection', error: 'Unavailable' });
  expect(await f.apply(['cleanup:leftovers'])).toMatchObject({ kind: 'blocked', reason: expect.stringContaining('tofu-plan') });
  expect(fetch).not.toHaveBeenCalled();
  inspect.mockImplementationOnce(async request => ({ ok: true, value: request.project({ resource_changes: [
    { type: 'google_pubsub_subscription', mode: 'managed', change: { actions: ['delete'], before: { id: subscriptionId } } },
  ] }) }));
  const reads = vi.fn(async (url: string) => url.includes('/secrets?') ? Response.json({ secrets: [] }) :
    new Response(null, { status: url.endsWith(subscriptionId) ? 200 : 404 }));
  vi.stubGlobal('fetch', reads);
  const result = await f.apply(['cleanup:leftovers']);
  expect(result).toMatchObject({ kind: 'executed', result: { success: false } });
  expect(reads.mock.calls.map(([url]) => url)).toContain('https://pubsub.googleapis.com/v1/' + subscriptionId);
  expect(f.read()).not.toHaveProperty('gcp.tornDownAt');
  // Once cleanup finishes, later environments with the same name do not inherit the old plan.
  f.runs.addReceipt(interrupted.id, { step: cleanup.id, status: 'success', timestamp: new Date().toISOString() });
  expect(f.runs.unfinishedGoogleTeardowns(f.project.id, f.environment.id, production, region)).toEqual([]);
});

it('requires the original project binding for an explicit selector when earlier environment state survives', async () => {
  const f = fixture();
  mkdirSync(f.state.plans, { recursive: true });
  writeFileSync(join(f.state.plans, 'old.tfplan'), 'old saved plan');
  expect(await f.context(production)).toMatchObject({ gcpProjectId: production });

  writeFileSync(f.state.statePath, 'historical private state');
  expect(await f.context()).toMatchObject({ gcpProjectId: staging });
  expect(await f.context(production)).toEqual({ blocked: expect.stringMatching(/recover.*binding/i) });
  expect(await f.apply(['service:web'])).toMatchObject({ kind: 'blocked' });
  expect(await f.launch()).toMatchObject({ status: 'blocked', message: expect.stringMatching(/recover.*binding/i) });
  expect(f.read()).toEqual(prior);

  f.bindElsewhere();
  expect(await f.context(staging)).toMatchObject({ gcpProjectId: staging });
  expect(await f.context(production)).toEqual({ blocked: expect.stringContaining(staging) });
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['unconfirmed', 'noop'] as const)('leaves an unbound environment untouched for a %s plan', async mode => {
  const f = fixture(mode === 'noop' ? 'noop' : 'create');
  const provider = vi.spyOn(OpenTofuEngine.prototype, 'apply');
  expect(await f.apply([])).toMatchObject({ kind: 'executed', result: { success: mode === 'noop' } });
  expect(f.read()).toEqual(prior);
  expect(provider).not.toHaveBeenCalled();
});

it('keeps a binding that changed after context resolution and stops before provider dispatch', async () => {
  const f = fixture();
  vi.mocked(CloudRunAdapter.prototype.engineAccessToken).mockImplementationOnce(async () => {
    f.bindElsewhere();
    return 'synthetic-token';
  });
  const provider = vi.spyOn(OpenTofuEngine.prototype, 'apply').mockRejectedValue(new Error('Unexpected engine dispatch'));
  expect(await f.apply(['service:web'])).toMatchObject({ kind: 'executed', result: { success: false } });
  expect(provider).not.toHaveBeenCalled();
  expect(f.read()).toMatchObject({ ...prior, projectId: staging });
});

it('stops if an older run leaves state during apply preflight', async () => {
  const f = fixture();
  vi.mocked(CloudRunAdapter.prototype.engineAccessToken).mockImplementationOnce(async () => {
    mkdirSync(f.state.root, { recursive: true });
    writeFileSync(f.state.statePath, 'historical private state');
    return 'synthetic-token';
  });
  const provider = vi.spyOn(OpenTofuEngine.prototype, 'apply').mockRejectedValue(new Error('Unexpected engine dispatch'));
  expect(await f.apply(['service:web'])).toMatchObject({ kind: 'executed', result: { success: false } });
  expect(provider).not.toHaveBeenCalled();
  expect(f.read()).toEqual(prior);
});

it.each(['ordinary update', 'enable billing labels', 'companion removal', 'failed state read', 'approved replacement', 'approved creation', 'approved removal', 'legacy update', 'missing legacy evidence', 'unverified replacement'] as const)(
  'preserves the original identities across a GCP apply (%s)', async mode => {
    const releaseResource = resourceName('release-command', { maxLength: 49, scope: [production, 'production'] });
    const workloads = [
      { name: 'web', kind: 'services', field: 'serviceId', address: 'google_cloud_run_v2_service.web', resource: 'original-web' },
      { name: 'worker', kind: 'workerPools', field: 'workerPoolName', address: 'google_cloud_run_v2_worker_pool.worker', resource: 'original-worker' },
      { name: 'cron', kind: 'jobs', field: 'jobName', address: 'google_cloud_run_v2_job.cron', resource: 'original-cron' },
      { name: 'release', kind: 'jobs', field: 'jobName', address: 'google_cloud_run_v2_job.release_command', resource: releaseResource },
    ];
    const original = { resourceUid: 'previous-uid', environmentLabel: 'original-owner' };
    const legacy = mode === 'legacy update' || mode === 'missing legacy evidence' || mode === 'unverified replacement';
    const previous = legacy ? {} : mode === 'enable billing labels' ? { resourceUid: original.resourceUid } : original;
    const services = Object.fromEntries(workloads.slice(0, 3).map(w => [w.name, { [w.field]: w.resource, ...previous }]));
    const actions: PlanAction[] = workloads.map(w => ({
      id: w.name === 'release' ? 'release-job:migrations' : 'service:' + w.name, type: mode === 'enable billing labels' ? 'update' : mode === 'approved creation' ? 'create' : mode === 'companion removal' || mode === 'approved removal' ? 'destroy' : 'replace', requiresConfirm: true,
      resource: { kind: 'service', provider: 'gcp', name: w.name }, reason: 'Reviewed workload and companion', verified: true,
      metadata: { engineSegment: { id: 'opentofu:tofu-plan', engine: 'opentofu', planDigest: 'p', configurationDigest: 'c', engineVersion: '1.13.9',
        providerVersions: {}, addresses: [w.address, 'google_project_iam_member.' + w.name] } },
    }));
    vi.stubGlobal('fetch', async () => Response.json({ generation: '1' }));
    const f = fixture('create', { actions, bindings: { provider: 'cloudrun', projectId: production, environmentId: region, region, services,
      engine: { kind: 'opentofu', releaseJob: releaseResource, ...(legacy ? {} : { releaseJobIdentity: previous }) } } });
    let applied = false;
    vi.spyOn(OpenTofuEngine.prototype, 'inspectState').mockImplementation(async request => {
      if ((!applied && mode === 'missing legacy evidence') || applied && ['failed state read', 'unverified replacement'].includes(mode)) return { ok: true, present: false };
      const uid = applied && mode !== 'enable billing labels' ? 'next-uid' : original.resourceUid;
      const label = mode === 'enable billing labels' ? (applied ? f.owner : undefined) : applied ? 'next-owner' : original.environmentLabel;
      return { ok: true, present: true, value: request.project({ values: { root_module: { resources: workloads.map(w => ({
        mode: 'managed', type: w.address.split('.')[0], address: w.address, values: { id: `projects/${production}/locations/${region}/${w.kind}/${w.resource}`, uid, labels: label ? { 'hv-environment': label } : {} },
      })) } } }) };
    });
    vi.spyOn(OpenTofuEngine.prototype, 'apply').mockImplementation(async request => {
      const replacement = mode === 'approved replacement' || mode === 'unverified replacement';
      const resource_changes = workloads.flatMap(w => [
        { address: w.address, type: w.address.split('.')[0], mode: 'managed', change: { actions: replacement ? ['delete', 'create'] : mode === 'approved creation' ? ['create'] : mode === 'approved removal' ? ['delete'] : ['update'] } },
        { address: 'google_project_iam_member.' + w.name, type: 'google_project_iam_member', mode: 'managed', change: { actions: mode === 'companion removal' ? ['delete'] : ['delete', 'create'] } },
      ]);
      if (request.verifySavedPlan) expect(request.verifySavedPlan({ resource_changes })).toBe(true);
      applied = true;
      return { outcomes: Object.fromEntries(request.approvedAddresses.map(address => [address, 'succeeded' as const])), diagnostics: [] };
    });
    const result = await f.apply(actions.map(a => a.id));
    expect(applied, JSON.stringify(result)).toBe(true);
    const recorded = f.read() as { services: Record<string, Record<string, unknown>>; engine: { releaseJobIdentity?: unknown } };
    if (mode === 'approved removal') {
      expect(recorded.services).toEqual({});
      expect(recorded.engine.releaseJobIdentity).toBeUndefined();
      return;
    }
    const expected = mode === 'approved replacement' || mode === 'approved creation' ? { resourceUid: 'next-uid', environmentLabel: 'next-owner' }
      : mode === 'enable billing labels' ? { resourceUid: original.resourceUid, environmentLabel: f.owner }
      : mode === 'missing legacy evidence' ? { releaseIdentityUnknown: true } : original;
    for (const w of workloads) expect(w.name === 'release' ? recorded.engine.releaseJobIdentity : recorded.services[w.name]).toMatchObject(expected);
  });

it('records verified Cloud Run workload UIDs when the workload succeeds but a sibling IAM binding fails', async () => {
  const releaseResource = resourceName('release-command', { maxLength: 49, scope: [production, 'production'] });
  const workloads = [
    { name: 'web', kind: 'services', field: 'serviceId', address: 'google_cloud_run_v2_service.web', resource: resourceName('web', { maxLength: 49, scope: [production, 'production'] }) },
    { name: 'worker', kind: 'workerPools', field: 'workerPoolName', address: 'google_cloud_run_v2_worker_pool.worker', resource: resourceName('worker', { maxLength: 49, scope: [production, 'production'] }) },
    { name: 'cron', kind: 'jobs', field: 'jobName', address: 'google_cloud_run_v2_job.cron', resource: resourceName('cron', { maxLength: 49, scope: [production, 'production'] }) },
    { name: 'release', kind: 'jobs', field: 'jobName', address: 'google_cloud_run_v2_job.release_command', resource: releaseResource },
  ];
  const actions: PlanAction[] = workloads.map(w => ({
    id: w.name === 'release' ? 'release-job:migrations' : 'service:' + w.name,
    type: 'create',
    requiresConfirm: true,
    resource: { kind: 'service', provider: 'gcp', name: w.name },
    reason: 'Create workload and sibling IAM binding',
    verified: true,
    metadata: {
      engineSegment: {
        id: 'opentofu:tofu-plan',
        engine: 'opentofu',
        planDigest: 'p',
        configurationDigest: 'c',
        engineVersion: '1.13.9',
        providerVersions: {},
        addresses: [w.address, 'google_cloud_run_v2_service_iam_member.' + w.name + '_public'],
      },
    },
  }));
  let applied = false;
  vi.stubGlobal('fetch', async () => applied
    ? Response.json({ generation: '1', uid: 'created-uid', uri: 'https://web.example.run.app' })
    : new Response('', { status: 404 }));
  const f = fixture('create', {
    actions,
    observedGenerations: {},
    bindings: { provider: 'cloudrun', projectId: production, environmentId: region, region, services: {}, engine: { kind: 'opentofu' } },
  });
  vi.spyOn(OpenTofuEngine.prototype, 'inspectState').mockImplementation(async request => ({
    ok: true,
    present: true,
    value: request.project({
      values: {
        root_module: {
          resources: workloads.map(w => ({
            mode: 'managed',
            type: w.address.split('.')[0],
            address: w.address,
            values: {
              id: `projects/${production}/locations/${region}/${w.kind}/${w.resource}`,
              uid: 'created-uid',
              labels: { 'hv-environment': f.owner },
            },
          })),
        },
      },
    }),
  }));
  vi.spyOn(OpenTofuEngine.prototype, 'apply').mockImplementation(async request => {
    const resource_changes = workloads.flatMap(w => [
      { address: w.address, type: w.address.split('.')[0], mode: 'managed', change: { actions: ['create'] } },
      { address: 'google_cloud_run_v2_service_iam_member.' + w.name + '_public', type: 'google_cloud_run_v2_service_iam_member', mode: 'managed', change: { actions: ['create'] } },
    ]);
    if (request.verifySavedPlan) expect(request.verifySavedPlan({ resource_changes })).toBe(true);
    applied = true;
    return {
      outcomes: Object.fromEntries(workloads.flatMap(w => [
        [w.address, 'succeeded' as const],
        ['google_cloud_run_v2_service_iam_member.' + w.name + '_public', 'failed' as const],
      ])),
      diagnostics: ['iam.allowedPolicyMemberDomains org policy rejected allUsers'],
    };
  });

  const result = await f.apply(actions.map(a => a.id));
  expect(applied, JSON.stringify(result)).toBe(true);
  const recorded = f.read() as { services: Record<string, Record<string, unknown>>; engine: { releaseJob?: string; releaseJobIdentity?: Record<string, unknown> } };
  expect(recorded.services.web).toMatchObject({ serviceId: workloads[0]!.resource, url: 'https://web.example.run.app', resourceUid: 'created-uid', environmentLabel: f.owner });
  expect(recorded.services.worker).toMatchObject({ workerPoolName: workloads[1]!.resource, resourceUid: 'created-uid', environmentLabel: f.owner });
  expect(recorded.services.cron).toMatchObject({ jobName: workloads[2]!.resource, resourceUid: 'created-uid', environmentLabel: f.owner });
  expect(recorded.engine.releaseJob).toBe(releaseResource);
  expect(recorded.engine.releaseJobIdentity).toMatchObject({ resourceUid: 'created-uid', environmentLabel: f.owner });
});

it('preserves prior queue-worker serviceId while worker-pool migration companion cleanup is incomplete', async () => {
  const poolResource = 'legacy-queue-worker-svc';
  const actions: PlanAction[] = [{
    id: 'service:worker',
    type: 'create',
    requiresConfirm: true,
    resource: { kind: 'service', provider: 'gcp', name: 'worker' },
    reason: 'Migrate queue worker to worker pool',
    verified: true,
    metadata: {
      engineSegment: {
        id: 'opentofu:tofu-plan',
        engine: 'opentofu',
        planDigest: 'p',
        configurationDigest: 'c',
        engineVersion: '1.13.9',
        providerVersions: {},
        addresses: ['google_cloud_run_v2_worker_pool.worker', 'google_cloud_tasks_queue.worker_wake'],
      },
    },
  }];
  vi.stubGlobal('fetch', async () => Response.json({ generation: '1' }));
  const f = fixture('create', {
    actions,
    observedGenerations: { worker: '1' },
    bindings: {
      provider: 'cloudrun',
      projectId: production,
      environmentId: region,
      region,
      services: { worker: { serviceId: 'legacy-queue-worker-svc', resourceUid: 'old-uid', environmentLabel: 'old-owner' } },
      engine: { kind: 'opentofu' },
    },
  });
  vi.spyOn(OpenTofuEngine.prototype, 'inspectState').mockImplementation(async request => ({
    ok: true,
    present: true,
    value: request.project({
      values: {
        root_module: {
          resources: [{
            mode: 'managed',
            type: 'google_cloud_run_v2_worker_pool',
            address: 'google_cloud_run_v2_worker_pool.worker',
            values: {
              id: `projects/${production}/locations/${region}/workerPools/${poolResource}`,
              uid: 'new-pool-uid',
              labels: { 'hv-environment': f.owner },
            },
          }],
        },
      },
    }),
  }));
  vi.spyOn(OpenTofuEngine.prototype, 'apply').mockImplementation(async request => {
    const resource_changes = [
      { address: 'google_cloud_run_v2_worker_pool.worker', type: 'google_cloud_run_v2_worker_pool', mode: 'managed', change: { actions: ['create'] } },
      { address: 'google_cloud_tasks_queue.worker_wake', type: 'google_cloud_tasks_queue', mode: 'managed', change: { actions: ['delete'] } },
    ];
    if (request.verifySavedPlan) expect(request.verifySavedPlan({ resource_changes })).toBe(true);
    return {
      outcomes: {
        'google_cloud_run_v2_worker_pool.worker': 'succeeded' as const,
        'google_cloud_tasks_queue.worker_wake': 'failed' as const,
      },
      diagnostics: ['Failed deleting wake queue'],
    };
  });

  await f.apply(['service:worker']);
  const recorded = f.read() as { services: Record<string, Record<string, unknown>> };
  expect(recorded.services.worker).toMatchObject({
    workerPoolName: poolResource,
    serviceId: 'legacy-queue-worker-svc',
    resourceUid: 'new-pool-uid',
    environmentLabel: f.owner,
  });
});
