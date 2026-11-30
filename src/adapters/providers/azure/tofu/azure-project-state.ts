import type { EngineConfiguration } from '../../../../domain/ports/infrastructure-engine.port.js';
import type { ProjectStore } from '../../../../domain/spec/project-engine-state.js';
import { projectStoreRows, projectStoreTags, requireStoreEvidence } from '../../project-store-evidence.js';
import { ARM, AZURE_SCOPES, azureRest, azureVaultUri, type AzureTokenProvider } from '../azure-ops.client.js';
import { azureStateGroup } from './azure-state-names.js';

type Store = Extract<ProjectStore, { provider: 'azure' }>;
const scope = (store: Store) => '/subscriptions/' + store.subscription + '/resourceGroups/' + azureStateGroup(store.account) + '/providers/';
const accountId = (store: Store) => scope(store) + 'Microsoft.Storage/storageAccounts/' + store.account;
const vaultId = (store: Store) => scope(store) + 'Microsoft.KeyVault/vaults/' + store.vault;

export function azureProjectStoreConfiguration(store: Store, location: string, principal: string): EngineConfiguration {
  const protect = [{ prevent_destroy: true }];
  const tags = { 'managed-by': 'hypervibe', purpose: 'project-engine-state' };
  const placed = { location, resource_group_name: azureStateGroup(store.account) };
  const resource = {
    azurerm_storage_account: { state: { ...placed, name: store.account, account_tier: 'Standard', account_replication_type: 'LRS',
      allow_nested_items_to_be_public: false, shared_access_key_enabled: false, min_tls_version: 'TLS1_2', https_traffic_only_enabled: true,
      blob_properties: [{ versioning_enabled: true }], tags, lifecycle: protect } },
    azurerm_storage_container: { state: { storage_account_id: '${azurerm_storage_account.state.id}', name: 'engine', container_access_type: 'private',
      lifecycle: protect } },
    azurerm_key_vault: { state: { ...placed, name: store.vault, tenant_id: store.tenant, sku_name: 'standard', purge_protection_enabled: true,
      rbac_authorization_enabled: false, access_policy: [{ tenant_id: store.tenant, object_id: principal, application_id: null,
        certificate_permissions: [], secret_permissions: [], storage_permissions: [], key_permissions: ['Create', 'Get', 'GetRotationPolicy', 'Encrypt', 'Decrypt'] }],
      tags, lifecycle: protect } },
    azurerm_key_vault_key: { state: { key_vault_id: '${azurerm_key_vault.state.id}', name: 'engine', key_type: 'RSA', key_size: 3072,
      key_opts: ['encrypt', 'decrypt'], lifecycle: protect } },
  };
  const features = [{ key_vault: [{ recover_soft_deleted_key_vaults: false, recover_soft_deleted_keys: false, purge_soft_delete_on_destroy: false, purge_soft_deleted_keys_on_destroy: false }] }];
  return { files: { 'project-state.tf.json': { provider: { azurerm: [{ subscription_id: store.subscription, tenant_id: store.tenant, features,
    resource_provider_registrations: 'none', storage_use_azuread: true }] }, resource } },
    resources: Object.fromEntries(Object.keys(resource).map(type => [type + '.state', { actionId: 'project-state:setup', kind: 'storage',
      name: store.account, billable: true, dataBearing: true, requiresConfirm: true }])) };
}

