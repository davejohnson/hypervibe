// Replay the Go test inputs at the shipping observer and planner boundary.
import './offline.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readReviewApproval, recordReviewApproval, reviewDigest, setupDataDigest } from '../../.build/runtime-source/adapters/storage/review-authorization.js';
import { requiresActionConfirmation } from '../../.build/runtime-source/domain/plan/plan.types.js';
import { providerRegistry } from '../../.build/runtime-source/domain/registry/provider.registry.js';
import { observeServiceVolumes, planServiceVolumes } from '../../.build/runtime-source/domain/services/service-volume.service.js';

providerRegistry.register({
  metadata: {
    name: 'fixture', category: 'deployment',
    maturity: { lifecycle: { hosting: { status: 'ready-for-live' } } },
    lifecycle: { hosting: {
      workloadKinds: ['web'], customDomains: 'unsupported', teardownBoundary: 'services',
      serviceVolumes: { workloadKinds: ['web'], retention: 'retain-only' },
    } },
  },
  factory: () => ({}),
  inspection: {
    resources: ['environment'], defaultResource: 'environment',
    selectors: { environment: { mode: 'environment-forensics', required: ['project', 'env'], optional: ['limit'], list: true } },
    inspect: async () => assert.fail('Unexpected inspection'),
  },
});

function target(t) {
  return { projectId: t.ProjectID, environmentId: t.EnvironmentID, serviceId: t.ServiceID, mountPath: t.MountPath };
}

function observation(read) {
  if (read.State === 'timeout' || read.State === 'denied') throw new Error(read.State);
  if (read.State === 'unknown') return { state: 'unknown', reason: 'Incomplete response' };
  if (read.State === 'absent') return { state: 'absent' };
  return { state: read.State, externalId: read.ExternalID, pendingDeletion: read.PendingDeletion,
    ...(read.Ready !== null ? { ready: read.Ready } : {}) };
}

function retained(input) {
  if (input.Components) {
    const components = {};
    for (const [key, binding] of Object.entries(input.Bindings)) {
      if (binding.State !== 'unbound') components[key] = { state: binding.State, externalId: binding.ExternalID || undefined };
    }
    return Object.keys(components).length ? { web: {
      provider: input.Target.Provider, target: target(input.Target), state: 'staged', components,
    } } : {};
  }
  const { Binding } = input;
  return Binding.State === 'unbound' ? {} : { web: {
    provider: Binding.Target.Provider, target: target(Binding.Target), state: Binding.State, externalId: Binding.ExternalID || undefined,
  } };
}

function checkAction(action, { Action, Blocker, DependsOn }, name, staged) {
  assert.equal(action.metadata.blockedReason ?? '', Blocker, name);
  assert.equal(action.verified, Action !== null, name);
  assert.deepEqual(action.dependsOn ?? [], DependsOn ?? [], name);
  if (!Action) {
    // The staged planner retains the proposed type even when it blocks it.
    if (!staged) assert.notEqual(action.type, 'create', name);
    return;
  }
  assert.equal(action.id, Action.ID, name);
  assert.equal(action.resource.provider, Action.Target.Provider, name);
  assert.deepEqual(action.metadata.target, target(Action.Target), name);
  assert.equal(action.metadata.component ?? '', Action.Target.Component, name);
  assert.equal(action.metadata.externalId ?? '', Action.ExternalID, name);
  const finalize = Action.Operation === 'finalize';
  if (staged && !finalize && Action.Operation !== 'noop') assert.equal(action.reason, Action.Description, name);
  assert.equal(action.type, finalize ? 'update' : Action.Operation, name);
  const operation = staged
    ? (finalize ? 'serviceVolumeComponentFinalize' : 'serviceVolumeComponentApply')
    : (finalize ? 'serviceVolumeFinalize' : 'serviceVolumeCreate');
  assert.equal(action.metadata.operation, operation, name);
  assert.equal(action.requiresConfirm ?? false, Action.RequiresConfirm, name);
  assert.equal(action.dataBearing ?? false, Action.DataBearing, name);
  assert.equal(action.billable ?? false, Action.Billable, name);
}

