import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ConvergeExecutor } from '../../domain/plan/converge.executor.js';
import { applyProjectManagement, planProjectManagement, type ProjectStateSetup } from '../project-management-state.js';
import { projectOwnsSharedPartition } from '../project-state-partitions.js';
import * as engines from '../engine-shared.js';
import { engineStatePaths } from '../../adapters/engine/opentofu/workspace.js';
import { canonicalJsonSha256 } from '../../lib/canonical-json.js';

const fixture = mkdtempSync(path.join(tmpdir(), 'hv-interrupted-store-'));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(fixture, { force: true, recursive: true }); });

it('reviews the missing resource after a partial apply and stops when its native absence is unknown', async () => {
  vi.stubEnv('HYPERVIBE_DATA_DIR', fixture);
  const state = { provider: 'azure', projectId: '11111111-1111-4111-8111-111111111111', environmentId: '22222222-2222-4222-8222-222222222222', partition: 'environment' } as const;
  const environment = { id: state.environmentId, projectId: state.projectId, platformBindings: {} };
  const label = 'test-state';
  const stored = engineStatePaths({ ...state, environmentId: 'project-store-' + canonicalJsonSha256(['azure', label, 'store']).slice(0,20), partition: 'project-shared' });
  mkdirSync(stored.root, { recursive: true });
  writeFileSync(stored.statePath, 'existing setup state');
  const retained = 'azurerm_key_vault.state', missing = 'azurerm_key_vault_key.state';
  const available = vi.fn(async (_auth: unknown, addresses: string[]) => addresses.length === 1 && addresses[0] === missing ? 'absent' : 'unknown');
  const setup = { environment, label, partitions: [state], backend: { provider: 'azure' }, configuration: { files: {}, resources: { [retained]: {}, [missing]: {} } },
    auth: { env: {}, redact: [] }, administrator: async () => ({ env: {}, redact: [] }), available } as unknown as ProjectStateSetup;
  const ctx = { repos: { environments: { findByProjectAndName: () => environment, findByProjectId: () => [environment] } } };
  const params = { project: { id: state.projectId, gitRemoteUrl: 'https://github.com/example/retry' }, environmentName: 'staging',
    specRevision: 1, spec: { environments: { staging: { hosting: { managementState: 'project' } } } } };
  const document = { resource_changes: [ { address: retained, mode: 'managed', change: { actions: ['no-op'] } },
    { address: missing, mode: 'managed', change: { actions: ['create'] } } ] };
  const apply = vi.fn();
  vi.spyOn(engines, 'openTofuEngine').mockResolvedValue({ apply, plan: async (request: { verifyPlannedChanges: (raw: unknown) => boolean }) =>
    request.verifyPlannedChanges(document) ? { ok: true, blockers: [], actions: [{ id: 'project-state:setup', type: 'create', metadata: { engineSegment: { addresses: [missing], id: 'opentofu:fixture', engine: 'opentofu', planDigest: 'fixture' } } }] }
      : { ok: false, error: 'native setup graph rejected' } } as never);
  const recorded = vi.spyOn(engines, 'recordEnginePlan').mockImplementation(input => ({ actions: input.actions } as never));
  const plan = () => planProjectManagement(ctx as never, params as never, async () => setup);
  expect(await plan()).toMatchObject({ actions: [{ id: 'project-state:setup', metadata: { engineSegment: { addresses: [missing] } } }] });
  expect(available).toHaveBeenCalledWith(setup.auth, [missing]);
  available.mockResolvedValue('unknown');
  expect(await plan()).toHaveProperty('blocked');
  const reviewed = recorded.mock.calls[0]![0];
  const review = (reviewed.engine as { projectManagement: { setupPlanId: string } }).projectManagement;
  const segment = { ...reviewed.actions[0]!.metadata!.engineSegment as object, id: 'opentofu:' + review.setupPlanId };
  let outcome: unknown;
  vi.spyOn(ConvergeExecutor.prototype, 'execute').mockImplementation(async request => {
    outcome = await request.segmentHandler!(segment as never, reviewed.actions, { applyRunId: 'test' });
    return { ok: true } as never;
  });
  await applyProjectManagement(ctx as never, { ...params, planId: 'retry', confirmActions: ['project-state:setup'] } as never, 'staging',
    review, async () => setup);
  expect(outcome).toMatchObject({ outcomes: { [missing]: 'not_started' } });
  expect(apply).not.toHaveBeenCalled();
  document.resource_changes[0]!.change.actions = ['delete', 'create'];
  expect(await plan()).toHaveProperty('blocked');
  expect(recorded).toHaveBeenCalledOnce();
});

