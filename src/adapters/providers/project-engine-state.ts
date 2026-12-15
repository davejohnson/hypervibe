import { canonicalJsonSha256 } from '../../lib/canonical-json.js';
import { engineStateKey, type EngineStateIdentity, type ProjectEngineState, type EngineAuthentication } from '../../domain/ports/infrastructure-engine.port.js';
import type { Environment } from '../../domain/entities/environment.entity.js';
import { projectStateBindingSchema, stateRepository, type ProjectStateBinding, type ProjectStore } from '../../domain/spec/project-engine-state.js';
import { azureStateGroup, azureProjectStateNames, isAzureDomainStateId } from './azure/tofu/azure-state-names.js';
import { azureVaultUri } from './azure/azure-ops.client.js';

export function projectStateConfiguration(store: ProjectStore, identity: EngineStateIdentity): ProjectEngineState {
  if (store.provider !== identity.provider) throw new Error('The project state store belongs to a different cloud.');
  return projectStateConfigurationAt(store, identity);
}

/** The same store and key for state that is not the cloud's own, such as the DNS records of a moved address. Its path keeps that state's own provider name. */
export function projectStateConfigurationAt(store: ProjectStore, identity: EngineStateIdentity): ProjectEngineState {
  const prefix = 'hypervibe/v1/' + engineStateKey(identity);
  let backend: ProjectEngineState['backend'];
  let kind: string;
  let fields: Record<string, unknown>;
  switch (store.provider) {
    case 'gcp':
      backend = { gcs: { bucket: store.bucket, prefix } };
      kind = 'gcp_kms';
      fields = { kms_encryption_key: `projects/${store.project}/locations/${store.region}/keyRings/${store.bucket}/cryptoKeys/engine`, key_length: 32 };
      break;
    case 'aws':
      if (!store.key.startsWith(`arn:aws:kms:${store.region}:${store.account}:key/`)) throw new Error('The AWS state key belongs to a different account or region.');
      backend = { s3: { bucket: store.bucket, key: prefix + '.tfstate', region: store.region, allowed_account_ids: [store.account], use_lockfile: true, encrypt: true } };
      kind = 'aws_kms';
      fields = { kms_key_id: store.key, key_spec: 'AES_256', region: store.region };
      break;
    case 'azure':
      backend = { azurerm: { storage_account_name: store.account, container_name: 'engine', key: prefix + '.tfstate', resource_group_name: azureStateGroup(store.account),
        tenant_id: store.tenant, subscription_id: store.subscription, use_azuread_auth: true } };
      kind = 'azure_vault';
      fields = { vault_uri: azureVaultUri(store.vault).replace(/\/$/, ''), vault_key_name: 'engine', key_length: 32 };
      break;
  }
  const encryption = [
    `key_provider "${kind}" "project" {`, ...Object.entries(fields).map(([key, value]) => `  ${key} = ${JSON.stringify(value)}`), '}',
    `method "aes_gcm" "project" { keys = key_provider.${kind}.project }`,
    'state {', '  method = method.aes_gcm.project', '  enforced = true', '}',
    'plan {', '  method = method.aes_gcm.project', '  enforced = true', '}',
  ].join('\n');
  return { backend, encryption };
}

export type ProjectCloudScope =
  | { provider: 'gcp'; project: string; region: string }
  | { provider: 'aws'; account: string; region: string }
  | { provider: 'azure'; tenant: string; subscription: string; resourceGroup: string };

/** Resolve only the store the verified connection and repository can own. The
 * spec selects project management; neither a backend URL nor credentials can
 * be supplied by a repository file. */
export function isEnvironmentBackupPartition(identity: EngineStateIdentity, binding: ProjectStateBinding) {
  const prefix = binding.environment + '-bk-';
  return ['aws', 'azure'].includes(identity.provider) && identity.provider === binding.store.provider && identity.projectId === binding.project &&
    identity.partition === 'environment' && identity.environmentId.startsWith(prefix) && /^[a-f0-9]{20}$/.test(identity.environmentId.slice(prefix.length));
}

export function isAzureDomainPartition(identity: EngineStateIdentity, binding: ProjectStateBinding) {
  return identity.provider === 'azure' && binding.store.provider === 'azure' && identity.projectId === binding.project
    && identity.partition === 'environment' && isAzureDomainStateId(binding.environment, identity.environmentId);
}

/** Enroll a dedicated Aurora server added after the environment already adopted project state. */
export function isDedicatedAwsDatabasePartition(identity: EngineStateIdentity, binding: ProjectStateBinding) {
  return identity.provider === 'aws' && binding.store.provider === 'aws' && identity.projectId === binding.project &&
    identity.partition === 'project-shared' && identity.environmentId === binding.environment;
}

export function withProjectState(auth: EngineAuthentication,
  environment: Pick<Environment, 'id' | 'projectId' | 'platformBindings'>, repository: string | null,
  scope: ProjectCloudScope, projectName: string,
  afterWrite?: (state: EngineStateIdentity, lineage: string) => void): EngineAuthentication {
  if (environment.platformBindings?.projectState === undefined) return auth;
  const binding = projectStateBindingSchema.parse(environment.platformBindings.projectState);
  if (binding.project !== environment.projectId || binding.environment !== environment.id || stateRepository(binding, environment.platformBindings) !== repository?.toLowerCase()
    || Object.entries(scope).some(([key, value]) => (binding.store as Record<string, unknown>)[key] !== value)) {
    throw new Error('The project state reference does not match this repository and cloud connection.');
  }
  const store = binding.store;
  let matchesName: boolean;
  if (store.provider === 'azure') {
    const expected = azureProjectStateNames(binding.repository, projectName, store.subscription, store.tenant, store.resourceGroup);
    matchesName = store.account === expected.account && store.vault === expected.vault;
  } else {
    const account = store.provider === 'gcp' ? store.project : store.account;
    const suffix = canonicalJsonSha256([binding.repository, projectName, account, store.region]);
    matchesName = store.bucket === 'hv-state-' + suffix.slice(0, 24);
  }
  if (!matchesName) throw new Error('The repository named a different project state store.');
  return { ...auth, afterProjectStateWrite: afterWrite, projectState: identity => {
    if (identity.provider !== scope.provider || identity.projectId !== binding.project) throw new Error('The project state belongs to another cloud target.');
    const partition = binding.partitions.find(p => p.partition === identity.partition && p.environmentId === identity.environmentId);
    // Identity bootstrap and other separately owned programs retain their original private state.
    if (!partition && !isEnvironmentBackupPartition(identity, binding) && !isAzureDomainPartition(identity, binding) && !isDedicatedAwsDatabasePartition(identity, binding)) {
      if (identity.environmentId === binding.environment || identity.environmentId === binding.environment + '-build' ||
        identity.partition === 'project-shared' && /^(?:shared-|image-repository-|image_repository_)/.test(identity.environmentId)) {
        throw new Error('The committed binding is missing the state partition for this cloud operation.');
      }
      return undefined;
    }
    if (binding.stage !== 'active') throw new Error('Finish the reviewed project state transfer before changing the environment.');
    return { ...projectStateConfiguration(binding.store, identity), ...(partition?.lineage ? { lineage: partition.lineage } : {}) };
  } };
}
