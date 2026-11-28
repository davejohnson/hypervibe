import { createHash } from 'node:crypto';
import { AzureEngineCredentialsSchema } from '../adapters/providers/azure/azure-engine.adapter.js';
import { azureEngineBackend } from '../adapters/providers/azure/tofu/azure-engine.backend.js';
import { AZURE_ROLES, roleAssignmentName } from '../adapters/providers/azure/azure-setup.client.js';
import type { OwnerVault } from '../domain/plan/owner-state.contract.js';
import type { EngineConfiguration } from '../domain/ports/infrastructure-engine.port.js';
import type { CommandContext } from './context.js';
import type { EnginePlanParams } from './cloud-engines.js';
import type { PreparedOwnerVault } from './owner-vault-setup.js';
import { resolveOwnerAuthority } from './owner-vault-access.js';

type Vault = Extract<OwnerVault, { provider: 'azure' }>;
const arm = 'https://management.azure.com';
const keyVaultCryptoUser = '12338af0-0e69-4776-bea7-57ae8d297424'; // Key Vault Crypto User
const deploymentVersion = '2022-09-01';
const groupId = (v: Vault) => '/subscriptions/' + v.subscription + '/resourceGroups/' + v.resourceGroup;
const deploymentId = (v: Vault) => '/subscriptions/' + v.subscription + '/providers/Microsoft.Resources/deployments/' + v.resourceGroup;

/** The native deployment orders the resources and role assignments in a group dedicated to this owner journal. */
export function buildAzureOwnerVault(v: Vault, marker: string, location: string, principal: string): EngineConfiguration {
  const tags = { 'managed-by': 'hypervibe', purpose: 'owner-state', 'owner-scope': marker };
  const storage = 'Microsoft.Storage/storageAccounts';
  const keyVault = 'Microsoft.KeyVault/vaults';
  const resourceId = (type: string, ...names: string[]) => "[resourceId('" + [type,...names].join("', '") + "')]";
  const groupTemplate = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources: [
    { type: storage, apiVersion: '2023-05-01', name: v.storageAccount, location, tags, kind: 'StorageV2', sku: {name: 'Standard_LRS'},
      properties: { allowSharedKeyAccess: false, allowBlobPublicAccess: false, supportsHttpsTrafficOnly: true, minimumTlsVersion: 'TLS1_2' } },
    { type: storage + '/blobServices', apiVersion: '2023-05-01', name: v.storageAccount + '/default',
      dependsOn: [resourceId(storage,v.storageAccount)], properties: { isVersioningEnabled: true } },
    { type: storage + '/blobServices/containers', apiVersion: '2023-05-01', name: v.storageAccount + '/default/' + v.container,
      dependsOn: [resourceId(storage + '/blobServices',v.storageAccount,'default')], properties: { publicAccess: 'None' } },
    { type: keyVault, apiVersion: '2023-07-01', name: v.vault, location, tags, properties: { tenantId: v.tenant,
      sku: { family: 'A', name: 'standard' }, enablePurgeProtection: true, enableRbacAuthorization: true, accessPolicies: [] } },
    { type: keyVault + '/keys', apiVersion: '2023-07-01', name: v.vault + '/' + v.key, dependsOn: [resourceId(keyVault,v.vault)],
      properties: { kty: 'RSA', keySize: 3072, keyOps: ['encrypt','decrypt','wrapKey','unwrapKey'], attributes: { enabled: true } } },
    ...[AZURE_ROLES.storageBlobDataContributor, keyVaultCryptoUser].map(role => ({ type: 'Microsoft.Authorization/roleAssignments', apiVersion: '2022-04-01',
      name: roleAssignmentName(groupId(v), principal, role), properties: { principalId: principal, principalType: 'User',
        roleDefinitionId: '/subscriptions/' + v.subscription + '/providers/Microsoft.Authorization/roleDefinitions/' + role } })),
  ] };
  const subscriptionTemplate = { $schema: 'https://schema.management.azure.com/schemas/2018-05-01/subscriptionDeploymentTemplate.json#', contentVersion: '1.0.0.0', resources: [
    { type: 'Microsoft.Resources/resourceGroups', apiVersion: '2022-09-01', name: v.resourceGroup, location, tags },
    { type: 'Microsoft.Resources/deployments', apiVersion: deploymentVersion, name: 'owner-state', resourceGroup: v.resourceGroup,
      dependsOn: ["[subscriptionResourceId('Microsoft.Resources/resourceGroups', '" + v.resourceGroup + "')]"],
      properties: { mode: 'Incremental', expressionEvaluationOptions: { scope: 'inner' }, template: groupTemplate } },
  ] };
  const path = deploymentId(v);
  return { files: { 'owner.tf.json': { provider: { restapi: [{ uri: arm, write_returns_object: true, create_method: 'PUT' }] },
    resource: { restapi_object: { owner: { path, create_path: path, read_path: path, update_path: path, destroy_path: path,
      query_string: 'api-version=' + deploymentVersion, id_attribute: 'id',
      data: JSON.stringify({ location, properties: { mode: 'Incremental', template: subscriptionTemplate } }), lifecycle: { prevent_destroy: true } } } } } },
    resources: { 'restapi_object.owner': { actionId: 'owner-state:setup-vault', kind: 'storage', name: v.storageAccount, billable: true, dataBearing: true, requiresConfirm: true } } };
}

