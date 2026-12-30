// Exercise the shipping SQLite run repository in a disposable Go test home.
// Never invoke a handler, provider or apply command.
import './offline.mjs';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { initializeDatabase, SqliteAdapter } from '../../.build/runtime-source/adapters/db/sqlite.adapter.js';
import { ProjectRepository } from '../../.build/runtime-source/adapters/db/repositories/project.repository.js';
import { EnvironmentRepository } from '../../.build/runtime-source/adapters/db/repositories/environment.repository.js';
import { ProjectSpecRepository } from '../../.build/runtime-source/adapters/db/repositories/spec.repository.js';
import { RunRepository } from '../../.build/runtime-source/adapters/db/repositories/run.repository.js';
import { parseServiceVolumeBindings, planServiceVolumes } from '../../.build/runtime-source/domain/services/service-volume.service.js';
import { bindingSourceAdvances, mergeRepoPlatformBindings, publicPlatformBindings, readRepoBindingsFile, writeRepoBindingsForEnvironment } from '../../.build/runtime-source/domain/spec/repo-bindings-file.js';
import { applyVolumeComponent, observeVolumeComponents } from '../../.build/runtime-source/domain/services/service-volume-components.js';

const input = JSON.parse(readFileSync(0, 'utf8'));
assert.equal(process.env.HOME, process.cwd());
assert.equal(process.env.HYPERVIBE_DATA_DIR, process.cwd());
const files = readdirSync('.');
assert.ok(input.operation === 'seed' ? !files.length : files.includes('hypervibe.db'));

function seed(runs) {
  const projectId = new ProjectRepository().create({ name: 'test-app' }).id;
  const environments = new EnvironmentRepository();
  const provider = 'fixture';
  const service = input.review === 'redacted' ? 'github_pat_example' : 'web';
  const environmentId = environments.importRecorded({ projectId, name: 'staging', platformBindings: {
    provider, projectId: 'native-project', environmentId: 'staging',
    services: { [service]: { serviceId: 'service-1', untouched: 1 } }, unrelated: { keep: true },
  } }).id;
  const other = environments.importRecorded({ projectId, name: 'other' }).id;
  const environmentSpec = { hosting: { provider }, services: { [service]: { workloadKind: 'web', volume: { mountPath: '/data' } } } };
  new ProjectSpecRepository().insert(projectId, 1, { environments: { staging: environmentSpec, other: environmentSpec } });
  function plan(environmentId, name, staged = false) {
    const target = { projectId: 'native-project', environmentId: name, serviceId: 'service-1', mountPath: '/data' };
    if (input.review && input.review !== 'unscoped') target.instanceScope = { accountId: 'account' };
    const web = { provider, target, observation: { state: 'absent' } };
    const finalize = !staged && input.review === 'finalize';
    const binding = { provider, target, state: 'identified', externalId: 'disk-1' };
    if (finalize) web.observation = { state: 'present', externalId: binding.externalId, pendingDeletion: false };
    if (staged) {
      web.components = ['filesystem', 'network'].map(key => ({
        component: { key, description: key, dependsOn: [], operation: 'create', billable: true },
        observation: { state: 'absent' },
      }));
    }
    const observed = { serviceVolumes: { [service]: web } };
    const environment = finalize ? { platformBindings: { serviceVolumes: { web: binding } } } : null;
    const { actions } = planServiceVolumes({ environment, environmentSpec, observed });
    assert.equal(actions[0].type, finalize ? 'update' : 'create');
    const run = runs.create({ projectId, environmentId, type: 'plan', plan: {
      kind: 'hv_plan', scope: 'service-volumes', environmentName: name,
      specRevision: 1, observedFingerprint: 'state-1', actions,
      ...(input.review ? { unmanaged: [{ kind: 'service', name: 'legacy' }], warnings: ['Storage for café <web> & "worker"'] } : {}),
    } });
    runs.updateStatus(run.id, 'succeeded');
    return run.id;
  }
  return { projectId, environmentId, first: plan(environmentId, 'staging'), second: plan(environmentId, 'staging'),
    other, independent: plan(other, 'other'), staged: plan(environmentId, 'staging', true) };
}

