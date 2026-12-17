import { cloudBucketBackupNames } from './aws-azure-bucket-backups.js';
import { canonicalJsonSha256 } from '../lib/canonical-json.js';
import { SignInWaitingError } from '../lib/operator-login.js';
import { AzureTokens } from '../adapters/providers/azure/azure-ops.client.js';
import { azureProjectStateNames } from '../adapters/providers/azure/tofu/azure-state-names.js';
import { azureEngineBackend, azureStateAccess } from '../adapters/providers/azure/tofu/azure-engine.backend.js';
import { azureProjectStoreConfiguration, azureProjectStoreFromState, inspectAzureStateNames } from '../adapters/providers/azure/tofu/azure-project-state.js';
import { azureDomainPartitions } from './azure-domain.js';
import { resolveAzureInfrastructureContext } from './infrastructure-engine-azure.js';
import { ARM_SCOPE, azureTokenFor, signInToAzure } from './azure-sign-in.js';
import type { PrepareProjectState } from './project-management-state.js';

export const prepareAzureProjectState: PrepareProjectState = async (ctx, params, repository) => {
  const context = await resolveAzureInfrastructureContext(ctx, params.project, params.environmentName);
  if ('blocked' in context) return context;
  const { subscriptionId: subscription, tenantId: tenant, resourceGroup, location } = context.connection;
  const { account, vault, group } = azureProjectStateNames(repository, params.project.name, subscription, tenant, resourceGroup);
  let access;
  try { access = azureStateAccess(context.connection, group); }
  catch (error) { return { blocked: (error as Error).message }; }
  const tokens = new AzureTokens({ ...access, tenantId: tenant });
  const store = { provider: 'azure' as const, subscription, tenant, resourceGroup, account, vault };
  const auth = { ...context.auth, projectState: undefined };
  return { environment: context.environment, backend: azureEngineBackend, auth, partitions: [context.state, context.buildState, context.shared.state,
      ...azureDomainPartitions(context, params.spec.environments[params.environmentName]!),
      ...Object.entries(params.spec.environments[params.environmentName]?.storage ?? {}).filter(([, storage]) => storage.automatedBackups)
        .map(([name]) => cloudBucketBackupNames(context.state, name, context.prefix).state)],
    retirementScope: { provider: 'azure', subscriptionId: subscription, resourceGroup, prefix: context.prefix },
    configuration: azureProjectStoreConfiguration(store, location, access.principalId),
    label: `Azure Blob Storage account ${store.account}, container engine and Key Vault ${store.vault} in subscription ${subscription}, group ${group}`,
    available: async (_admin, creates) => {
      const availability = await inspectAzureStateNames(store, tokens, creates);
      if (availability !== 'unknown' || !creates.some(address => address === 'azurerm_storage_account.state' || address === 'azurerm_key_vault.state')) return availability;
      // Global account/vault availability is subscription scoped. The normal
      // deployment identity is limited to its resource group.
      const login = await signInToAzure({ context: { project: params.project.name, repository,
        purpose: 'check the two proposed storage and key vault names in your Azure subscription' } });
      if (login.status === 'waiting') {
        const message = login.message.includes(login.url)
          ? `Finish Azure administrator sign-in: ${login.message}`
          : `Finish Azure administrator sign-in at ${login.url}`;
        throw new SignInWaitingError(
          { provider: 'azure', url: login.url, project: params.project.name, ...(login.account ? { account: login.account } : {}) },
          message,
        );
      }
      if (login.status !== 'signed_in') throw new Error(login.message);
      return inspectAzureStateNames(store, tokens, creates, { get: () => login.session.tenantId === tenant ? Promise.resolve(login.session.accessToken) : azureTokenFor(login.session, { tenantId: tenant, scope: ARM_SCOPE }), fetchImpl: fetch });
    }, administrator: async () => ({ env: { ...auth.env, ARM_CLIENT_ID: access.clientId, ARM_CLIENT_SECRET: access.clientSecret }, redact: auth.redact }),
    storeFromState: raw => azureProjectStoreFromState(store, raw, access.principalId), accepts: s => canonicalJsonSha256(s) === canonicalJsonSha256(store) };
};