it.each([
  { provider: 'gcp', project: 'test-project', region: 'us-east1', bucket: 'hv-state-' + 'a'.repeat(24) },
  { provider: 'aws', account: '111122223333', region: 'us-east-1', bucket: 'hv-state-' + 'b'.repeat(24),
    key: 'arn:aws:kms:us-east-1:111122223333:key/66666666-6666-4666-8666-666666666666' },
  { provider: 'azure', tenant: '77777777-7777-4777-8777-777777777777', subscription: '88888888-8888-4888-8888-888888888888',
    resourceGroup: 'hv-retry', account: 'hvst' + 'a'.repeat(20), vault: 'hv-st-' + 'a'.repeat(18) },
] as const)('joins an active shared partition on $provider while transferring only the second environment, including on retry', async (store) => {
  vi.stubEnv('HYPERVIBE_DATA_DIR', fixture);
  const project = '11111111-1111-4111-8111-111111111111';
  const first = '22222222-2222-4222-8222-222222222222', second = '33333333-3333-4333-8333-333333333333';
  // A lineage emitted by the pinned engine. Its random bytes have no RFC UUID variant bits.
  const lineage = '0921f2eb-d1ed-3b1a-de22-b5971615026c', moved = '55555555-5555-4555-8555-555555555555';
  const core = { provider: store.provider, projectId: project, environmentId: second, partition: 'environment' } as const;
  const shared = { ...core, environmentId: store.provider === 'gcp' ? 'image-repository-us-east1' : 'shared-testing', partition: 'project-shared' } as const;
  const original = { id: first, projectId: project, platformBindings: { projectState: { version: 1, repository: 'example/retry', project, environment: first,
    store, stage: 'active', partitions: [ { environmentId: first, partition: 'environment' }, { environmentId: shared.environmentId, partition: shared.partition, lineage } ] } } };
  const environment = { id: second, projectId: project, platformBindings: {} as {projectState?: typeof original.platformBindings.projectState} };
  expect(projectOwnsSharedPartition(shared, [original] as never)).toBe(true);
  expect(projectOwnsSharedPartition({...shared, environmentId: 'independent'}, [original] as never)).toBe(false);
  expect(projectOwnsSharedPartition(core, [original] as never)).toBe(false);
  const pathsFor = (s: typeof core | typeof shared) => engineStatePaths(s);
  for (const state of [core, shared]) {
    const paths = pathsFor(state);
    mkdirSync(paths.root, {recursive: true});
    writeFileSync(paths.statePath, 'legacy-' + state.environmentId);
  }
  const setup = { environment, label: 'shared-store', backend: { provider: store.provider }, partitions: [core, shared],
    configuration: { files: {}, resources: {} }, auth: { env: {}, redact: [] }, accepts: () => true } as unknown as ProjectStateSetup;
  const ctx = { repos: { environments: { findByProjectAndName: () => environment, findByProjectId: () => [original, environment],
    updatePlatformBindings: (_id: string, bindings: typeof environment.platformBindings) => { environment.platformBindings = bindings; } } } };
  const params = { project: { id: project, gitRemoteUrl: 'https://github.com/example/retry' }, environmentName: 'staging',
    specRevision: 1, spec: { environments: { staging: { hosting: { managementState: 'project' } } } } };
  const checked = vi.fn(async ({state, auth}: {state: typeof shared; auth: {projectState: (state: typeof shared) => {lineage?: string}}}) =>
    ({ok: auth.projectState(state).lineage === lineage && state.environmentId === shared.environmentId, present: true, value: true}));
  const migrate = vi.fn().mockResolvedValueOnce({ok: false, error: 'interrupted'}).mockResolvedValue({ok:true, lineage: moved});
  vi.spyOn(engines, 'openTofuEngine').mockResolvedValue({ inspectState: checked, migrateProjectState: migrate } as never);
  const recorded = vi.spyOn(engines, 'recordEnginePlan').mockImplementation(input => ({ actions: input.actions } as never));
  const plan = async () => {
    const result = await planProjectManagement(ctx as never, params as never, async () => setup);
    expect(result).toHaveProperty('actions');
    return recorded.mock.lastCall![0];
  };
  let outcome: unknown;
  const run = async (review: Awaited<ReturnType<typeof plan>>) => {
    vi.spyOn(ConvergeExecutor.prototype, 'execute').mockImplementationOnce(async request => {
      outcome = await request.handler!(review.actions[0]!, {applyRunId: 'test'} as never);
      return {ok:true} as never;
    });
    await applyProjectManagement(ctx as never, { ...params, planId: 'review', confirmActions: [review.actions[0]!.id] } as never, 'staging',
      (review.engine as {projectManagement: unknown}).projectManagement, async () => setup);
    return outcome;
  };
  const reuse = await plan();
  expect(await run(reuse)).toMatchObject({success:true});
  expect(environment.platformBindings.projectState?.partitions.find(p => p.partition === 'project-shared')).toEqual({
    environmentId: shared.environmentId, partition: shared.partition, lineage });
  const transfer = await plan();
  writeFileSync(pathsFor(shared).statePath, 'obsolete-shared-file-changed-after-review');
  checked.mockResolvedValueOnce({ok:false, present:false, value:false});
  expect(await run(transfer)).toMatchObject({success:false});
  expect(migrate).not.toHaveBeenCalled();
  expect(await run(transfer)).toMatchObject({success:false});
  expect(await run(await plan())).toMatchObject({success:true});
  expect(migrate.mock.calls.map(([request]) => request.state)).toEqual([core, core]);
  expect(checked.mock.calls.every(([request]) => request.state.environmentId === shared.environmentId)).toBe(true);
  expect(environment.platformBindings.projectState).toMatchObject({stage:'active', partitions:[
    {environmentId: second, lineage: moved}, {environmentId: shared.environmentId, lineage}]});
});