async function approve(runs, fixture) {
  const { LocalReviewCatalog } = await import('../../.build/runtime-source/adapters/storage/local-review-catalog.js');
  const { browserApprovedRunActions } = await import('../../.build/runtime-source/application/browser-approved-run.js');
  const catalog = new LocalReviewCatalog();
  for (const id of fixture.staged ? [fixture.first, fixture.staged] : [fixture.first]) {
    const item = catalog.get(id);
    assert.equal(item.status, 'Awaiting approval');
    catalog.approve(id, item.approval.digest);
    const run = runs.findById(id);
    const confirmed = browserApprovedRunActions(run, fixture.projectId);
    if (input.review === 'redacted') {
      assert.deepEqual(confirmed, ['volume:[redacted]']);
      break;
    }
    assert.deepEqual(confirmed, run.plan.actions.filter(action => action.type !== 'noop').map(action => action.id));
  }
}

function bindings(runs) {
  const environment = new EnvironmentRepository().findById(input.environmentId);
  const saved = parseServiceVolumeBindings(environment);
  assert.ok(saved);
  const { unrelated, services } = environment.platformBindings;
  assert.deepEqual(unrelated, { keep: true });
  assert.deepEqual(services, { web: { serviceId: 'service-1', untouched: 1 } });
  const web = saved.web;
  if (!web || web.state === 'staged') return { web };

  const { projectId, environmentId, plan } = runs.findById(input.id);
  assert.equal(environment.id, environmentId);
  const { target } = plan.actions[0].metadata;
  assert.deepEqual(web.target, target);
  const observation = web.externalId
    ? { state: 'present', externalId: web.externalId, pendingDeletion: false }
    : { state: 'absent' };
  const observed = { serviceVolumes: { web: { provider: 'fixture', target, observation } } };
  const environmentSpec = { hosting: { provider: 'fixture' }, services: { web: { volume: { mountPath: '/data' } } } };
  const { actions: [action] } = planServiceVolumes({ environment, environmentSpec, observed });
  if (input.recover) {
    assert.equal(action.metadata.operation, 'serviceVolumeFinalize');
    assert.equal(action.verified, true);
    const first = runs.create({ projectId, environmentId, type: 'plan', plan: { ...plan, actions: [action] } }).id;
    runs.updateStatus(first, 'succeeded');
    return { web, first, projectId };
  }
  return { web, next: action.verified ? action.type : 'blocked' };
}

async function interruptedComponents(runs) {
  const { environmentId, plan } = runs.findById(input.id);
  const attempt = reserve(runs);
  assert.equal(attempt.reason, 'reserved');
  const environments = new EnvironmentRepository();
  const driver = {
    async applyComponent(_, key) {
      return { success: true, mutationAttempted: true, externalId: key === 'filesystem' ? 'disk-1' : 'net-1' };
    },
    async observeComponent(_, key) {
      if (key === 'network') throw new Error('Simulated verification timeout');
      return { state: 'present', externalId: 'disk-1', pendingDeletion: false };
    },
  };
  for (const action of plan.actions) {
    const retained = parseServiceVolumeBindings(environments.findById(environmentId));
    const result = await applyVolumeComponent({ driver, action, retained, save(serviceVolumes) {
      const current = environments.findById(environmentId);
      assert.ok(environments.replacePlatformBindingsIfUnchanged(current, { ...current.platformBindings, serviceVolumes }));
    } });
    assert.equal(result.success, action.metadata.component === 'filesystem');
    runs.addReceipt(attempt.id, { step: action.id, status: result.success ? 'success' : result.status, timestamp: new Date().toISOString() });
  }
  runs.updateStatus(attempt.id, 'blocked');
  return attempt;
}