// Save one synthetic approval, then replay the same IDs against changed
// plans. The shipping journal checks the digest of the complete native plan.
function checkReviews(reviews) {
  const dir = mkdtempSync(join(tmpdir(), 'hv-volume-approval-'));
  try {
    for (const { input, actions } of reviews) {
      const { Scope: s, Name, Confirmed, Accepted } = input;
      assert.ok(actions.every(a => a.verified && !a.metadata.blockedReason), Name);
      assert.deepEqual(actions.filter(requiresActionConfirmation).map(a => a.id), Confirmed, Name);
      const document = {
        kind: 'hv_plan', scope: 'service-volumes', environmentName: 'staging',
        specRevision: s.SpecRevision, observedFingerprint: s.StateRevision,
        integrationFingerprints: { fixture: setupDataDigest({ account: s.AccountID }) },
        actions,
      };
      const digest = reviewDigest('run', s.ProjectID, s.EnvironmentID, s.PlanID, document);
      if (Name === 'unchanged') {
        recordReviewApproval(dir, s.PlanID, digest, setupDataDigest(actions), () => true, s.ProjectID);
      }
      assert.equal(Boolean(readReviewApproval(dir, s.PlanID, digest)), Accepted, Name);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const cases = JSON.parse(readFileSync(0, 'utf8'));
assert.ok(cases.length > 0);
const reviews = [];
for (const input of cases) {
  const { Name, Target, Binding, Read, Components, Reads, Decisions, Lookups } = input;
  const provider = Target.Provider;
  const environmentSpec = { hosting: { provider }, services: { web: { workloadKind: 'web', volume: { mountPath: Target.MountPath } } } };
  const environment = { platformBindings: {
    provider, projectId: Target.ProjectID, environmentId: Target.EnvironmentID, services: { web: { serviceId: Target.ServiceID } },
    serviceVolumes: retained(input),
  } };
  const reads = [];
  let writes = 0;
  const volumes = {
    async observe(scope, externalId) {
      reads.push({ scope, externalId });
      return observation(Read);
    },
    async create() { writes++; throw new Error('Planning attempted a write'); },
  };
  if (Components) volumes.staged = {
    resolveTarget: async () => target(Target),
    components: () => Components.map(c => ({
      key: c.Key, description: c.Description, dependsOn: c.DependsOn,
      operation: c.Operation, billable: c.Billable, sharedPrerequisite: c.SharedPrerequisite,
    })),
    async observeComponent(scope, key) {
      reads.push({ scope, key });
      return observation(Reads[key]);
    },
    applyComponent: volumes.create,
  };

  const serviceVolumes = await observeServiceVolumes({ environment, environmentSpec, volumes });
  const { actions } = planServiceVolumes({ environment, environmentSpec, observed: { serviceVolumes } });
  assert.equal(writes, 0, Name);
  for (const action of actions) assert.deepEqual(action.resource, { kind: 'volume', name: 'web', provider }, Name);
  if (input.Scope) {
    reviews.push({ input, actions });
    continue;
  }
  if (Components) {
    assert.deepEqual(reads, Lookups.map(key => ({ scope: target(Target), key })), Name);
    assert.deepEqual(actions.map(a => a.id), Decisions.map(d => d.ID), Name);
    actions.forEach((action, i) => checkAction(action, Decisions[i], Name, true));
    continue;
  }
  assert.ok(reads.length <= 1, Name);
  for (const read of reads) assert.deepEqual(read, { scope: target(Target), externalId: Binding.ExternalID || undefined }, Name);
  assert.equal(actions.length, 1, Name);
  if (input.Action) assert.equal(reads.length, 1, Name);
  checkAction(actions[0], input, Name, false);
}
if (reviews.length) checkReviews(reviews);