export async function inspectAzureStateNames(store: Store, tokens: AzureTokenProvider, creates: string[] = [
  'azurerm_storage_account.state', 'azurerm_key_vault.state',
], nameCheckTokens = tokens): Promise<'absent' | 'present' | 'unknown'> {
  const missing = new Set(creates);
  const missingAccount = missing.delete('azurerm_storage_account.state'), missingVault = missing.delete('azurerm_key_vault.state');
  const resources = [
    ...(missingAccount ? [{ id: accountId(store), provider: 'Microsoft.Storage', kind: 'storageAccounts', name: store.account, api: '2023-05-01' }] : []),
    ...(missingVault ? [{ id: vaultId(store), provider: 'Microsoft.KeyVault', kind: 'vaults', name: store.vault, api: '2023-07-01' }] : []),
  ];
  const absent = async (scope: string, url: string, codes: string[]) => {
    const get = await azureRest(tokens, scope, 'GET', url);
    return get.status === 404 && codes.includes(String((get.body.error as { code?: string } | undefined)?.code));
  };
  try {
    for (const { id, provider, kind, name, api } of resources) {
      const get = await azureRest(tokens, AZURE_SCOPES.arm, 'GET', ARM + id + '?api-version=' + api);
      if (get.status === 200 && sameId(get.body.id, id)) return 'present';
      const code = (get.body.error as { code?: string } | undefined)?.code;
      if (get.status !== 404 || !['ResourceNotFound', 'VaultNotFound', 'StorageAccountNotFound'].includes(code ?? '')) return 'unknown';
      const availability = await azureRest(nameCheckTokens, AZURE_SCOPES.arm, 'POST', `${ARM}/subscriptions/${store.subscription}/providers/${provider}/checkNameAvailability?api-version=${api}`, { name, type: provider + '/' + kind });
      if (availability.status !== 200 || availability.body.nameAvailable !== true) return 'unknown';
    }
    if (missing.delete('azurerm_storage_container.state') && !missingAccount &&
      !await absent(AZURE_SCOPES.arm, ARM + accountId(store) + '/blobServices/default/containers/engine?api-version=2023-05-01', ['ContainerNotFound','ResourceNotFound'])) return 'unknown';
    if (missing.delete('azurerm_key_vault_key.state') && !missingVault) {
      for (const endpoint of ['keys', 'deletedkeys']) {
        if (!await absent(AZURE_SCOPES.vault, azureVaultUri(store.vault) + endpoint + '/engine?api-version=7.4', ['KeyNotFound','DeletedKeyNotFound'])) return 'unknown';
      }
    }
    return missing.size ? 'unknown' : 'absent';
  } catch { return 'unknown'; }
}

const sameId = (value: unknown, expected: string) => typeof value === 'string' && value.toLowerCase() === expected.toLowerCase();

export function azureProjectStoreFromState(store: Store, raw: unknown, principal: string): Store {
  const row = projectStoreRows(raw, 'azurerm', azureProjectStoreConfiguration(store, '', principal));
  const storage = row('azurerm_storage_account.state'), container = row('azurerm_storage_container.state');
  const vault = row('azurerm_key_vault.state'), key = row('azurerm_key_vault_key.state');
  const account = accountId(store), vaultArm = vaultId(store);
  requireStoreEvidence(projectStoreTags(storage.tags) && projectStoreTags(vault.tags) && sameId(storage.id, account) && storage.name === store.account && storage.allow_nested_items_to_be_public === false &&
    storage.shared_access_key_enabled === false && storage.https_traffic_only_enabled === true && Array.isArray(storage.blob_properties) &&
    storage.blob_properties[0]?.versioning_enabled === true && sameId(container.id, account + '/blobServices/default/containers/engine') &&
    sameId(container.storage_account_id, account) && container.container_access_type === 'private');
  const access = Array.isArray(vault.access_policy) && vault.access_policy.length === 1 && vault.access_policy[0];
  const uri = 'https://' + store.vault + '.vault.azure.net/keys/engine/';
  requireStoreEvidence(sameId(vault.id, vaultArm) && sameId(vault.tenant_id, store.tenant) && vault.purge_protection_enabled === true &&
    vault.rbac_authorization_enabled === false && access && sameId(access.tenant_id, store.tenant) && sameId(access.object_id, principal) &&
    Array.isArray(access.key_permissions) && ['Get', 'Encrypt', 'Decrypt'].every(p => access.key_permissions.includes(p)) &&
    sameId(key.key_vault_id, vaultArm) && key.name === 'engine' && key.key_type === 'RSA' && key.key_size === 3072 &&
    Array.isArray(key.key_opts) && key.key_opts.includes('encrypt') && key.key_opts.includes('decrypt') && typeof key.id === 'string' &&
    key.id.startsWith(uri) && /^[a-f0-9]{32}$/i.test(key.id.slice(uri.length)));
  return store;
}
