// Replay the Go test inputs at the shipping observer and planner boundary.
import './offline.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

const cases = JSON.parse(readFileSync(0, 'utf8'));
assert.ok(cases.length > 0);
for (const { Name, Target, Binding, Read, Action, Blocker } of cases) {
  const provider = Target.Provider;
  const environmentSpec = { hosting: { provider }, services: { web: { workloadKind: 'web', volume: { mountPath: Target.MountPath } } } };
  const environment = { platformBindings: {
    provider, projectId: Target.ProjectID, environmentId: Target.EnvironmentID, services: { web: { serviceId: Target.ServiceID } },
    serviceVolumes: Binding.State === 'unbound' ? {} : { web: {
      provider: Binding.Target.Provider, target: target(Binding.Target), state: Binding.State, externalId: Binding.ExternalID || undefined,
    } },
  } };
  const reads = [];
  let writes = 0;
  const volumes = {
    async observe(scope, externalId) {
      reads.push({ scope, externalId });
      if (Read.State === 'timeout' || Read.State === 'denied') throw new Error(Read.State);
      if (Read.State === 'unknown') return { state: 'unknown', reason: 'Incomplete response' };
      if (Read.State === 'absent') return { state: 'absent' };
      return { state: Read.State, externalId: Read.ExternalID, pendingDeletion: Read.PendingDeletion,
        ...(Read.Ready !== null ? { ready: Read.Ready } : {}) };
    },
    async create() { writes++; throw new Error('Planning attempted a write'); },
  };

  const serviceVolumes = await observeServiceVolumes({ environment, environmentSpec, volumes });
  const { actions } = planServiceVolumes({ environment, environmentSpec, observed: { serviceVolumes } });
  assert.equal(writes, 0, Name);
  assert.ok(reads.length <= 1, Name);
  for (const read of reads) assert.deepEqual(read, { scope: target(Target), externalId: Binding.ExternalID || undefined }, Name);
  assert.equal(actions.length, 1, Name);
  const [action] = actions;
  assert.deepEqual(action.resource, { kind: 'volume', name: 'web', provider }, Name);
  assert.equal(action.metadata.blockedReason ?? '', Blocker, Name);
  assert.equal(action.verified, Action !== null, Name);
  if (!Action) {
    assert.notEqual(action.type, 'create', Name);
    continue;
  }

  assert.equal(reads.length, 1, Name);
  assert.equal(action.id, Action.ID, Name);
  assert.equal(action.resource.provider, Action.Target.Provider, Name);
  assert.deepEqual(action.metadata.target, target(Action.Target), Name);
  assert.equal(action.metadata.externalId ?? '', Action.ExternalID, Name);
  assert.equal(action.type, Action.Operation === 'finalize' ? 'update' : Action.Operation, Name);
  assert.equal(action.metadata.operation, Action.Operation === 'finalize' ? 'serviceVolumeFinalize' : 'serviceVolumeCreate', Name);
  assert.equal(action.requiresConfirm ?? false, Action.RequiresConfirm, Name);
  assert.equal(action.dataBearing ?? false, Action.DataBearing, Name);
  assert.equal(action.billable ?? false, Action.Billable, Name);
  assert.deepEqual(action.dependsOn ?? [], [], Name);
}
