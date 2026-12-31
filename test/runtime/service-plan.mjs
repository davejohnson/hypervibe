// Compare the public decisions at the boundary after provider values have
// been removed. No saved plan or infrastructure credentials are needed.
import './offline.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseEnginePlan, translateEnginePlan } from '../../.build/runtime-source/adapters/engine/opentofu/plan-mapping.js';
import { buildAwsConfiguration } from '../../.build/runtime-source/adapters/providers/aws/tofu/aws-engine.config.js';
import { buildAzureEnvironmentConfiguration } from '../../.build/runtime-source/adapters/providers/azure/tofu/azure-engine.config.js';
import { storedAccess } from '../../.build/runtime-source/domain/plan/access-review.js';
import { structuredEngineOperations } from '../../.build/runtime-source/domain/plan/engine-operations.js';
import { requiresActionConfirmation } from '../../.build/runtime-source/domain/plan/plan.types.js';

const recording = JSON.parse(readFileSync(new URL('../../src/adapters/engine/opentofu/__tests__/fixtures/cloud-run-plan.json', import.meta.url), 'utf8'));
const cases = [];

function compare(provider, name, observation) {
  const { actions, blockers, unmanagedDeletes } = translateEnginePlan({
    provider, environmentState: true, parsed: observation.parsed,
    configuration: { resources: observation.resources, files: {} },
    segment: { engine: 'opentofu', id: 'opentofu:fixture', planDigest: 'fixture' },
  });
  // Independent actions form a set. Compare by exact ID across locales,
  // keeping the engine operation order inside each action intact.
  actions.sort((a, b) => Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)));
  const decisions = actions.map(action => {
    assert.equal(action.verified, true);
    assert.equal(action.resource.provider, provider);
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
      ID: action.id, Provider: action.resource.provider, Service: action.resource.name, Type: action.type, Operations: operations ?? [],
      Fields: (action.diff ?? []).map(item => item.field), Access: access,
      Billable: action.billable === true, RequiresConfirm: action.requiresConfirm === true,
    };
  });
  // A replacement already needs confirmation. It must still be rejected
  // if the separate evidence of an access change is lost.
  const invalid = {};
  for (const [i, change] of observation.parsed.changes.entries()) {
    if (!change.accessNeedsApproval) continue;
    for (const field of ['accessNeedsApproval', 'access']) {
      const copy = structuredClone(observation);
      delete copy.parsed.changes[i][field];
      invalid[change.address + ' missing ' + field] = copy;
    }
  }
  const result = { provider, name, observation, invalid, expected: { Actions: decisions, Blockers: blockers, UnmanagedDeletes: unmanagedDeletes },
    confirmations: actions.filter(requiresActionConfirmation).map(action => action.id) };
  cases.push(result);
  return result;
}

compare('gcp', 'recorded Cloud Run plan', recording);

// The following are synthetic edge cases using the real engine parser and
// service mappings, separate from the pinned-provider recording.
const web = 'google_cloud_run_v2_service.invoker';
const grant = 'google_cloud_run_v2_service_iam_member.invoker_public';
function row(address, actions, change = {}) {
  return { address, type: address.split('.')[0], mode: 'managed', change: { actions, ...change } };
}

function sample(provider, configuration, name, ...rows) {
  const parsed = parseEnginePlan(JSON.stringify({ resource_changes: rows }));
  // A single-service sample includes only its observed addresses. The AWS
  // configuration also maps legacy Lambda addresses absent from this plan.
  const resources = Object.fromEntries(rows.filter(r => Object.hasOwn(configuration.resources, r.address))
    .map(r => [r.address, configuration.resources[r.address]]));
  return compare(provider, 'synthetic ' + provider + ' ' + name, { parsed, resources });
}