/** The native template is opaque to the REST provider. Verify the actual request body and destination from the saved plan. */
export function exactAzureOwnerDeployment(raw: unknown, config: EngineConfiguration) {
  const shown = raw as { resource_changes?: Array<{ address: string; change?: { after?: Record<string,unknown> } }> };
  const action = shown?.resource_changes?.find(change => change.address === 'restapi_object.owner')?.change?.after;
  const generated = (config.files['owner.tf.json'] as {resource: {restapi_object: {owner: Record<string,unknown>}}}).resource.restapi_object.owner;
  return !!action && ['path','create_path','read_path','update_path','destroy_path','query_string','id_attribute','data'].every(key => action[key] === generated[key]);
}

export async function locateAzureOwnerVault(v: Vault, token: string, fetcher = fetch): Promise<Vault | 'absent' | 'unknown' | 'pending'> {
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  async function readId(id: string, version: string) {
    const res = await fetcher(arm + id + '?api-version=' + version, { headers, redirect: 'error' });
    const data = await res.json() as { id?: string; error?: { code?: string }; properties?: { provisioningState?: string } };
    if (res.ok && data.id?.toLowerCase() === id.toLowerCase()) return { status: 'present', state: data.properties?.provisioningState };
    if (res.status === 404 && ['ResourceGroupNotFound','DeploymentNotFound','ResourceNotFound'].includes(data.error?.code ?? '')) return {status: 'absent'};
    return {status: 'unknown'};
  }
  async function available(type: string, name: string, version: string) {
    const provider = type.split('/')[0];
    const res = await fetcher(arm + '/subscriptions/' + v.subscription + '/providers/' + provider + '/checkNameAvailability?api-version=' + version,
      { method: 'POST', headers, redirect: 'error', body: JSON.stringify({ name, type }) });
    return res.ok && (await res.json() as { nameAvailable?: boolean }).nameAvailable === true;
  }
  try {
    const [group, deployment] = await Promise.all([readId(groupId(v),'2022-09-01'),readId(deploymentId(v),deploymentVersion)]);
    if (deployment.status === 'present' && ['Accepted','Running','Creating'].includes(deployment.state ?? '')) return 'pending';
    if (group.status === 'present' && deployment.state === 'Succeeded') return v;
    if (group.status !== 'absent' || deployment.status !== 'absent') return 'unknown';
    const names = await Promise.all([available('Microsoft.Storage/storageAccounts',v.storageAccount,'2023-05-01'),
      available('Microsoft.KeyVault/vaults',v.vault,'2023-07-01')]);
    return names.every(Boolean) ? 'absent' : 'unknown';
  } catch { return 'unknown'; }
}

