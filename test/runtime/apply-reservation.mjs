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
import { planServiceVolumes } from '../../.build/runtime-source/domain/services/service-volume.service.js';

const input = JSON.parse(readFileSync(0, 'utf8'));
assert.equal(process.env.HOME, process.cwd());
assert.equal(process.env.HYPERVIBE_DATA_DIR, process.cwd());
const files = readdirSync('.');
assert.ok(input.operation === 'seed' ? !files.length : files.includes('hypervibe.db'));

function seed(runs) {
  const projectId = new ProjectRepository().create({ name: 'test-app' }).id;
  const environments = new EnvironmentRepository();
  const environmentId = environments.importRecorded({ projectId, name: 'staging' }).id;
  const other = environments.importRecorded({ projectId, name: 'other' }).id;
  const provider = 'fixture';
  const environmentSpec = { hosting: { provider }, services: { web: { workloadKind: 'web', volume: { mountPath: '/data' } } } };
  new ProjectSpecRepository().insert(projectId, 1, { environments: { staging: environmentSpec, other: environmentSpec } });
  function plan(environmentId, name, staged = false) {
    const target = { projectId: 'native-project', environmentId: name, serviceId: 'service-1', mountPath: '/data' };
    const web = { provider, target, observation: { state: 'absent' } };
    if (staged) {
      web.components = ['filesystem', 'network'].map(key => ({
        component: { key, description: key, dependsOn: [], operation: 'create', billable: true },
        observation: { state: 'absent' },
      }));
    }
    const observed = { serviceVolumes: { web } };
    const { actions } = planServiceVolumes({ environment: null, environmentSpec, observed });
    assert.equal(actions[0].type, 'create');
    const run = runs.create({ projectId, environmentId, type: 'plan', plan: {
      kind: 'hv_plan', scope: 'service-volumes', environmentName: name,
      specRevision: 1, observedFingerprint: 'state-1', actions,
    } });
    runs.updateStatus(run.id, 'succeeded');
    return run.id;
  }
  return { projectId, environmentId, first: plan(environmentId, 'staging'), second: plan(environmentId, 'staging'),
    other, independent: plan(other, 'other'), staged: plan(environmentId, 'staging', true) };
}

function inspect(runs) {
  const { status, receipts } = runs.findById(input.id);
  return { status, receipts };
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
  const operations = { seed, reserve, inspect };
  assert.ok(Object.hasOwn(operations, input.operation));
  process.stdout.write(JSON.stringify(operations[input.operation](runs)));
} finally {
  SqliteAdapter.resetInstance();
}