const aws = (minInstances, maxInstances) => buildAwsConfiguration({
  accountId: '111122223333', region: 'us-west-2', prefix: 'hv-app-aws', environmentId: 'ENV1', parameterPath: '/hypervibe/env1/',
  services: [{ logicalName: 'web', resourceName: 'hv-app-aws-web', initialImageUri: 'example.invalid/web:1', minInstances, maxInstances,
    public: true, healthCheckPath: '/health', env: { PORT: '3000' } }],
});
const subscriptionId = '66666666-7777-8888-9999-000000000000';
const group = `/subscriptions/${subscriptionId}/resourceGroups/hv-app/providers`;
const azure = (minInstances, maxReplicas, external = true) => buildAzureEnvironmentConfiguration({
  tenantId: '11111111-2222-3333-4444-555555555555', subscriptionId, resourceGroup: 'hv-app', location: 'eastus2',
  prefix: 'hv-app-test', environmentId: 'ENV1', environmentName: 'test',
  shared: { registryId: group + '/Microsoft.ContainerRegistry/registries/hvapp', registryLoginServer: 'hvapp.azurecr.io',
    appsEnvironmentId: group + '/Microsoft.App/managedEnvironments/hv-app-shared-apps' },
  vault: { id: group + '/Microsoft.KeyVault/vaults/hv-app', uri: 'https://hv-app.vault.azure.net/' },
  services: [{ logicalName: 'web', resourceName: 'hv-app-web', initialImage: 'hvapp.azurecr.io/web:1', minInstances, maxReplicas,
    public: external, targetPort: 3000 }],
});
for (const [provider, config, address, scale] of [
  ['aws', aws(1, 3), 'aws_ecs_express_gateway_service.web', (min, max) => aws(min, max).files['tasks.tf.json'].resource.aws_ecs_express_gateway_service.web],
  ['azure', azure(1, 3), 'azurerm_container_app.web', (min, max) => azure(min, max).files['apps.tf.json'].resource.azurerm_container_app.web],
  ['gcp', recording, web, (min, max) => ({ name: 'invoker', template: [{ scaling: [{ min_instance_count: min, max_instance_count: max }] }] })],
]) {
  const id = config.resources[address].actionId;
  const before = scale(1, 3);
  const created = sample(provider, config, 'create', row(address, ['create'], { before: null, after: before }));
  assert.deepEqual(created.expected.Actions.map(a => [a.Type, a.Billable, a.RequiresConfirm]), [['create', true, provider === 'azure']]);
  assert.deepEqual(created.confirmations, [id]);
  const old = { ...before, [provider === 'aws' ? 'service_name' : 'name']: 'previous-web' };
  for (const [name, order, change] of [
    ['create then delete', ['create', 'delete'], { before: old, after: before }],
    ['delete then create', ['delete', 'create'], { before: old, after: before }],
    ['replace while resizing', ['delete', 'create'], { before, after: scale(2, 3) }],
    ['forced replacement', ['delete', 'create'], { before, after: before }],
  ]) {
    const replaced = sample(provider, config, name, row(address, order, change));
    assert.deepEqual(replaced.expected.Actions.map(a => [a.Type, a.Billable, a.RequiresConfirm]), [['replace', true, true]]);
    assert.deepEqual(replaced.confirmations, [id]);
  }
  const same = sample(provider, config, 'unchanged', row(address, ['no-op'], { before, after: before }));
  assert.deepEqual(same.expected.Actions.map(a => [a.Type, a.Billable]), [['noop', false]]);
  assert.deepEqual(same.confirmations, []);
  for (const [name, after] of [['raise minimum', scale(2, 3)], ['raise maximum', scale(1, 4)]]) {
    const larger = sample(provider, config, name, row(address, ['update'], { before, after }));
    assert.deepEqual(larger.expected.Actions.map(a => [a.Type, a.Billable]), [['update', true]]);
    assert.deepEqual(larger.confirmations, [id]);
  }
  const orphan = address.split('.')[0] + '.orphan';
  const deletion = sample(provider, config, 'unmanaged delete', row(orphan, ['delete'], { before, after: null }));
  assert.deepEqual(deletion.expected.Actions, []);
  assert.equal(deletion.expected.Blockers.length, 1);
  assert.deepEqual(deletion.expected.UnmanagedDeletes, [orphan]);
}

const internal = azure(1, 3, false);
const privateWeb = internal.files['apps.tf.json'].resource.azurerm_container_app.web;
const external = azure(1, 3);
const publicWeb = external.files['apps.tf.json'].resource.azurerm_container_app.web;
const closed = sample('azure', internal, 'create internal service', row('azurerm_container_app.web', ['create'], { before: null, after: privateWeb }));
assert.equal(closed.expected.Actions[0].RequiresConfirm, false);
assert.deepEqual(closed.confirmations, ['service:web']);
sample('azure', external, 'replace and open ingress', row('azurerm_container_app.web', ['create', 'delete'], {
  before: privateWeb, after: publicWeb,
}));
sample('azure', internal, 'replace and restrict ingress', row('azurerm_container_app.web', ['delete', 'create'], {
  before: publicWeb, after: privateWeb,
}));
const express = aws(1, 3);
const gateway = express.files['tasks.tf.json'].resource.aws_ecs_express_gateway_service.web;
sample('aws', express, 'replace with changed network', row('aws_ecs_express_gateway_service.web', ['create', 'delete'], {
  before: { ...gateway, network_configuration: [{ subnets: ['previous'] }] }, after: gateway,
}));

const synthetic = sample.bind(null, 'gcp', recording);
synthetic('unchanged without values', row(web, ['no-op']));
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
compare('gcp', 'synthetic mixed-case service IDs', {
  parsed: parseEnginePlan(JSON.stringify({ resource_changes: services })),
  resources: Object.fromEntries(services.map(({ address }, i) => [address, {
    ...recording.resources[web], actionId: 'service:' + names[i], name: names[i],
  }])),
});
process.stdout.write(JSON.stringify(cases));