it.each([
  { name: 'a new migration target that has only settings waiting to be copied', engine: { kind: 'opentofu', pendingImportedSecrets: ['SESSION_SECRET'] }, missing: false },
  { name: 'an environment whose recorded database shows infrastructure exists', engine: { kind: 'opentofu', database: { instanceName: 'app-db' } }, missing: true },
])('treats $name as missing its original state: $missing', async ({ engine, missing }) => {
  vi.stubEnv('HYPERVIBE_DATA_DIR', mkdtempSync(path.join(tmpdir(), 'hv-new-target-')));
  const state = { provider: 'azure', projectId: '11111111-1111-4111-8111-111111111111', environmentId: '33333333-3333-4333-8333-333333333333', partition: 'environment' } as const;
  const environment = { id: state.environmentId, projectId: state.projectId, platformBindings: { engine } };
  const address = 'azurerm_key_vault.state';
  const setup = { environment, label: 'new-target', partitions: [state], backend: { provider: 'azure' }, configuration: { files: {}, resources: { [address]: {} } },
    auth: { env: {}, redact: [] }, administrator: async () => ({ env: {}, redact: [] }), available: async () => 'absent' } as unknown as ProjectStateSetup;
  const ctx = { repos: { environments: { findByProjectAndName: () => environment, findByProjectId: () => [environment] } } };
  const params = { project: { id: state.projectId, gitRemoteUrl: 'https://github.com/example/new-target' }, environmentName: 'staging-gcp',
    specRevision: 1, spec: { environments: { 'staging-gcp': { hosting: { managementState: 'project' } } } } };
  vi.spyOn(engines, 'openTofuEngine').mockResolvedValue({ plan: async () => ({ ok: true, blockers: [],
    actions: [{ id: 'project-state:setup', type: 'create', metadata: { engineSegment: { addresses: [address], id: 'opentofu:fixture', engine: 'opentofu', planDigest: 'fixture' } } }] }) } as never);
  vi.spyOn(engines, 'recordEnginePlan').mockImplementation(input => ({ actions: input.actions } as never));
  const result = await planProjectManagement(ctx as never, params as never, async () => setup) as { blocked?: string[]; actions?: unknown[] };
  if (missing) expect(result.blocked?.[0]).toContain('original engine state for this existing environment is missing');
  else expect(result).toHaveProperty('actions');
});
