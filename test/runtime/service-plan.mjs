// Compare the public decisions at the boundary after provider values have
// been removed. No saved plan or infrastructure credentials are needed.
import './offline.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseEnginePlan, translateEnginePlan } from '../../.build/runtime-source/adapters/engine/opentofu/plan-mapping.js';
import { storedAccess } from '../../.build/runtime-source/domain/plan/access-review.js';
import { structuredEngineOperations } from '../../.build/runtime-source/domain/plan/engine-operations.js';
import { requiresActionConfirmation } from '../../.build/runtime-source/domain/plan/plan.types.js';

const recording = JSON.parse(readFileSync(new URL('../../src/adapters/engine/opentofu/__tests__/fixtures/cloud-run-plan.json', import.meta.url), 'utf8'));
const cases = [];

function compare(name, observation) {
  const { actions, blockers, unmanagedDeletes } = translateEnginePlan({
    provider: 'gcp', environmentState: true, parsed: observation.parsed,
    configuration: { resources: observation.resources, files: {} },
    segment: { engine: 'opentofu', id: 'opentofu:fixture', planDigest: 'fixture' },
  });
  // Independent actions form a set. Compare by exact ID across locales,
  // keeping the engine operation order inside each action intact.
  actions.sort((a, b) => Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)));
  const decisions = actions.map(action => {
    assert.equal(action.verified, true);
    assert.equal(action.resource.provider, 'gcp');
    assert.equal(action.resource.kind, 'service');
    assert.equal(action.dataBearing, undefined);
    assert.deepEqual(action.dependsOn ?? [], []);
    const segment = action.metadata?.engineSegment;
    const operations = structuredEngineOperations(segment);
    if (action.type === 'noop') assert.equal(segment, undefined);
    else assert.ok(operations?.length);
    assert.equal(!!action.metadata?.engineAdopt, !!operations?.some(item => item.operation === 'import'));
    const access = action.metadata?.access ?? [];
    assert.deepEqual(storedAccess(access), access);
    return {
      ID: action.id, Service: action.resource.name, Type: action.type, Operations: operations ?? [],
      Fields: (action.diff ?? []).map(item => item.field), Access: access,
      Billable: action.billable === true, RequiresConfirm: action.requiresConfirm === true,
    };
  });
  cases.push({ name, observation, expected: { Actions: decisions, Blockers: blockers, UnmanagedDeletes: unmanagedDeletes },
    confirmations: actions.filter(requiresActionConfirmation).map(action => action.id) });
}

compare('recorded Cloud Run plan', recording);

// The following are synthetic edge cases using the real engine parser and
// recorded mappings, separate from the pinned-provider recording.
const web = 'google_cloud_run_v2_service.invoker';
const grant = 'google_cloud_run_v2_service_iam_member.invoker_public';
function row(address, actions, change = {}) {
  return { address, type: address.split('.')[0], mode: 'managed', change: { actions, ...change } };
}

function synthetic(name, ...rows) {
  const parsed = parseEnginePlan(JSON.stringify({ resource_changes: rows }));
  const resources = Object.fromEntries(rows.filter(r => Object.hasOwn(recording.resources, r.address))
    .map(r => [r.address, recording.resources[r.address]]));
  compare('synthetic ' + name, { parsed, resources });
}

synthetic('unchanged', row(web, ['no-op']));
synthetic('unknown scaling block', row(web, ['update'], { after_unknown: { template: [{ scaling: true }] } }));
synthetic('unknown service', row(web, ['update'], { after_unknown: true }));
synthetic('non-billable sibling', row(web, ['update'], { after_unknown: { template: [{ scaling: [{ cpu_utilization: true }] }] } }));
synthetic('numeric map key', row(web, ['update'], { after_unknown: { template: { '0': { scaling: true } } } }));
synthetic('sensitive label change', row(web, ['update'], {
  before: { labels: { stage: 'private-before' } }, after: { labels: { stage: 'private-after' } }, after_sensitive: { labels: true },
}));
synthetic('ingress approval', row(web, ['update'], { before: { ingress: 'INGRESS_TRAFFIC_INTERNAL_ONLY' }, after: { ingress: 'INGRESS_TRAFFIC_ALL' } }));
synthetic('Google sign-in', row(web, ['update'], { before: { iap_enabled: false }, after: { iap_enabled: true } }));
synthetic('widen invoker access', row(grant, ['update'], {
  before: { member: 'allAuthenticatedUsers', role: 'roles/run.invoker' },
  after: { member: 'allUsers', role: 'roles/run.invoker' },
}));
synthetic('create with public grant', row(web, ['create']), row(grant, ['create'], {
  before: null, after: { member: 'allUsers', role: 'roles/run.invoker' },
}));
synthetic('replace', row(web, ['create', 'delete'], { before: { name: 'old' }, after: { name: 'new' } }));
synthetic('replace and remove public grant', row(web, ['delete','create'], { before: { name: 'old' }, after: { name: 'new' } }),
  row(grant, ['delete'], { before: { member: 'allUsers', role: 'roles/run.invoker' }, after: null }));
synthetic('destroy', row(web, ['delete']));
synthetic('adopt', row(web, ['no-op'], { importing: { id: 'fixture' } }));
synthetic('adopt and resize', row(web, ['update'], {
  importing: { id: 'fixture' }, after_unknown: { template: [{ containers: [{ resources: [{ limits: { memory: true } }] }] }] },
}));
synthetic('blocked with visible work', row(web, ['update'], { after: { labels: { stage: 'changed' } } }),
  row(grant, ['forget']), row('google_cloud_run_v2_service.orphan', ['delete']), row('google_cloud_run_v2_service.extra', ['create']),
  row('google_cloud_run_v2_service.unmanaged', ['no-op']));
const names = ['Web', 'api'];
const services = names.map(name => row(`google_cloud_run_v2_service.${name.toLowerCase()}`, ['create']));
compare('synthetic mixed-case service IDs', {
  parsed: parseEnginePlan(JSON.stringify({ resource_changes: services })),
  resources: Object.fromEntries(services.map(({ address }, i) => [address, {
    ...recording.resources[web], actionId: 'service:' + names[i], name: names[i],
  }])),
});
process.stdout.write(JSON.stringify(cases));