async function components(runs) {
  const { projectId, environmentId, plan } = runs.findById(input.id);
  const environment = new EnvironmentRepository().findById(environmentId);
  const binding = parseServiceVolumeBindings(environment).web;
  const { target } = plan.actions[0].metadata;
  assert.deepEqual(binding.target, target);
  const driver = {
    components: () => [
      ...['filesystem', 'network'].map(key => ({ key, description: key, dependsOn: [], operation: 'create', billable: true })),
      { key: 'attachment', description: 'Attach disk', dependsOn: ['filesystem', 'network'], operation: 'update', billable: false },
    ],
    async observeComponent(_, key, retained) {
      const externalId = retained[key]?.externalId;
      return externalId ? { state: 'present', externalId, pendingDeletion: false } : { state: 'absent' };
    },
  };
  const web = { provider: 'fixture', target, binding, components: await observeVolumeComponents(driver, target, binding) };
  const environmentSpec = { hosting: { provider: web.provider }, services: { web: { volume: { mountPath: target.mountPath } } } };
  const { actions } = planServiceVolumes({ environment, environmentSpec, observed: { serviceVolumes: { web } } });
  if (actions.some(action => !action.verified)) return { next: 'blocked' };
  if (actions.every(action => action.type === 'noop')) return { next: 'noop' };
  const first = runs.create({ projectId, environmentId, type: 'plan', plan: { ...plan, actions } }).id;
  runs.updateStatus(first, 'succeeded');
  await approve(runs, { first, projectId });
  return { first, next: actions.filter(a => a.requiresConfirm).map(a => a.metadata.component).join(',') };
}

function inspect(runs) {
  const { status, receipts } = runs.findById(input.id);
  return { status, receipts };
}

function advances(runs) {
  const { projectId, environmentId } = runs.findById(input.id);
  const project = new ProjectRepository().findById(projectId);
  const environments = new EnvironmentRepository();
  const file = readRepoBindingsFile(project.name, input.checkout);
  return bindingSourceAdvances(file, environments.bindingSource(environmentId), input.published,
    'staging', publicPlatformBindings(environments.findById(environmentId)));
}

function exportVolume(runs) {
  const { projectId, environmentId } = runs.findById(input.id);
  const project = new ProjectRepository().findById(projectId);
  const environments = new EnvironmentRepository();
  const environment = environments.findById(environmentId);
  const root = input.checkout ?? process.cwd() + '/source';
  if (input.operation === 'exportVolume') assert.ok(writeRepoBindingsForEnvironment(project, environment, root));
  const exported = readRepoBindingsFile(project.name, root).document.environments.staging.platformBindings;
  const platformBindings = mergeRepoPlatformBindings({}, exported);
  const stored = parseServiceVolumeBindings(environment);
  if (input.empty) assert.deepEqual(stored, {});
  else assert.ok(stored?.web);
  assert.deepEqual(parseServiceVolumeBindings({ platformBindings }), stored);
  return { source: environments.bindingSource(environmentId), web: stored.web };
}

function reserve(runs) {
  const plan = runs.findById(input.id);
  assert.equal(plan.type, 'plan');
  const result = runs.reserveApply({
    projectId: plan.projectId, environmentId: plan.environmentId, planRunId: plan.id,
    environmentName: plan.plan.environmentName, specRevision: plan.plan.specRevision,
    lockEnvironmentIds: input.locks,
  });
  if (!result.reserved) return { reason: result.reason, id: result.conflictingRunId };
  if (input.partial) {
    const [first, second] = plan.plan.actions;
    const timestamp = new Date().toISOString();
    runs.addReceipt(result.run.id, { step: first.id, status: 'success', timestamp });
    runs.addReceipt(result.run.id, { step: second.id, status: input.partial === 'failed' ? 'failure' : 'blocked', timestamp });
    runs.updateStatus(result.run.id, input.partial);
  }
  if (input.complete) runs.updateStatus(result.run.id, 'succeeded');
  return { reason: 'reserved', id: result.run.id };
}

try {
  initializeDatabase();
  const runs = new RunRepository();
  const operations = { seed, reserve, inspect, bindings, components, interruptedComponents, advances, exportVolume, inspectExport: exportVolume };
  assert.ok(Object.hasOwn(operations, input.operation));
  const result = await operations[input.operation](runs);
  if ((input.operation === 'seed' && input.review) || (input.operation === 'bindings' && input.recover)) await approve(runs, result);
  process.stdout.write(JSON.stringify(result));
} finally {
  SqliteAdapter.resetInstance();
}
