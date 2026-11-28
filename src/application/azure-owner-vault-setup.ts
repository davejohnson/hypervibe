import { azureOwnerVaultLocation, ownerVaultMarker } from './owner-vault-locations.js';
import { AzureEngineCredentialsSchema } from '../adapters/providers/azure/azure-engine.adapter.js';
import { AZURE_SCOPES } from '../adapters/providers/azure/azure-ops.client.js';
import { azureOwnerBackend, buildAzureOwnerVault, exactAzureOwnerDeployment, locateAzureOwnerVault } from '../adapters/providers/azure/tofu/azure-owner-vault.js';
import type { CommandContext } from './context.js';
import type { EnginePlanParams } from './cloud-engines.js';
import type { PreparedOwnerVault } from './owner-vault-setup.js';
import { resolveOwnerAuthority } from './owner-vault-access.js';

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
  const marker = ownerVaultMarker(owner.scope.repositoryId, params.project.name);
  const v = azureOwnerVaultLocation(subscription, tenant, marker);
  if (v.resourceGroup.toLowerCase() === credentials.data.resourceGroup.toLowerCase()) return { blocked: 'The Azure owner vault needs its own resource group.' };
  const token = async () => (await owner.azureCredential!.getToken(AZURE_SCOPES.arm))!.token;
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
