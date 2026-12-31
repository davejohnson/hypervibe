// Compare the public decisions at the boundary after provider values have
// been removed. No saved plan or infrastructure credentials are needed.
import './offline.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseEnginePlan, translateEnginePlan } from '../../.build/runtime-source/adapters/engine/opentofu/plan-mapping.js';
import { declarationOutputName, previousProjectMappings, projectDeclarationOutput } from '../../.build/runtime-source/adapters/engine/opentofu/project-declarations.js';
import { buildAwsConfiguration } from '../../.build/runtime-source/adapters/providers/aws/tofu/aws-engine.config.js';
import { buildAzureEnvironmentConfiguration } from '../../.build/runtime-source/adapters/providers/azure/tofu/azure-engine.config.js';
import { buildCloudRunConfiguration } from '../../.build/runtime-source/adapters/providers/gcp/tofu/gcp-engine.backend.js';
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
  const invalid = {};
  for (const [i, change] of observation.parsed.changes.entries()) {
    if (observation.resources[change.address]) {
      const wrong = structuredClone(observation);
      Object.assign(wrong.resources[change.address], { name: 'other', actionId: 'service:other' });
      invalid[change.address + ' attributed to another service'] = wrong;
    }
    // Even a confirmed replacement needs separate evidence of access changes.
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

function checkDestroy(result, id, ...addresses) {
  const { Actions, Blockers, UnmanagedDeletes } = result.expected;
  assert.deepEqual(Actions.map(a => [a.ID, a.Type, a.Billable, a.RequiresConfirm]), [[id, 'destroy', false, true]]);
  assert.deepEqual(Actions[0].Operations, addresses.map(address => ({ address, operation: 'delete' })));
  assert.deepEqual(result.confirmations, [id]);
  assert.deepEqual(Blockers, []);
  assert.deepEqual(UnmanagedDeletes, []);
}

const aws = (minInstances, maxInstances, size) => buildAwsConfiguration({
  accountId: '111122223333', region: 'us-west-2', prefix: 'hv-app-aws', environmentId: 'ENV1', parameterPath: '/hypervibe/env1/',
  services: [{ logicalName: 'web', resourceName: 'hv-app-aws-web', initialImageUri: 'example.invalid/web:1', minInstances, maxInstances,
    public: true, healthCheckPath: '/health', env: { PORT: '3000' }, ...size }],
});
const subscriptionId = '66666666-7777-8888-9999-000000000000';
const group = `/subscriptions/${subscriptionId}/resourceGroups/hv-app/providers`;
const azure = (minInstances, maxReplicas, size) => buildAzureEnvironmentConfiguration({
  tenantId: '11111111-2222-3333-4444-555555555555', subscriptionId, resourceGroup: 'hv-app', location: 'eastus2',
  prefix: 'hv-app-test', environmentId: 'ENV1', environmentName: 'test',
  shared: { registryId: group + '/Microsoft.ContainerRegistry/registries/hvapp', registryLoginServer: 'hvapp.azurecr.io',
    appsEnvironmentId: group + '/Microsoft.App/managedEnvironments/hv-app-shared-apps' },
  vault: { id: group + '/Microsoft.KeyVault/vaults/hv-app', uri: 'https://hv-app.vault.azure.net/' },
  services: [{ logicalName: 'web', resourceName: 'hv-app-web', initialImage: 'hvapp.azurecr.io/web:1', minInstances, maxReplicas,
    public: true, targetPort: 3000, ...size }],
});
const gcp = (minInstances, maxInstances, size) => buildCloudRunConfiguration({
  projectId: 'synthetic-project', region: 'us-central1',
  services: [{ logicalName: 'invoker', resourceName: 'invoker', workload: 'web', initialImage: 'example.invalid/web@sha256:' + 'a'.repeat(64),
    runtimeServiceAccountEmail: 'app@synthetic-project.iam.gserviceaccount.com', minInstances, maxInstances, ...size }],
});
for (const [provider, build, file, address, cpu, memory] of [
  ['aws', aws, 'tasks.tf.json', 'aws_ecs_express_gateway_service.web', 512, 2048],
  ['azure', azure, 'apps.tf.json', 'azurerm_container_app.web', 0.5, 1],
  ['gcp', gcp, 'cloudrun.tf.json', web, '2', '1Gi'],
]) {
  const config = build(1, 3);
  const [type, key] = address.split('.');
  const scale = (min, max, size) => build(min, max, size).files[file].resource[type][key];
  const id = config.resources[address].actionId;
  const before = config.files[file].resource[type][key];
  const created = sample(provider, config, 'create', row(address, ['create'], { before: null, after: before }));
  assert.deepEqual(created.expected.Actions.map(a => [a.Type, a.Billable, a.RequiresConfirm]), [['create', true, provider === 'azure']]);
  assert.deepEqual(created.confirmations, [id]);
  const staleCreate = structuredClone(created.observation);
  staleCreate.resources[address].requiresConfirm = true;
  created.invalid['creation using a retirement mapping'] = staleCreate;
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
  const importing = { id: 'private-import-id' };
  const previous = scale(1, 3, { env: { APP_MODE: 'fixture-before' } });
  const env = { APP_MODE: 'fixture-after' };
  const updated = scale(1, 3, { env });
  for (const [name, change, billable, confirm] of [
    ['environment value', { after: updated }, false, false],
    ['environment value and CPU', { after: scale(1, 3, { env, cpu }) }, true, true],
    ['environment value on import', { after: updated, importing }, false, true],
  ]) {
    const result = sample(provider, config, name, row(address, ['update'], { before: previous, ...change }));
    assert.deepEqual(result.expected.Actions.map(a => [a.Type, a.Billable, a.RequiresConfirm]), [['update', billable, confirm]]);
    assert.deepEqual(result.confirmations, confirm ? [id] : []);
    assert.doesNotMatch(JSON.stringify(result), /APP_MODE|fixture-before|fixture-after/);
    if (!confirm && provider !== 'gcp') {
      const rename = structuredClone(result.observation);
      const [path] = rename.parsed.changes[0].changedAttributePaths;
      path[path.length - 1] = 'name';
      result.invalid['environment variable rename'] = rename;
    }
  }
  for (const [name, after] of [
    ['no-op', before], ['update', scale(2, 3)], ['compute resize', scale(1, 3, { cpu, memory })],
  ]) {
    const resize = name !== 'no-op';
    const adopted = sample(provider, config, 'import with ' + name, row(address, [resize ? 'update' : 'no-op'], { importing, before, after }));
    const [action] = adopted.expected.Actions;
    assert.deepEqual([action.Type, action.RequiresConfirm, action.Billable], ['update', true, resize]);
    assert.deepEqual(action.Operations, [{ address, operation: 'import', ...(resize && { updateOnImport: true }) }]);
    assert.deepEqual(adopted.confirmations, [id]);
    assert.ok(!JSON.stringify(adopted).includes(importing.id));
    const inconsistent = structuredClone(adopted.observation);
    inconsistent.parsed.changes[0].updateOnImport = !resize;
    adopted.invalid['import flag disagrees with changed fields'] = inconsistent;
    const retired = structuredClone(adopted.observation);
    retired.resources[address].requiresConfirm = true;
    adopted.invalid['adopting a retired service'] = retired;
    const unpriced = structuredClone(adopted.observation);
    unpriced.resources[address].costAttributes = ['unknown'];
    adopted.invalid['adopting without the service cost policy'] = unpriced;
    if (resize) {
      const opaque = row(address, ['update'], { importing, before, after_unknown: true });
      adopted.invalid['adopting with entirely unknown settings'] = {
        resources: adopted.observation.resources, parsed: parseEnginePlan(JSON.stringify({ resource_changes: [opaque] })),
      };
    }
  }
  for (const actions of [['create'], ['delete'], ['delete', 'create'], ['create', 'delete']]) {
    const blocked = sample(provider, config, 'import conflict ' + actions.join(' '), row(address, actions, { importing, before, after: before }));
    assert.deepEqual(blocked.expected.Actions, []);
    assert.equal(blocked.expected.Blockers.length, 1);
    assert.deepEqual(blocked.confirmations, []);
  }
  for (const [name, after] of [
    ['minimum', scale(2, 3)], ['maximum', scale(1, 4)], ['cpu', scale(1, 3, { cpu })], ['memory', scale(1, 3, { memory })],
    ['capacity and compute', scale(2, 4, { cpu, memory })],
  ]) {
    const larger = sample(provider, config, 'raise ' + name, row(address, ['update'], { before, after }));
    assert.deepEqual(larger.expected.Actions.map(a => [a.Type, a.Billable, a.RequiresConfirm]), [['update', true, true]]);
    assert.deepEqual(larger.confirmations, [id]);
    for (const path of larger.observation.parsed.changes[0].changedAttributePaths) {
      const cost = path.map(step => typeof step === 'number' ? '*' : step).join('.');
      const copy = structuredClone(larger.observation);
      const resource = copy.resources[address];
      assert.ok(resource.costAttributes.includes(cost));
      resource.costAttributes = resource.costAttributes.filter(attr => attr !== cost);
      larger.invalid['missing price for ' + cost] = copy;
    }
  }
  const orphan = address.split('.')[0] + '.orphan';
  const unmapped = sample(provider, config, 'unmanaged import', row(orphan, ['no-op'], { importing, before, after: before }));
  assert.deepEqual(unmapped.expected.Actions, []);
  assert.equal(unmapped.expected.Blockers.length, 1);
  const managed = row(address, ['delete'], { before, after: null });
  const teardown = sample(provider, config, 'managed delete', managed);
  checkDestroy(teardown, id, address);
  const foreign = structuredClone(teardown.observation);
  foreign.resources[address].costAttributes = provider === 'aws'
    ? azure(1, 3).resources['azurerm_container_app.web'].costAttributes
    : aws(1, 3).resources['aws_ecs_express_gateway_service.web'].costAttributes;
  teardown.invalid['active mapping with foreign pricing'] = structuredClone(foreign);
  foreign.resources[address].requiresConfirm = true;
  teardown.invalid['retirement with foreign pricing'] = foreign;
  const partial = structuredClone(teardown.observation);
  delete partial.resources[address].billable;
  teardown.invalid['pricing without billable service'] = partial;
  const incomplete = structuredClone(teardown.observation);
  const [change] = incomplete.parsed.changes;
  const nameField = provider === 'aws' ? 'service_name' : 'name';
  change.changedAttributes = change.changedAttributes.filter(field => field !== nameField);
  change.changedAttributePaths = change.changedAttributePaths.filter(path => path[0] !== nameField);
  teardown.invalid['deletion without a service name'] = incomplete;
  const deletion = sample(provider, config, 'unmanaged delete', row(orphan, ['delete'], { before, after: null }));
  assert.deepEqual(deletion.expected.Actions, []);
  assert.equal(deletion.expected.Blockers.length, 1);
  assert.deepEqual(deletion.expected.UnmanagedDeletes, [orphan]);
  const mixed = sample(provider, config, 'managed and unmanaged deletes', managed, row(orphan, ['delete'], { before, after: null }));
  assert.deepEqual(mixed.expected.Actions, teardown.expected.Actions);
  assert.deepEqual(mixed.expected.Blockers, deletion.expected.Blockers);
  assert.deepEqual(mixed.expected.UnmanagedDeletes, [orphan]);
  assert.deepEqual(mixed.confirmations, [id]);
  const missing = structuredClone(mixed.observation);
  missing.parsed.changes.shift();
  mixed.invalid['missing observed service'] = missing;
}

const internal = azure(1, 3, { public: false });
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

// Resolve a removed service through the shipping project-state reader. The
// stored ID and the plan agree even in the wrong-account counterexample.
for (const [scope, config, address, service, nativeId] of [
  [{ provider: 'aws', accountId: '111122223333', region: 'us-west-2', prefix: 'hv-app-aws' },
    express, 'aws_ecs_express_gateway_service.web', { ...gateway, cluster: 'hv-app-aws' },
    'arn:aws:ecs:us-west-2:111122223333:service/hv-app-aws/hv-app-aws-web'],
  [{ provider: 'azure', subscriptionId, resourceGroup: 'hv-app' },
    internal, 'azurerm_container_app.web', privateWeb, group + '/Microsoft.App/containerApps/hv-app-web'],
]) {
  const { provider } = scope;
  const state = { partition: 'environment', provider, environmentId: 'ENV1' };
  const before = { ...service, id: nativeId, tags: { 'managed-by': 'hypervibe', 'hv-environment': 'env1' } };
  const change = row(address, ['delete'], { before, after: null });
  const prior = projectDeclarationOutput(config).output[declarationOutputName].value;
  prior.managed[address].id = nativeId;
  const shown = JSON.stringify({ resource_changes: [change], output_changes: { [declarationOutputName]: { before: prior } } });
  const resources = previousProjectMappings(shown, state, scope);
  checkDestroy(sample(provider, { resources }, 'removed service', change), 'service:web', address);
  // Recovery from an applied declaration retains identity and mandatory
  // confirmation, without the old configuration's pricing attributes.
  const { actionId, kind, name, requiresConfirm } = resources[address];
  const recovered = { resources: { [address]: { actionId, kind, name, requiresConfirm } } };
  const removal = sample(provider, recovered, 'applied declaration', change);
  checkDestroy(removal, 'service:web', address);
  const unverified = structuredClone(removal.observation);
  delete unverified.resources[address].requiresConfirm;
  removal.invalid['incomplete retirement mapping'] = unverified;
  if (provider === 'azure') {
    const stale = structuredClone(removal.observation);
    stale.parsed.changes[0].access[0].to = 'internal ingress only';
    removal.invalid['ingress retained after deletion'] = stale;
  }
  const foreign = previousProjectMappings(shown, state, { ...scope, accountId: '444455556666', subscriptionId: 'different' });
  const blocked = sample(provider, { resources: foreign }, 'wrong account', change);
  assert.deepEqual(blocked.expected.Actions, []);
  assert.equal(blocked.expected.Blockers.length, 1);
  assert.deepEqual(blocked.expected.UnmanagedDeletes, [address]);
}

const retired = buildCloudRunConfiguration({
  projectId: 'synthetic-project', region: 'us-central1', services: [], retiredServices: ['Web-Api'],
});
const retiredService = 'google_cloud_run_v2_service.web_api';
const retiredGrant = 'google_cloud_run_v2_service_iam_member.web_api_public';
const removal = sample('gcp', retired, 'retired public service',
  row(retiredGrant, ['delete'], { before: { member: 'allUsers', role: 'roles/run.invoker' }, after: null }),
  row(retiredService, ['delete'], { before: { name: 'web-api' }, after: null }),
);
checkDestroy(removal, 'service:Web-Api', retiredGrant, retiredService);
const retainedGrant = structuredClone(removal.observation);
retainedGrant.parsed.changes[0].access[0].to = 'anyone on the internet';
removal.invalid['grant retained after deletion'] = retainedGrant;
const foreignRetirement = structuredClone(removal.observation);
foreignRetirement.resources[retiredService].requiresConfirm = true;
removal.invalid['non-GCP retirement mapping'] = foreignRetirement;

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
const resizeAndGrant = synthetic('resize and add public grant',
  row(web, ['update'], { after_unknown: { template: [{ containers: [{ resources: [{ limits: { cpu: true } }] }] }] } }),
  row(grant, ['create'], { before: null, after: { member: 'allUsers', role: 'roles/run.invoker' } }),
);
assert.deepEqual(resizeAndGrant.confirmations, ['service:invoker']);
const split = structuredClone(resizeAndGrant.observation);
split.resources[grant] = { ...split.resources[grant], name: 'Invoker', actionId: 'service:Invoker' };
resizeAndGrant.invalid['separate approval IDs for one service and its public grant'] = split;
synthetic('replace', row(web, ['create', 'delete'], { before: { name: 'old' }, after: { name: 'new' } }));
synthetic('replace and remove public grant', row(web, ['delete','create'], { before: { name: 'old' }, after: { name: 'new' } }),
  row(grant, ['delete'], { before: { member: 'allUsers', role: 'roles/run.invoker' }, after: null }));
synthetic('destroy', row(web, ['delete'], { before: { name: 'invoker' }, after: null }));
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