export async function prepareAzureOwnerVault(ctx: CommandContext, params: EnginePlanParams, repository: string, environmentId: string):
Promise<PreparedOwnerVault | { blocked: string }> {
  const saved = ctx.repos.connections.findBestVerifiedMatch('azure', repository);
  if (!saved) return { blocked: 'Connect the Azure subscription for the project first.' };
  const credentials = AzureEngineCredentialsSchema.safeParse(ctx.secretStore.decryptObject(saved.credentialsEncrypted));
  if (!credentials.success) return { blocked: 'Reconnect the Azure project to verify its subscription.' };
  const { subscriptionId: subscription, tenantId: tenant, location } = credentials.data;
  const owner = await resolveOwnerAuthority(ctx, { project: params.project.name, repository,
    target: { provider: 'azure', subscription, tenant, resourceGroup: credentials.data.resourceGroup } });
  if ('blocked' in owner) return owner;
  const marker = createHash('sha256').update(owner.scope.repositoryId + '/' + params.project.name).digest('hex').slice(0,24);
  const suffix = createHash('sha256').update(subscription + '/' + marker).digest('hex');
  const v: Vault = { provider: 'azure', subscription, tenant, resourceGroup: 'hv-owner-' + marker, storageAccount: 'hvowner' + suffix.slice(0,17),
    container: 'owner-state', vault: 'hv-owner-' + suffix.slice(0,15), key: 'owner-state' };
  if (v.resourceGroup.toLowerCase() === credentials.data.resourceGroup.toLowerCase()) return { blocked: 'The Azure owner vault needs its own resource group.' };
  const token = async () => (await owner.azureCredential!.getToken(arm + '/.default'))!.token;
  const configuration = buildAzureOwnerVault(v, marker, location, owner.principalId);
  return { backend: azureOwnerBackend, configuration, verifyPlan: raw => exactAzureOwnerDeployment(raw, configuration),
    environmentId, state: { provider: 'azure', projectId: params.project.id, environmentId: 'owner-' + marker, partition: 'project-shared' },
    repository, ownerId: owner.principalId, label: 'resource group ' + v.resourceGroup + ', versioned Blob storage ' + v.storageAccount +
      ', RSA key in ' + v.vault + ' and private storage and crypto access for signed-in owner ' + owner.principalId + ' in subscription ' + subscription,
    inspect: async () => locateAzureOwnerVault(v, await token()), administrator: async () => {
      const access = await token();
      return { env: { REST_API_BEARER: access }, redact: [access] };
    } };
}

// Registry-verified package hashes. The provider receives the delegated ARM token only in its process environment.
export const azureOwnerBackend = { ...azureEngineBackend, providerRequirements: { restapi: {
  source: 'mastercard/restapi', version: '3.0.0', lockHashes: [
    'zh:bfc20b5fd03cb3243917e8cf360e5208284e757ab82f83c992da471ef16a0eab',
    'h1:y1I3azDHOqRySTyDHsb3Xh1waP/99KfykZRagbRx1qI=',
    'zh:d1f0b981089ad709b73c4f989a9cd9118c4e3cb8fc0a2b303aa4d77cc5102a53',
    'h1:T4ds64vD15cOVjtW5CB7mJDo1dE6hb37Aj+udSFLPNQ=',
    'zh:2d31f322454d271eb328c2d3b3d41f426df98503982788be347799ddf68bf9bf',
    'h1:/R05GM27Lq73Xii6hWsPMIUqfJBV/TB8Bg3ZaI50F8A=',
    'zh:e68b450c66efe55d1132585477fa71207680806edafb3792ca44d9695d0a1d75',
    'h1:Fqxoc6bsydl6iWGx6ZvyqUDdGt7Cb4sW/BSHhBeHGgw=',
    'zh:d1d2363009253cdfe5795a48b6412bff11104fe6a52fb0a57e5a95fc765a161e',
    'h1:ZVdNsQ/oJHuGxFma/EBlYfsae/e/JbcTcyNAbQhhubA=',
  ],
} } };
