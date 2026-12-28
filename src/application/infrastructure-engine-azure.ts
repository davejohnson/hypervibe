import { RejectedCloudCredential } from '../domain/errors/rejected-cloud-credential.js';
import { applyDatabaseAliasImports, databaseAliasImportReview, databaseAliasProblems, retainedAliasConflict, reviewedDatabaseAliasesMatch } from './engine-database-alias-imports.js';
import { cloudDomainProblem, planCloudDomainRemoval } from './cloud-domain.js';
import { applyAzureDomain, azureDomainBindings, planAzureDomain, type AzureDomainBinding, type AzureDomainReview } from './azure-domain.js';
import type { CloudDomainObservation } from './cloud-domain.js';
export { observeAzureEngineDomain } from './azure-domain.js';
import { HvError } from './results.js';
import { ProjectSpecRepository } from '../adapters/db/repositories/spec.repository.js';
import { workloadNameProblems } from '../domain/services/resource-names.js';
import { createHash } from 'node:crypto';
import { reviewAzureSharedMonitoring } from '../adapters/providers/azure/tofu/azure-monitoring.config.js';
import type { PlanNotice } from '../domain/plan/plan-notices.js';
import { runtimeMonitoringCoverageNotice } from '../domain/plan/runtime-monitoring-coverage.js';
import { newWorkloadImageNote } from '../domain/plan/new-workload-image-note.js';
import { monitorsEnvironment } from '../domain/spec/runtime-observation.js';
import { azureDatabaseCost, azureNetworkMonthlyUsd, continuousWorkerWarnings } from './environment-costs.js';
import { reviewSharedDatabasePlacements } from './new-database-settings.js';
import { clearEngineCiBinding, recordEngineCiBindings } from './engine-ci-bindings.js';
import { recordEngineWorkloadBindings } from './engine-workload-bindings.js';
import { observeAzureManualIdentity } from '../adapters/providers/azure/azure-release-observation.js';
import { projectAzureSharedApps, projectAzureWorkloadBindings } from '../adapters/providers/azure/azure-diagnostics.client.js';
import { azureProjectEnvironments, commonEngineProblems } from '../domain/services/infrastructure-engine-selection.js';
import { azureWorkloadSize, reviewRegions } from '../domain/services/scaling-availability.service.js';
import { residencyWarnings } from './data-residency.js';
import { isQueueOnDemandWorker, workerWakeEnvNames } from '../domain/spec/worker-mode.js';
import { secretServiceScopeProblems } from '../domain/services/secret-service-scope.js';
import { resolveEnvironmentWorkloadAccess } from '../domain/services/workload-access.js';
import { federatedRuntimeEnvVarsForService } from '../domain/services/workload-identity-federation.js';
import { afterWorkloads, managedRuntimeKeys, preflightKeyRetirements, retireRuntimeKey, forgetTornDownEnvironment, teardownSpecBlocker, lastEnvironmentRemovalHint, openTofuEngine, planEngineSecrets, recordEnginePlan, removeProjectCall, retainedFileBackupWarning } from './engine-shared.js';
import crypto from 'crypto';
import { recordProjectStateLineage } from './project-management-state.js';
import { withProjectState } from '../adapters/providers/project-engine-state.js';
import { ARM, AZURE_SCOPES, azureEntraOidcIssuer, azureRest, azureVaultUri } from '../adapters/providers/azure/azure-ops.client.js';
import { AzureResourceManagerClient } from '../adapters/providers/azure/azure-resource-manager.client.js';
import { azureSelectedBuildRegistry, projectAzureCiRegistry, type AzureBuildRegistry } from '../adapters/providers/azure/azure-ci-registry.js';
import { AZURE_IMAGE_REPOSITORY, inspectAzureWorkloadImage } from '../adapters/providers/azure/azure-release.client.js';
export { AZURE_IMAGE_REPOSITORY } from '../adapters/providers/azure/azure-release.client.js';
import { AzureEngineCredentialsSchema, type AzureEngineCredentials } from '../adapters/providers/azure/azure-engine.adapter.js';
import { azureEngineAuthentication, azureEngineBackend } from '../adapters/providers/azure/tofu/azure-engine.backend.js';
import {
  WAKER_SECRET_KEY, azureAppsEnvironmentName, azureCiReleaseKey, azureWorkloadAlertName, azureKey, azureProjectVaultName, azureSharedNames, azureStorageAccountName, azureVaultSecretName, buildAzureEnvironmentConfiguration,
  buildAzureSharedConfiguration, buildAzureBuildConfiguration, type AzureEngineInput, type AzureSharedInput,
} from '../adapters/providers/azure/tofu/azure-engine.config.js';
import { ConnectionRepository } from '../adapters/db/repositories/connection.repository.js';
import { redactEngineOutput } from '../adapters/engine/opentofu/runner.js';
import { actionCreates } from '../adapters/engine/opentofu/plan-mapping.js';
import { getSecretStore } from '../adapters/secrets/secret-store.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import type { Project } from '../domain/entities/project.entity.js';
import type { EngineApplyOutcome, EnginePlanParams, ReviewedEngineApply } from './cloud-engines.js';
import { ConvergeExecutor, type ActionResult, type PlanRunDocument } from '../domain/plan/converge.executor.js';
import { strictHealthCheck } from '../domain/services/release-health.js';
import type { EngineWorkloadBinding } from '../domain/ports/workload-diagnostics.port.js';
import type { PlanAction } from '../domain/plan/plan.types.js';
import { engineSegmentOf, type EngineAuthentication, type EngineStateIdentity } from '../domain/ports/infrastructure-engine.port.js';
import type { EnvironmentSpec, ProjectSpec } from '../domain/spec/spec.schema.js';
import { azureDatabaseServerSettings, boundDatabasePlacement, effectiveDatabasePlacement, newServerVersionProblem, unrecordedAwsAzureMajor, unrecordedVersionNote } from '../domain/spec/database-defaults.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import { parseGitHubRepoFromRemote } from '../lib/git-remote.js';
import {
  AzureTokens, azureDatabaseNames, azureKeyVaultSecretStore, deleteFailedAppEnvironment, emptyContainer, environmentDatabaseDrop, environmentDatabaseSetup, observeAzureScheduledRemoval, observeFailedAppEnvironment, purgeVaultSecrets, recoverAzureScheduledRemoval, runAzureSetupSql, taggedResources,
} from '../adapters/providers/azure/azure-ops.client.js';
import { azureCiSetupReady, azureMonitoringSetupReady, azureDeployAppName } from '../adapters/providers/azure/azure-setup.client.js';
import type { CommandContext } from './context.js';
import { engineCiIntent } from '../domain/spec/engine-ci.js';
import type { EngineSecretStore } from './engine-secrets.js';
import { withRuntimeInspection, engineOutsideKeys, isBuildTokenKey, optionalOutsideKeys } from './engine-secrets.js';
import { ENGINE_DATABASE_URL_KEY, engineSecretKeys, type InfrastructurePlanResult } from './infrastructure-engine.js';
import { localRepositoryFor } from './local-repository.js';

/**
 * The OpenTofu lifecycle for Azure environments: spec → configuration (a shared
 * state for the private network, app environment, server and registry; an
 * environment state for the rest), Hypervibe-owned secrets in the project Key
 * Vault, the app's database login over verified TLS with an Entra token while the
 * server is briefly open to this computer only, the first image built inside the same apply,
 * and the same reviewed-plan executor as GCP and AWS. See docs/opentofu-engine-azure.md.
 */
export const AZURE_SECRET_OPERATION = 'azureSecretEnsure';
export const AZURE_DATABASE_LOGIN_OPERATION = 'azureDatabaseLoginEnsure';
export const AZURE_IMAGE_BUILD_OPERATION = 'azureImageBuild';
export const AZURE_STORAGE_EMPTY_OPERATION = 'azureStorageEmpty';
export const AZURE_DATABASE_DROP_OPERATION = 'azureDatabaseDrop';
export const AZURE_TEARDOWN_CLEANUP_OPERATION = 'azureTeardownCleanup';
export const AZURE_SCHEDULED_TEARDOWN_OPERATION = 'azureScheduledTeardown';
export const AZURE_FAILED_ENVIRONMENT_OPERATION = 'azureFailedAppEnvironment';

export interface AzureEngineBinding {
  domain?: AzureDomainBinding;
  domains?: Record<string, AzureDomainBinding>;
  databasePlacement?: 'app' | 'dedicated';
  database?: import('../domain/services/engine-database-access.service.js').AzureDatabaseBinding;
  kind?: 'opentofu';
  /** Image for new workloads: the bootstrap build or the last complete release. Older bindings can contain just a build. */
  image?: string;
  imageCommit?: string;
  imageEvidence?: 'bootstrap' | 'release' | 'unverified';
  /** Last verified HTTP release per web service. Current routing requires a fresh Azure read. */
  verifiedWebReleases?: Record<string, import('../adapters/providers/azure/azure-release.client.js').AzureServingRevision & { commit: string }>;
  /** Persisted from exact build state; retained on switch back to manual deploys. */
  buildRegistry?: AzureBuildRegistry;
  /** The app's database login exists and DATABASE_URL is in Key Vault. */
  databaseLoginAt?: string;
  /** The read-only login on-demand workers count pending work with exists. */
  wakerLoginAt?: string;
  tornDownAt?: string;
  scheduledTeardownPending?: string;
  /** 2: long names end in a distinguishing mark. Absent on environments made before that. */
  naming?: 2;
}

export function azureBinding(environment: Pick<Environment, 'platformBindings'>): AzureEngineBinding {
  return ((environment.platformBindings as { azure?: AzureEngineBinding } | undefined)?.azure) ?? {};
}

const azureSlug = (value: string) => value.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-');
/** A name that fits `limit`. One that had to be cut ends in a mark of the whole name, so two long names never become one. */
function azureFitted(full: string, limit: number, legacy: boolean): string {
  const slug = azureSlug(full);
  const cut = slug.slice(0, limit).replace(/-+$/, '');
  if (legacy || slug.length <= limit) return cut;
  return `${slug.slice(0, limit - 7).replace(/-+$/, '')}-${createHash('sha256').update(full).digest('hex').slice(0, 6)}`;
}

/**
 * Environments made before long names got a distinguishing mark keep their plain cut names: renaming would replace their resources.
 * A new environment records `naming: 2` with the first thing saved about it.
 */
export function azureLegacyNames(environment: Pick<Environment, 'platformBindings'>): boolean {
  const binding = azureBinding(environment);
  return Object.keys(binding).length > 0 && binding.naming !== 2;
}

/** The binding to build a save from; it carries the naming of a new environment. */
export function azureBindingToSave(environment: Pick<Environment, 'platformBindings'>): AzureEngineBinding {
  return { ...azureBinding(environment), ...(azureLegacyNames(environment) ? {} : { naming: 2 as const }) };
}

/** Container App names allow 32 characters; the prefix keeps environments apart. */
export function azurePrefix(project: string, environmentName: string, legacy = false): string {
  return azureFitted(`hv-${project}-${environmentName}`, 20, legacy);
}

export function azureResourceName(prefix: string, service: string, legacy = false): string {
  return azureFitted(`${prefix}-${service}`, 32, legacy);
}

export function azureContainerName(storage: string): string {
  return storage.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').padEnd(3, '0').slice(0, 63);
}

export { azureProjectEnvironments };

/** Desired state the Azure engine cannot build yet; listed problems block planning instead of being ignored. */
/**
 * Secrets limited to named services in this environment: variable name → those services. On Azure each named
 * service runs as its own identity and no other workload's identity can read the secret.
 */
export function azureSecretServices(spec: ProjectSpec, environmentName: string): Record<string, string[]> {
  const access = resolveEnvironmentWorkloadAccess(spec, environmentName);
  return Object.fromEntries(
    Object.keys(access.scopedStoredSecrets).map((key) => [key, [...(access.secretReaders[key] ?? [])]] as const)
  );
}

/** Services that need their own Azure managed identity for service-scoped federated OIDC credentials. */
export function azureFederatedIsolatedServices(spec: ProjectSpec, environmentName: string): string[] {
  const access = resolveEnvironmentWorkloadAccess(spec, environmentName);
  return access.dedicatedWorkloads.filter((service) => {
    const identity = access.workloads[service]?.identity;
    return identity?.kind === 'dedicated' && identity.reasons.includes('federated-credential');
  });
}

/** Limited secrets Azure cannot isolate: they are refused, never accepted with a weaker guarantee. */
function azureSecretScopeProblems(spec: ProjectSpec, environmentName: string): string[] {
  return Object.keys(azureSecretServices(spec, environmentName)).flatMap((key) => {
    if (isBuildTokenKey(key)) return [`Secret ${key} is a package token: on Azure only image builds read it and no service receives it, so it cannot be limited to named services. Remove "services" from the secret.`];
    if (key === WAKER_SECRET_KEY) return [`Secret ${key} is the read-only login Hypervibe creates for on-demand workers' scale rules; it cannot be limited to named services. Remove "services" from the secret.`];
    return [];
  });
}

type AzureBindings = Record<string, AzureEngineBinding | undefined>;

function azureProjectBindings(ctx: CommandContext, projectId: string): AzureBindings {
  return Object.fromEntries(ctx.repos.environments.findByProjectId(projectId).flatMap(environment => {
    const binding = azureBinding(environment);
    if (binding.tornDownAt && !binding.kind) return [];
    if (Object.keys(binding).length) return [[environment.name, binding]];
    const state = environment.platformBindings.projectState as { store?: { provider?: string }; partitions?: Array<{ environmentId: string; lineage?: string }> } | undefined;
    const retainedState = state?.store?.provider === 'azure' && state.partitions?.some(partition => partition.lineage &&
      (partition.environmentId === environment.id || partition.environmentId === environment.id + '-build'));
    return retainedState ? [[environment.name, {}]] : [];
  }));
}

export function azureVaultScopeProblem(spec: ProjectSpec, selected: string): string | undefined {
  const prefix = azureVaultSecretName(selected, 'x');
  const other = azureProjectEnvironments(spec).find(name => name !== selected && azureVaultSecretName(name, 'x') === prefix);
  if (other) return `Azure Key Vault would use the same secret prefix for ${selected} and ${other}. Give the new environment a distinct label before collecting secrets or planning resources.`;
}

/** Names identify resources. Azure's normalization must never give two environments the same vault prefix or SQL login. */
function azureOwnershipProblems(spec: ProjectSpec, selected: string, bindings: AzureBindings): string[] {
  const members = azureProjectEnvironments(spec);
  const blockers: string[] = [];
  for (const [name, binding] of Object.entries(bindings)) {
    if (!members.includes(name)) {
      blockers.push(`Azure resources are still recorded for ${name}. Restore its Azure environment declaration before changing this project's shared resources.`);
    } else if (boundDatabasePlacement('azure', binding) && !spec.environments[name]!.database) {
      blockers.push(`Azure PostgreSQL is still recorded for ${name}. Restore its database declaration before changing this project's shared resources.`);
    }
  }
  const vaultProblem = azureVaultScopeProblem(spec, selected);
  if (vaultProblem) blockers.push(vaultProblem);
  const selectedDatabase = bindings[selected]?.database?.name ?? azureDatabaseNames(selected).database;
  const sharedTenants = azureSharedTenants(spec, members, bindings);
  for (const name of members.filter(member => member !== selected)) {
    if (sharedTenants.includes(selected) && sharedTenants.includes(name) &&
      (bindings[name]?.database?.name ?? azureDatabaseNames(name).database) === selectedDatabase) {
      blockers.push(`Azure PostgreSQL would use the same shared database and login for ${selected} and ${name}. Restore the correct tenant declarations before continuing.`);
    }
  }
  return blockers;
}

function azureSharedTenants(spec: ProjectSpec, names: string[], bindings: AzureBindings): string[] {
  return names.filter(name => {
    const environment = spec.environments[name]!;
    return environment.database && effectiveDatabasePlacement(environment, bindings[name]) === 'app';
  });
}

export function azureEngineProblems(spec: ProjectSpec, environmentName: string, bindings: AzureBindings = {}): string[] {
  const environment = spec.environments[environmentName]!;
  const problems: string[] = [...azureOwnershipProblems(spec, environmentName, bindings), ...commonEngineProblems(environment), ...secretServiceScopeProblems(spec, environmentName), ...azureSecretScopeProblems(spec, environmentName)];
  if (environment.database && environment.database.provider !== 'azure-postgres') problems.push('The Azure engine manages databases only with provider "azure-postgres".');
  if (effectiveDatabasePlacement(environment, bindings[environmentName]) === 'dedicated' && environment.database?.resilience?.availability === 'regional') {
    const skuName = azureDatabaseServerSettings(environment)?.skuName ?? 'B_Standard_B1ms';
    if (skuName.startsWith('B_')) {
      problems.push(`Azure PostgreSQL Flexible Server regional (ZoneRedundant) high availability requires a General Purpose (GP_*) or Memory Optimized (MO_*) SKU; Burstable SKU "${skuName}" does not support ZoneRedundant HA. Set database.server.skuName (for example "GP_Standard_D2ds_v4").`);
    }
  }
  const tenantVersions = azureSharedTenants(spec, azureProjectEnvironments(spec), bindings).map((name): [string, number | undefined] => [name, spec.environments[name]!.database!.version]);
  const versions = new Set(tenantVersions.map(([, version]) => version ?? unrecordedAwsAzureMajor));
  if (versions.size > 1) {
    problems.push(`Databases on the shared PostgreSQL server need one version; the spec asks for ${[...versions].sort().join(' and ')}.${unrecordedVersionNote(tenantVersions)}`);
  }
  if (environment.cache) problems.push('Redis caches are not available on the Azure engine yet.');
  if (Object.keys(environment.queues ?? {}).length) problems.push('Queues are not available on the Azure engine yet.');
  const domainProblem = cloudDomainProblem(environment);
  if (domainProblem) problems.push(domainProblem);
  const wakeReserved = workerWakeEnvNames(environment);
  for (const [name, service] of Object.entries(environment.services)) {
    if (service.databaseEnvAliases) {
      const reserved = ['PORT', 'AZURE_CLIENT_ID', 'IDENTITY_ENDPOINT', 'IDENTITY_HEADER', WAKER_SECRET_KEY, ...wakeReserved,
        ...(service.workloadKind === 'cron' ? ['CONTAINER_APP_JOB_NAME', 'CONTAINER_APP_JOB_EXECUTION_NAME'] :
          ['CONTAINER_APP_NAME', 'CONTAINER_APP_REVISION', 'CONTAINER_APP_HOSTNAME', 'CONTAINER_APP_ENV_DNS_SUFFIX', 'CONTAINER_APP_PORT', 'CONTAINER_APP_REPLICA_NAME'])];
      if (Object.values(environment.storage ?? {}).some(storage => storage.injectInto.includes(name))) {
        reserved.push('OBJECT_STORAGE_PROVIDER', 'OBJECT_STORAGE_BUCKET', 'AZURE_STORAGE_ACCOUNT_NAME', 'AZURE_STORAGE_CONTAINER_NAME', 'AZURE_STORAGE_BLOB_ENDPOINT');
      }
      problems.push(...databaseAliasProblems(spec, environmentName, name, reserved));
    }
    const { cpu, memory } = azureWorkloadSize(service);
    if (cpu < 0.25 || cpu > 4 || !Number.isInteger(cpu * 4) || memory !== cpu * 2) {
      problems.push(`Service ${name}: Azure Consumption requires 0.5 GiB per 0.25 vCPU, from 0.25 to 4 vCPU.`);
    }
    if (service.onDemand && !environment.database) problems.push(`${name} starts on demand, which counts pending work in the database; add a database.`);
    if (service.workloadKind === 'cron' && service.timeZone && service.timeZone !== 'UTC') {
      problems.push(`${name}: Container Apps Jobs run schedules in UTC; write the schedule in UTC and remove timeZone.`);
    }
    if (service.maxInstances !== undefined && service.maxInstances > 300) {
      problems.push(`Service ${name}: Azure Container Apps Consumption supports at most 300 replicas (maxInstances: ${service.maxInstances}).`);
    }
    if (service.workloadKind === 'worker' && !service.onDemand && !isQueueOnDemandWorker(service) && service.maxInstances !== undefined) {
      problems.push(`Service ${name}: continuous Azure Container Apps workers have no autoscaling trigger and do not support maxInstances. Use minInstances for fixed continuous replica count or mode="on-demand" for autoscaling.`);
    }
  }
  for (const setting of ['versioning', 'browserUploads'] as const) {
    if (new Set(Object.values(environment.storage ?? {}).map(storage => Boolean(storage[setting]))).size > 1) {
      problems.push(`Azure containers in this environment share one storage account. Choose the same ${setting} setting for each container.`);
    }
  }
  for (const [name, storage] of Object.entries(environment.storage ?? {})) {
    if (storage.provider !== 'azureblob') problems.push(`Storage ${name}: the Azure engine manages containers only with provider "azureblob".`);
    if (storage.access === 's3') problems.push(`Storage ${name}: Azure Blob Storage has no S3-compatible API; use the Azure SDK (access "native").`);
  }
  return problems;
}

async function azureSetupBlock(check: Promise<boolean>, setupMessage: string): Promise<string | undefined> {
  try { return await check ? undefined : setupMessage; }
  catch (error) { return RejectedCloudCredential.reason(error, setupMessage); }
}

export function resolveAzureConnection(project: Project): { connection: AzureEngineCredentials; onCredentialRejected: () => boolean; tokens: AzureTokens } | { blocked: string } {
  const scope = parseGitHubRepoFromRemote(project.gitRemoteUrl ?? undefined) ?? project.name;
  const connections = new ConnectionRepository();
  const stored = connections.findBestVerifiedMatch('azure', scope);
  if (!stored) return { blocked: 'This project has no Azure access yet. Run hv_connections provider="azure" action="connect" (one sign-in).' };
  const parsed = AzureEngineCredentialsSchema.safeParse(getSecretStore().decryptObject(stored.credentialsEncrypted));
  if (!parsed.success) return { blocked: 'The Azure connection is not Hypervibe\'s deploy access. Run hv_connections provider="azure" action="connect" again.' };
  if (Date.parse(parsed.data.clientSecretExpiresAt) <= Date.now()) return { blocked: 'Hypervibe\'s Azure client secret has expired. Run hv_connections provider="azure" action="connect" again (one sign-in).' };
  const onCredentialRejected = connections.onCredentialRejected(stored);
  return { connection: parsed.data, onCredentialRejected, tokens: new AzureTokens(parsed.data, fetch, onCredentialRejected) };
}

export interface AzureEngineContext {
  project: Project;
  environmentName: string;
  connection: AzureEngineCredentials;
  auth: EngineAuthentication;
  tokens: AzureTokens;
  environment: Environment;
  prefix: string;
  /** Names are cut plainly, as this environment was created with. */
  legacyNames: boolean;
  state: EngineStateIdentity;
  buildState: EngineStateIdentity;
  shared: { label: string; prefix: string; state: EngineStateIdentity; registryId: string; registryLoginServer: string; appsEnvironmentId: string; networkId: string; serverId: string; serverName: string; databaseHost: string };
  vault: { name: string; id: string; uri: string };
}

/** Pure: names, ids and states of one environment and the shared group it belongs to. */
export function azureEngineLayout(project: Pick<Project, 'id' | 'name'>, environmentName: string, environmentId: string, connection: Pick<AzureEngineCredentials, 'subscriptionId' | 'resourceGroup'>, legacyNames = false) {
  const group = `/subscriptions/${connection.subscriptionId}/resourceGroups/${connection.resourceGroup}`;
  // This established project state, tag and prefix own the shared network, registry and DNS.
  const label = 'testing';
  const sharedPrefix = azurePrefix(project.name, 'shared', true);
  const names = azureSharedNames({ subscriptionId: connection.subscriptionId, prefix: sharedPrefix, label });
  const vaultName = azureProjectVaultName(connection.subscriptionId, project.name);
  return {
    legacyNames, prefix: azurePrefix(project.name, environmentName, legacyNames),
    state: { provider: 'azure', projectId: project.id, environmentId, partition: 'environment' } as EngineStateIdentity,
    buildState: { provider: 'azure', projectId: project.id, environmentId: `${environmentId}-build`, partition: 'environment' } as EngineStateIdentity,
    shared: {
      label, prefix: sharedPrefix,
      state: { provider: 'azure', projectId: project.id, environmentId: `shared-${label}`.slice(0, 120), partition: 'project-shared' } as EngineStateIdentity,
      registryId: `${group}/providers/Microsoft.ContainerRegistry/registries/${names.registry}`, registryLoginServer: `${names.registry}.azurecr.io`,
      appsEnvironmentId: `${group}/providers/Microsoft.App/managedEnvironments/${azureAppsEnvironmentName(sharedPrefix)}`,
      networkId: `${group}/providers/Microsoft.Network/virtualNetworks/${names.network}`,
      serverId: `${group}/providers/Microsoft.DBforPostgreSQL/flexibleServers/${names.server}`, serverName: names.server, databaseHost: `${names.server}.postgres.database.azure.com`,
    },
    vault: { name: vaultName, id: `${group}/providers/Microsoft.KeyVault/vaults/${vaultName}`, uri: azureVaultUri(vaultName) },
  };
}

/** Joining a project must address the same Flexible Server as its retained tenants, even after reconnecting Azure. */
function azureSharedDatabaseScopeProblem(environments: Environment[], selectedId: string, connection: AzureEngineCredentials, serverId: string): string | undefined {
  const matches = (value: unknown, expected: string) => typeof value === 'string' && value.toLowerCase() === expected.toLowerCase();
  for (const member of environments) {
    const binding = azureBinding(member);
    if (binding.tornDownAt || boundDatabasePlacement('azure', binding) !== 'app') continue;
    const platform = member.platformBindings;
    const previous = (platform.projectState as { store?: { provider?: string; subscription?: string; resourceGroup?: string } } | undefined)?.store;
    const scopes = [
      ...(platform.provider === 'azure' ? [[platform.projectId, platform.environmentId]] : []),
      ...(previous?.provider === 'azure' ? [[previous.subscription, previous.resourceGroup]] : []),
    ];
    if (binding.database && !matches(binding.database.serverId, serverId)
      || scopes.some(([subscription, group]) => !matches(subscription, connection.subscriptionId) || !matches(group, connection.resourceGroup))) {
      return `The Azure connection does not match the shared PostgreSQL server recorded for ${member.name}. Restore that server's subscription and resource group before continuing.`;
    }
    if (member.id !== selectedId && !binding.database && !scopes.length) {
      return `The subscription and resource group of ${member.name}'s shared PostgreSQL server are unknown. Restore its recorded Azure bindings before planning another environment.`;
    }
  }
}

export async function resolveAzureEngineContext(ctx: CommandContext, project: Project, environmentName: string): Promise<AzureEngineContext | { blocked: string }> {
  const access = resolveAzureConnection(project);
  if ('blocked' in access) return access;
  const environment = ctx.repos.environments.findByProjectAndName(project.id, environmentName)
    ?? ctx.repos.environments.create({ projectId: project.id, name: environmentName });
  const layout = azureEngineLayout(project, environmentName, environment.id, access.connection, azureLegacyNames(environment));
  return {
    project, environmentName, connection: access.connection, auth: withProjectState(azureEngineAuthentication(access.connection), environment, parseGitHubRepoFromRemote(project.gitRemoteUrl), { provider: 'azure', tenant: access.connection.tenantId, subscription: access.connection.subscriptionId, resourceGroup: access.connection.resourceGroup }, project.name, recordProjectStateLineage(ctx, environment.id)), tokens: access.tokens,
    environment, ...layout,
  };
}

export async function resolveAzureInfrastructureContext(ctx: CommandContext, project: Project, environmentName: string) {
  const context = await resolveAzureEngineContext(ctx, project, environmentName);
  if ('blocked' in context) return context;
  const problem = azureSharedDatabaseScopeProblem(ctx.repos.environments.findByProjectId(project.id), context.environment.id, context.connection, context.shared.serverId);
  return problem ? { blocked: problem } : context;
}

/** The environment's slice of the project Key Vault, as the shared secret flows (collect, needs_secrets) see it. */
export function azureEnvironmentSecretStore(context: Pick<AzureEngineContext, 'tokens' | 'vault' | 'environmentName'>) {
  const name = (key: string) => azureVaultSecretName(context.environmentName, key);
  return withRuntimeInspection(azureKeyVaultSecretStore(context.tokens, context.vault.uri, name),
    key => context.vault.id + '/secrets/' + name(key));
}

function azureKeyRetirement(ctx: CommandContext, context: AzureEngineContext, spec: ProjectSpec) {
  const store = azureEnvironmentSecretStore(context);
  return {
    scope: { subscriptionId: context.connection.subscriptionId },
    owned: managedRuntimeKeys(ctx, context.environment, spec, {
      subscriptionId: context.connection.subscriptionId, resourceGroup: context.connection.resourceGroup, prefix: context.prefix,
    }),
    destination: (key: string) => context.vault.id + '/secrets/' + azureVaultSecretName(context.environmentName, key),
    inspect: (key: string) => store.generation(key),
    remove: (key: string) => store.remove(key),
  };
}

export async function azureSecretStore(ctx: CommandContext, project: Project, spec: ProjectSpec, environmentName: string): Promise<EngineSecretStore | { blocked: string }> {
  const blocked = azureOwnershipProblems(spec, environmentName, azureProjectBindings(ctx, project.id));
  if (blocked.length) return { blocked: blocked.join(' ') };
  const context = await resolveAzureEngineContext(ctx, project, environmentName);
  if ('blocked' in context) return context;
  return azureEnvironmentSecretStore(context);
}

/** An environment's Azure region: its spec region, otherwise the one chosen at setup. */
export function azureLocationFor(spec: ProjectSpec, environmentName: string, connection: { location: string }): string {
  return spec.environments[environmentName]?.hosting.region?.trim() || connection.location;
}

/** The shared network, app environment, server and registry live where the environments sharing them are; they must agree. */
export function azureSharedLocation(spec: ProjectSpec, environments: string[], connection: { location: string }): string | { blocked: string } {
  const regions = [...new Set(environments.map((name) => azureLocationFor(spec, name, connection)))];
  if (regions.length > 1) return { blocked: `Azure environments ${environments.join(', ')} share one network and registry, so they need one region; they are set to ${regions.join(' and ')}.` };
  return regions[0] ?? connection.location;
}

function azureEnvironmentPlanBlockers(blockers: string[]): string[] {
  if (!blockers.some(line => /azurerm_storage_(container|account)\./.test(line))) return blockers;
  return [...blockers, 'Removing or renaming Azure Blob storage can permanently delete files. Keep its existing name in the spec. To remove only its alerts, turn off alarms and keep the storage declaration. Full environment teardown separately previews and confirms data removal.'];
}

/** The shared server and registry for this environment's group, sized for the environments that remain in the spec. */
export function buildAzureSharedInput(spec: ProjectSpec, context: Pick<AzureEngineContext, 'connection' | 'shared'> & { project: Pick<Project, 'name'> }, environments: string[], bindings: AzureBindings = {}): AzureSharedInput {
  const tenants = azureSharedTenants(spec, environments, bindings);
  const database = tenants.map((name) => spec.environments[name]?.database).find(Boolean);
  const monitorStorage = tenants.some(name => spec.environments[name]?.database && monitorsEnvironment(spec.environments[name]));
  const location = azureSharedLocation(spec, environments, context.connection);
  if (typeof location === 'object') throw new Error(location.blocked);
  return {
    kind: 'shared', tenantId: context.connection.tenantId, subscriptionId: context.connection.subscriptionId, resourceGroup: context.connection.resourceGroup,
    location, prefix: context.shared.prefix, label: context.shared.label,
    deployPrincipalId: context.connection.deployPrincipalId, deployPrincipalName: azureDeployAppName(context.project.name),
    ...(!database && environments.some(name => spec.environments[name]?.database) ? { databaseDns: true } : {}),
    ...(database ? { database: {
      version: database.version ?? unrecordedAwsAzureMajor,
      ...spec.databaseServers?.azure,
      ...(monitorStorage ? { monitorStorage: true as const } : {}),
    } } : {}),
  };
}

/** The server enclosing this environment's database, including its exact Azure scope. */
function azureDatabaseTarget(environment: EnvironmentSpec, context: Pick<AzureEngineContext, 'connection' | 'prefix' | 'shared'> & {
  environment: Pick<Environment, 'id'> & Partial<Pick<Environment, 'platformBindings'>>;
}) {
  const binding = azureBinding({ platformBindings: context.environment.platformBindings ?? {} });
  const placement = effectiveDatabasePlacement(environment, binding);
  const { resourceGroup, subscriptionId } = context.connection;
  const serverName = placement === 'app' ? context.shared.serverName : azureSharedNames({ subscriptionId, prefix: context.prefix, label: 'environment:' + context.environment.id }).server;
  const group = `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers`;
  const serverId = group + '/Microsoft.DBforPostgreSQL/flexibleServers/' + serverName;
  if (binding.database && binding.database.serverId?.toLowerCase() !== serverId.toLowerCase()) {
    throw new HvError('VALIDATION', 'The PostgreSQL server recorded for this environment differs from the selected Azure database target. Restore its existing placement and subscription before continuing.');
  }
  return { placement, serverName, serverId,
    host: serverName + '.postgres.database.azure.com', subnetId: group + '/Microsoft.Network/virtualNetworks/' + context.shared.prefix + '-net/subnets/endpoints',
    dnsZoneId: group + '/Microsoft.Network/privateDnsZones/privatelink.postgres.database.azure.com' };
}

/**
 * One environment's configuration input. Workloads are created from `image` (the last build, or the commit this apply builds);
 * `images` names a different one for single services. Azure ignores it for a workload that already exists.
 */
export function buildAzureEngineInput(spec: ProjectSpec, environmentName: string, context: Pick<AzureEngineContext, 'connection' | 'prefix' | 'shared' | 'vault'> & Partial<Pick<AzureEngineContext, 'legacyNames'>> & { environment: Pick<Environment, 'id'> & Partial<Pick<Environment, 'platformBindings'>> },
  extra: { secretKeys: string[]; image?: string; images?: Record<string, string>; logsEnvironmentPending?: boolean }): AzureEngineInput {
  const environmentSpec = spec.environments[environmentName]!;
  const storageAccount = azureStorageAccountName({ subscriptionId: context.connection.subscriptionId, environmentId: context.environment.id, prefix: context.prefix });
  const services = extra.image ? Object.entries(environmentSpec.services).sort(([a], [b]) => a.localeCompare(b)) : [];
  const workloadEnv = (service: string) => {
    const buckets = Object.entries(environmentSpec.storage ?? {}).filter(([, storage]) => storage.injectInto.includes(service)).map(([name]) => name);
    if (buckets.length > 1) throw new Error(`Service ${service} can receive only one storage container's variables.`);
    // The runtime identity is the credential (the configuration adds AZURE_CLIENT_ID); storage accounts have no shared keys.
    const storage: Record<string, string> = buckets[0] ? {
      OBJECT_STORAGE_PROVIDER: 'azureblob', OBJECT_STORAGE_BUCKET: azureContainerName(buckets[0]), AZURE_STORAGE_ACCOUNT_NAME: storageAccount,
      AZURE_STORAGE_CONTAINER_NAME: azureContainerName(buckets[0]), AZURE_STORAGE_BLOB_ENDPOINT: `https://${storageAccount}.blob.core.windows.net/`,
    } : {};
    for (const key of Object.keys(storage)) if (key in environmentSpec.envVars) throw new Error(`Environment variable ${key} conflicts with storage ${buckets[0]}.`);
    const federatedEnv = federatedRuntimeEnvVarsForService(spec, environmentName, service);
    for (const key of Object.keys(federatedEnv)) {
      if (key in environmentSpec.envVars || key in storage || key === 'AZURE_CLIENT_ID') {
        throw new Error(`Environment variable ${key} conflicts with federated credential settings for ${service}.`);
      }
    }
    const aliases = environmentSpec.services[service]!.databaseEnvAliases;
    const env = { PORT: '8080', ...Object.fromEntries(Object.entries(environmentSpec.envVars).filter(([key]) => !isBuildTokenKey(key))), ...storage, ...federatedEnv };
    return { env, ...(aliases && { databaseEnvAliases: aliases }) };
  };
  const command = (startCommand?: string) => startCommand ? { command: ['sh', '-c', startCommand] } : {};
  const secretServices = azureSecretServices(spec, environmentName);
  const isolatedServices = azureFederatedIsolatedServices(spec, environmentName);
  const database = environmentSpec.database;
  const target = azureDatabaseTarget(environmentSpec, context);
  const point = database?.restoreCopy;
  const saved = point && azureBinding({ platformBindings: context.environment.platformBindings ?? {} }).database;
  if (point && (!saved || saved.serverId.toLowerCase() !== target.serverId.toLowerCase()
    || saved.name !== azureDatabaseNames(environmentName).database
    || saved.subscriptionId !== context.connection.subscriptionId || saved.resourceGroup.toLowerCase() !== context.connection.resourceGroup.toLowerCase())) {
    throw new HvError('VALIDATION', 'Restoring a database requires its existing PostgreSQL server binding in this Azure subscription and resource group.');
  }
  return {
    ...(database && target.placement === 'dedicated' ? { dedicatedDatabase: { ...azureDatabaseServerSettings(environmentSpec), version: database.version ?? unrecordedAwsAzureMajor, name: target.serverName,
      subnetId: target.subnetId, dnsZoneId: target.dnsZoneId, deployPrincipalId: context.connection.deployPrincipalId, deployPrincipalName: azureDeployAppName(spec.project),
      ...(database.resilience?.availability ? { availability: database.resilience.availability } : {}) } } : {}),
    ...(point && saved ? { recoveryCopy: { point, source: saved.serverId, database: saved.name, sharedLabel: context.shared.label,
      ...(target.placement === 'dedicated' ? { ownerEnvironmentId: context.environment.id.toLowerCase() } : {}),
      privateSubnetId: target.subnetId, dnsZoneId: target.dnsZoneId,
      principalId: context.connection.deployPrincipalId, principalName: azureDeployAppName(spec.project) } } : {}),
    ...(environmentSpec.spendWarning ? { spendWarning: environmentSpec.spendWarning } : {}),
    kind: 'environment', tenantId: context.connection.tenantId, subscriptionId: context.connection.subscriptionId, resourceGroup: context.connection.resourceGroup,
    ...(engineCiIntent(spec, environmentName) ? { ci: engineCiIntent(spec, environmentName) } : {}),
    ...(monitorsEnvironment(environmentSpec) ? { monitoring: { project: spec.project, workspaceResourceId: `/subscriptions/${context.connection.subscriptionId}/resourceGroups/${context.connection.resourceGroup}/providers/Microsoft.OperationalInsights/workspaces/${context.shared.prefix}-logs`, ...(environmentSpec.database ? { postgresServerId: target.serverId } : {}), ...(extra.logsEnvironmentPending ? { logsEnvironmentPending: true } : {}) } } : {}),
    location: azureLocationFor(spec, environmentName, context.connection), prefix: context.prefix, environmentId: context.environment.id, environmentName,
    shared: { registryId: context.shared.registryId, registryLoginServer: context.shared.registryLoginServer, appsEnvironmentId: context.shared.appsEnvironmentId },
    ...(azureBinding(context.environment as Environment).buildRegistry ? { buildRegistry: azureBinding(context.environment as Environment).buildRegistry! } : {}),
    vault: { id: context.vault.id, uri: context.vault.uri },
    storage: Object.entries(environmentSpec.storage ?? {}).sort(([a], [b]) => a.localeCompare(b)).map(([name, storage]) => ({
      name, container: azureContainerName(name), ...(storage.versioning ? { versioning: true } : {}), ...(storage.browserUploads ? { browserUploads: true } : {}),
    })),
    services: services.filter(([, service]) => (service.workloadKind ?? 'web') === 'web').map(([logicalName, service]) => {
      const settings = workloadEnv(logicalName);
      const port = Number(settings.env.PORT);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Service ${logicalName}: PORT must be a port number.`);
      return { ...azureWorkloadSize(service), logicalName, resourceName: azureResourceName(context.prefix, logicalName, context.legacyNames), initialImage: extra.images?.[logicalName] ?? extra.image!, public: service.public ?? true, targetPort: port, ...settings,
        ...(service.alwaysOn ? { alwaysOn: true } : {}),
        ...(service.minInstances !== undefined ? { minInstances: service.minInstances } : {}),
        ...(service.maxInstances !== undefined ? { maxReplicas: service.maxInstances } : {}),
        ...(service.concurrency !== undefined ? { concurrency: service.concurrency } : {}),
        ...command(service.startCommand), ...(service.healthCheckPath ? { healthCheckPath: service.healthCheckPath } : {}) };
    }),
    workers: services.filter(([, service]) => service.workloadKind === 'worker').map(([logicalName, service]) => {
      const settings = workloadEnv(logicalName);
      const queueOnDemand = isQueueOnDemandWorker(service);
      const port = Number(settings.env.PORT);
      if (queueOnDemand && (!Number.isInteger(port) || port < 1 || port > 65535)) {
        throw new Error(`Service ${logicalName}: PORT must be a port number.`);
      }
      return {
        ...azureWorkloadSize(service), logicalName, resourceName: azureResourceName(context.prefix, logicalName, context.legacyNames), initialImage: extra.images?.[logicalName] ?? extra.image!, ...settings, ...command(service.startCommand),
        ...(service.onDemand ? { pendingWorkQuery: service.onDemand.pendingWorkQuery } : {}),
        ...(queueOnDemand ? { queueOnDemand: true, targetPort: port } : {}),
        ...(service.minInstances !== undefined && !service.onDemand && !queueOnDemand ? { minInstances: service.minInstances } : {}),
        ...(service.maxInstances !== undefined ? { maxReplicas: service.maxInstances } : {}),
      };
    }),
    ...(() => {
      const boundServices = (context.environment.platformBindings as { services?: Record<string, { workloadKind?: string }> } | undefined)?.services ?? {};
      const retainedQueueWorkers = Object.entries(boundServices)
        .filter(([name, bound]) => bound.workloadKind === 'worker'
          && (!environmentSpec.services[name] || !isQueueOnDemandWorker(environmentSpec.services[name]!)))
        .map(([name]) => name);
      return retainedQueueWorkers.length ? { retainedQueueWorkers } : {};
    })(),
    jobs: services.filter(([, service]) => service.workloadKind === 'cron').map(([logicalName, service]) => ({
      ...azureWorkloadSize(service), logicalName, resourceName: azureResourceName(context.prefix, logicalName, context.legacyNames), initialImage: extra.images?.[logicalName] ?? extra.image!, ...workloadEnv(logicalName),
      schedule: service.cronSchedule!, ...command(service.startCommand),
    })),
    secretKeys: extra.secretKeys.filter((key) => !isBuildTokenKey(key)),
    // Only an environment that limits a secret or scopes federated OIDC gets per-service identities; every other environment is generated as before.
    ...(Object.keys(secretServices).length || isolatedServices.length ? {
      ...(Object.keys(secretServices).length ? { secretServices } : {}),
      ...(isolatedServices.length ? { isolatedServices } : {}),
      storageServices: [...new Set(Object.values(environmentSpec.storage ?? {}).flatMap((storage) => storage.injectInto))].sort(),
    } : {}),
    ...(extra.secretKeys.find((key) => isBuildTokenKey(key) && engineOutsideKeys(spec, environmentName).includes(key)) ? { packageTokenKey: extra.secretKeys.find((key) => isBuildTokenKey(key) && engineOutsideKeys(spec, environmentName).includes(key))! } : {}),
  };
}

/** Secrets an environment's workloads reference: Hypervibe-generated, outside keys, and the database URL. */
export function azureEnvironmentSecretKeys(spec: ProjectSpec, environmentName: string, importedSecrets: string[] = []): { generated: string[]; outside: string[]; all: string[]; build: string[] } {
  const generated = engineSecretKeys(spec, environmentName);
  const outside = engineOutsideKeys(spec, environmentName, importedSecrets);
  const all = [...new Set([...generated, ...outside, ...(spec.environments[environmentName]?.database ? [ENGINE_DATABASE_URL_KEY] : [])])].sort();
  return { generated, outside, all: all.filter((key) => !isBuildTokenKey(key)), build: outside.filter(isBuildTokenKey) };
}

const importedOf = (environment: Environment) => (environment.platformBindings as { engine?: { importedSecrets?: string[] } }).engine?.importedSecrets;

// Azure deletes can take over 20 minutes (a Container Apps environment drains before its workspace goes).
const engineFor = () => openTofuEngine({ timeoutMs: 60 * 60 * 1000 });

export function recordAzurePlan(context: AzureEngineContext, params: EnginePlanParams, actions: PlanAction[], warnings: string[], engine: Record<string, unknown>, reviewNotices?: PlanNotice[]): InfrastructurePlanResult {
  const { project, environmentName, specRevision, spec } = params;
  const { subscriptionId, resourceGroup } = context.connection;
  const location = azureLocationFor(spec, environmentName, context.connection);
  return recordEnginePlan({ projectId: project.id, environmentId: context.environment.id, environmentName, specRevision, actions, warnings,
    ...(reviewNotices?.length ? { reviewNotices } : {}),
    engine: { state: context.state, azure: { subscriptionId, resourceGroup, location, prefix: context.prefix }, ...engine } });
}

const withDependencies = (actions: PlanAction[], dependencies: string[]) => dependencies.length
  ? actions.map((action) => action.type === 'noop' ? action : { ...action, dependsOn: [...new Set([...(action.dependsOn ?? []), ...dependencies])] })
  : actions;
/** Puts the removal of a failed app environment ahead of the shared steps, which then wait for it. */
export const withRepairFirst = (repair: PlanAction | undefined, actions: PlanAction[], prior: string[] = []): PlanAction[] => repair
  ? [{ ...repair, ...(prior.length ? { dependsOn: prior } : {}) }, ...withDependencies(actions, [repair.id])]
  : actions;
const changing = (actions: PlanAction[]) => actions.filter((action) => action.type !== 'noop').map((action) => action.id);

/**
 * The step that removes a shared app environment Azure failed to create, when one is in the way.
 * Nothing is planned for a working environment, one Hypervibe did not tag, or an unreadable answer.
 */
export async function azureFailedEnvironmentAction(context: Pick<AzureEngineContext, 'tokens' | 'shared' | 'connection'>): Promise<PlanAction | undefined> {
  const observed = await observeFailedAppEnvironment(context.tokens, context.shared.appsEnvironmentId, context.shared.label).catch(() => 'other' as const);
  if (observed !== 'failed') return undefined;
  const name = context.shared.appsEnvironmentId.split('/').at(-1)!;
  return {
    id: 'shared-repair:apps', type: 'destroy', verified: true, requiresConfirm: true, resource: { kind: 'service', name: 'failed shared app environment', provider: 'azure' },
    reason: `Azure failed to create the shared app environment ${name} in an earlier attempt and left it behind unusable. Hypervibe will delete it so it can be created again. It never ran anything.`,
    metadata: { operation: AZURE_FAILED_ENVIRONMENT_OPERATION, subscriptionId: context.connection.subscriptionId },
  };
}

/** Built-in roles that read Key Vault secret values, or let their holder change access or use other identities. */
const AZURE_SECRET_REACH_ROLES: Record<string, string> = {
  '4633458b-17de-408a-b874-0445c86b69e6': 'Key Vault Secrets User',
  'b86a8fe4-44ce-4948-aee5-eccb2c155cd7': 'Key Vault Secrets Officer',
  '00482a5a-887f-4fb3-b363-3b7fe8e74483': 'Key Vault Administrator',
  '8b54135c-b56d-4d72-a534-26097cfdc8d8': 'Key Vault Data Access Administrator',
  '8e3af657-a8ff-443c-a75c-2fe8c4bcb635': 'Owner',
  'b24988ac-6180-42a0-ab88-20f7382dd24c': 'Contributor',
  '18d7d88d-d35a-4e4f-ba24-9442f1d18610': 'User Access Administrator',
  'f58310d9-a9f6-439a-9e8d-f62e7b41a168': 'Role Based Access Control Administrator',
  'f1a07417-d97a-45cb-824c-7a7467783830': 'Managed Identity Operator',
  'e40ec5ca-96e0-45a2-b4ff-59039f2c2b59': 'Managed Identity Contributor',
};

/**
 * Roles the shared runtime identity holds in Azure that reach a limited secret: one of the built-in roles above at
 * the secret, its vault, the resource group or the subscription. The shared identity's own per-secret role is not a
 * problem while this plan removes it (`removing` lists the engine addresses the plan destroys).
 * Checked: built-in roles assigned directly to the shared identity. Not checked: custom roles, roles held through a
 * group, and management-group scopes.
 */
export function azureSharedIdentityReach(input: Pick<AzureEngineInput, 'environmentName' | 'vault' | 'secretServices'>,
  assignments: Array<{ scope?: string; roleDefinitionId?: string }>, removing: string[]): string[] {
  const problems: string[] = [];
  for (const key of Object.keys(input.secretServices ?? {}).sort()) {
    const secretScope = `${input.vault.id}/secrets/${azureVaultSecretName(input.environmentName, key)}`.toLowerCase();
    for (const assignment of assignments) {
      const scope = (assignment.scope ?? '').toLowerCase().replace(/\/+$/, '');
      const role = AZURE_SECRET_REACH_ROLES[(assignment.roleDefinitionId ?? '').split('/').pop()!.toLowerCase()];
      if (!role || !(scope === secretScope || secretScope.startsWith(`${scope}/`))) continue;
      if (scope === secretScope && role === 'Key Vault Secrets User' && removing.includes(`azurerm_role_assignment.secret_${azureKey(key)}`)) continue;
      problems.push(`The shared runtime identity holds ${role} at ${assignment.scope}, which reaches ${key}. Remove that role assignment in Azure, then plan again; ${key} cannot be limited to named services while it exists.`);
    }
  }
  return [...new Set(problems)];
}

/** Reads the shared identity's role assignments. A missing identity holds nothing; a failed read is unknown and blocks. */
async function sharedIdentityAssignments(context: AzureEngineContext): Promise<{ assignments: Array<{ scope?: string; roleDefinitionId?: string }> } | { unknown: string }> {
  const group = `/subscriptions/${context.connection.subscriptionId}/resourceGroups/${context.connection.resourceGroup}`;
  const identity = await azureRest(context.tokens, AZURE_SCOPES.arm, 'GET', `${ARM}${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/${context.prefix}-runtime?api-version=2023-01-31`).catch(() => undefined);
  if (!identity) return { unknown: 'Hypervibe could not read the shared runtime identity from Azure, so it cannot confirm that limited secrets are out of its reach; try again.' };
  if (identity.status === 404) return { assignments: [] };
  const principalId = (identity.body.properties as { principalId?: string } | undefined)?.principalId;
  if (identity.status !== 200 || !principalId) return { unknown: `Hypervibe could not read the shared runtime identity from Azure (HTTP ${identity.status}).` };
  // Without atScope(), the listing includes assignments inherited from the subscription and those on resources below the group.
  const arm = new AzureResourceManagerClient(context.connection, () => context.tokens.get(AZURE_SCOPES.arm));
  const collection = `${group}/providers/Microsoft.Authorization/roleAssignments?$filter=${encodeURIComponent(`principalId eq '${principalId}'`)}`;
  type Assignment = { scope: string; roleDefinitionId: string };
  const rows = await arm.listAll<{ properties?: Assignment }>(collection, '2022-04-01').catch(() => undefined);
  if (!rows || rows.some(row => typeof row?.properties?.scope !== 'string' || !row.properties.scope.trim()
    || typeof row.properties.roleDefinitionId !== 'string' || !row.properties.roleDefinitionId.trim())) {
    return { unknown: 'Azure did not return a complete list of roles for the shared runtime identity. Hypervibe needs that list to confirm which services can use this secret.' };
  }
  return { assignments: rows.map(row => row.properties!) };
}

/**
 * Role assignments the plan would create that already exist in Azure for the
 * environment's runtime identity, with the same scope and role: an earlier
 * apply created them and lost the reply. Unknown reads block the plan.
 */
export async function leftoverRoleAssignments(context: AzureEngineContext, input: AzureEngineInput, actions: PlanAction[]): Promise<{ adopt: Record<string, string> } | { unknown: string }> {
  const creating = actions.flatMap((action) => engineSegmentOf(action)?.addresses ?? []).filter((address) => address.startsWith('azurerm_role_assignment.'));
  if (!creating.length) return { adopt: {} };
  const group = `/subscriptions/${context.connection.subscriptionId}/resourceGroups/${context.connection.resourceGroup}`;
  const tokens = context.tokens;
  const configuration = buildAzureEnvironmentConfiguration(input);
  const base = (configuration.files['base.tf.json'] as { resource?: { azurerm_role_assignment?: Record<string, { scope: string; role_definition_id: string; principal_id: string }>; azurerm_user_assigned_identity?: Record<string, { name: string }> } }).resource ?? {};
  const desired = base.azurerm_role_assignment ?? {};
  const storageId = `${group}/providers/Microsoft.Storage/storageAccounts/${azureStorageAccountName({ subscriptionId: context.connection.subscriptionId, environmentId: context.environment.id, prefix: context.prefix })}`;
  // An assignment is taken over only from the identity it is planned for: the shared identity's role on a secret
  // must never be adopted as a service identity's, or the reverse.
  const identityOf = (address: string) => /^\$\{azurerm_user_assigned_identity\.([a-z0-9_]+)\.principal_id\}$/.exec(desired[address.replace(/^azurerm_role_assignment\./, '')]?.principal_id ?? '')?.[1];
  const adopt: Record<string, string> = {};
  for (const identityKey of [...new Set(creating.map(identityOf).filter((key): key is string => Boolean(key)))].sort((a, b) => Number(b === 'runtime') - Number(a === 'runtime') || a.localeCompare(b))) {
    const name = base.azurerm_user_assigned_identity?.[identityKey]?.name;
    if (!name) continue;
    const label = identityKey === 'runtime' ? 'the runtime identity' : `identity ${name}`;
    const identity = await azureRest(tokens, AZURE_SCOPES.arm, 'GET', `${ARM}${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/${name}?api-version=2023-01-31`).catch(() => undefined);
    if (!identity) return { unknown: `Hypervibe could not read ${label} from Azure; try again.` };
    if (identity.status === 404) continue;
    const principalId = (identity.body.properties as { principalId?: string } | undefined)?.principalId;
    if (identity.status !== 200 || !principalId) return { unknown: `Hypervibe could not read ${label} from Azure (HTTP ${identity.status}).` };
    const listed = await azureRest(tokens, AZURE_SCOPES.arm, 'GET', `${ARM}${group}/providers/Microsoft.Authorization/roleAssignments?api-version=2022-04-01&$filter=${encodeURIComponent(`principalId eq '${principalId}'`)}`).catch(() => undefined);
    if (!listed || listed.status !== 200) return { unknown: `Hypervibe could not list the roles of ${label} in Azure (HTTP ${listed?.status ?? 'none'}).` };
    const existing = ((listed.body.value ?? []) as Array<{ id?: string; properties?: { scope?: string; roleDefinitionId?: string; principalId?: string } }>)
      .filter((entry) => entry.properties?.principalId === undefined || entry.properties.principalId.toLowerCase() === principalId.toLowerCase());
    for (const address of creating.filter((entry) => identityOf(entry) === identityKey)) {
      const wanted = desired[address.replace(/^azurerm_role_assignment\./, '')]!;
      const scope = wanted.scope.replace('${azurerm_storage_account.files.id}', storageId).toLowerCase();
      const role = wanted.role_definition_id.split('/').pop()!.toLowerCase();
      const match = existing.find((entry) => entry.properties?.scope?.toLowerCase() === scope && entry.properties?.roleDefinitionId?.split('/').pop()?.toLowerCase() === role);
      if (match?.id) adopt[address] = match.id;
    }
  }
  return { adopt };
}

/** The local commit an infrastructure plan builds when the environment has no image yet. */
async function localCommit(project: Project): Promise<{ directory: string; commitSha: string } | undefined> {
  const directory = localRepositoryFor(project, new SpecStore().get(project)?.source as { kind?: string; path?: string } | undefined);
  if (!directory) return undefined;
  const { execFileSync } = await import('child_process');
  try {
    const commitSha = execFileSync('git', ['-C', directory, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return /^[0-9a-f]{40}$/.test(commitSha) ? { directory, commitSha } : undefined;
  } catch {
    return undefined;
  }
}

function initializesAzureWorkload(actions: PlanAction[]): boolean {
  return actions.some(action => action.id.startsWith('service:') && (action.type === 'create' || action.type === 'replace'));
}

/** The spec selects releases. Previously applied workloads also count when deciding whether an image can seed new services. */
export function azureImageWorkloads(context: AzureEngineContext, services: EnvironmentSpec['services']) {
  const group = `/subscriptions/${context.connection.subscriptionId}/resourceGroups/${context.connection.resourceGroup}/providers/Microsoft.App`;
  const target = (name: string, kind: string, originalHostname?: string) => {
    const type = kind === 'cron' ? 'jobs' : 'containerApps';
    return { name, kind, originalHostname, id: `${group}/${type}/${azureResourceName(context.prefix, name, context.legacyNames)}` };
  };
  const desired = Object.fromEntries(Object.entries(services).map(([name, service]) => [name, target(name, service.workloadKind ?? 'web')]));
  const known = new Map(Object.values(desired).map(workload => [workload.id, workload]));
  const retained = context.environment.platformBindings.services as Record<string, EngineWorkloadBinding> | undefined;
  for (const [name, saved] of Object.entries(retained ?? {})) {
    const hostname = saved.url?.match(/^https:\/\/([a-z0-9.-]+)\/?$/i)?.[1];
    const workload = target(name, saved.workloadKind ?? desired[name]?.kind ?? 'web', hostname);
    if (saved.serviceId?.toLowerCase() !== workload.id.toLowerCase()
      || saved.resourceType !== (workload.kind === 'cron' ? 'container-job' : 'container-app') || (saved.url && !hostname)) {
      return { blocked: `The retained Azure binding for ${name} does not match this workload. Run hv_plan and review the binding before deploying.` } as const;
    }
    known.set(workload.id, workload);
  }
  return { desired, known } as const;
}

async function azureWorkloadImageBlocker(ctx: CommandContext, context: AzureEngineContext, spec: ProjectSpec, actions: PlanAction[]): Promise<string | undefined> {
  const binding = azureBinding(context.environment);
  const image = binding.image;
  if (!image || binding.imageEvidence === 'release' || binding.imageEvidence === 'bootstrap'
    || !initializesAzureWorkload(actions)) return;
  const desired = spec.environments[context.environmentName]!.services;
  const blocked = 'The saved Azure image has an incomplete web release. Run hv_deploy with a healthy commit, selecting the existing services, before creating or replacing workloads.';
  if (binding.imageEvidence === 'unverified') return blocked;

  const workloads = azureImageWorkloads(context, desired);
  if (workloads.blocked) return workloads.blocked;
  let found = false;
  for (const { id, name, kind, originalHostname } of workloads.known.values()) {
    const service = desired[name];
    const state = await inspectAzureWorkloadImage(context.tokens, { id, name, image, web: kind === 'web', originalHostname,
      strictHealth: service ? strictHealthCheck(service) : true, healthCheckPath: service?.healthCheckPath }).catch(() => 'unknown');
    if (state === 'unknown') return blocked;
    if (state === 'verified') found = true;
  }
  if (found) return;

  // All known workloads are absent. Only a successful, scoped first-image plan can establish that this was a bootstrap build.
  const apply = ctx.repos.runs.findSuccessfulApplyForStep(context.project.id, context.environment.id, 'build:image');
  if (!apply?.plan || !('planRunId' in apply.plan) || typeof apply.plan.planRunId !== 'string'
    || !apply.receipts.some(receipt => receipt.step === 'build:image' && receipt.status === 'success' && receipt.result?.imageUri === image)) return blocked;
  const planned = new ConvergeExecutor().loadPlan(apply.plan.planRunId);
  if ('error' in planned || planned.run.environmentId !== context.environment.id || planned.run.projectId !== context.project.id) return blocked;
  const build = planned.document.actions.find(action => action.id === 'build:image' && action.resource.provider === 'azure');
  if (!build || !(build.metadata?.operation === AZURE_IMAGE_BUILD_OPERATION || (planned.document.actions.length === 1 && build.metadata?.workloadKind === 'build'))) return blocked;
}

export async function planAzureInfrastructureEngine(ctx: CommandContext, params: {
  project: Project; spec: ProjectSpec; specRevision: number; environmentName: string;
}): Promise<InfrastructurePlanResult | { blocked: string[]; missingOutsideKeys?: string[] }> {
  const { project, spec, environmentName } = params;
  const environmentSpec = spec.environments[environmentName]!;
  const placement = reviewSharedDatabasePlacements(ctx, params);
  const members = azureProjectEnvironments(spec);
  const bindings = azureProjectBindings(ctx, project.id);
  const problems = [...azureEngineProblems(spec, environmentName, bindings), ...placement.blocked];
  const existing = ctx.repos.environments.findByProjectAndName(project.id, environmentName);
  const legacy = Boolean(existing && azureLegacyNames(existing));
  const prefix = azurePrefix(project.name, environmentName, legacy);
  const namedIdentities = new Set(resolveEnvironmentWorkloadAccess(spec, environmentName).dedicatedWorkloads);
  problems.push(...workloadNameProblems(environmentSpec.services, (name, service) => {
    const resource = service.workloadKind === 'cron' ? 'Azure Container Apps job' : 'Azure Container App';
    const key = azureKey(name);
    const native = azureResourceName(prefix, name, legacy);
    const targets = [`${resource} definition for "${key}"`, `${resource} "${native}"`];
    if (monitorsEnvironment(environmentSpec)) {
      targets.push(`Azure workload alert for "${key}"`, `Azure metric alert "${azureWorkloadAlertName(native, (service.workloadKind ?? 'web') === 'web')}"`);
    }
    if (environmentSpec.deploy?.strategy === 'branch') targets.push(`Azure release permission "${azureCiReleaseKey(name, service.workloadKind === 'cron')}"`);
    if (namedIdentities.has(name)) targets.push(`Azure identity definition for "${key}"`, `Azure identity "${native}-id"`);
    return targets;
  }));
  if (problems.length) return { blocked: problems };
  const context = await resolveAzureInfrastructureContext(ctx, project, environmentName);
  if ('blocked' in context) return { blocked: [context.blocked] };
  const location = azureSharedLocation(spec, members, context.connection);
  if (typeof location === 'object') return { blocked: [location.blocked] };
  const regions = reviewRegions(environmentSpec, location);
  if (regions.blocked.length) return { blocked: regions.blocked };
  // A release keeps its image record on the computer that made it. Without it, a plan would rebuild from this checkout or leave the workloads out.
  const { ensureAzureImageRecord } = await import('./azure-image-record.js');
  const imageUnknown = await ensureAzureImageRecord((id, bindings) => ctx.repos.environments.updatePlatformBindings(id, bindings), context, environmentSpec.services);
  if (imageUnknown) return { blocked: [imageUnknown] };

  if (monitorsEnvironment(environmentSpec)) {
    const reason = await azureSetupBlock(azureMonitoringSetupReady(context.connection, fetch, context.tokens),
      'Azure monitoring namespaces need reviewed setup. Run hv_launch to register Microsoft.Portal and Microsoft.Insights.');
    if (reason) return { blocked: [reason] };
  }
  if (engineCiIntent(spec, environmentName)) {
    const reason = await azureSetupBlock(azureCiSetupReady(context.connection, fetch, false, context.tokens),
      'Azure CI access needs reviewed setup. Run hv_launch (or hv_connections provider="azure" action="connect") to update access.');
    if (reason) return { blocked: [reason] };
  }

  const aliasReview = databaseAliasImportReview(context.environment, environmentSpec, { subscriptionId: context.connection.subscriptionId });
  // Outside keys must already have a value; Hypervibe never invents them.
  const store = azureEnvironmentSecretStore(context);
  const keys = azureEnvironmentSecretKeys(spec, environmentName, aliasReview.imported);
  const retirement = azureKeyRetirement(ctx, context, spec);
  const reused = retainedAliasConflict(aliasReview.databaseAliasImports, [...keys.all, ...retirement.owned], key => azureVaultSecretName(environmentName, key));
  if (reused) return { blocked: [reused] };
  const secrets = await planEngineSecrets({
    recaptcha: spec.environments[environmentName]?.recaptcha,
    turnstile: spec.environments[environmentName]?.turnstile,
    spec,
    storeName: 'Azure Key Vault',
    retirement,
    importedSecrets: aliasReview.imported,
    cloudContext: {
      hostingProvider: 'azure',
      azureTenantId: context.connection.tenantId,
      azureIssuer: azureEntraOidcIssuer(context.connection.tenantId),
    },
    environmentName, generated: keys.generated, outside: keys.outside, optional: optionalOutsideKeys(spec, environmentName),
    observe: (key) => store.observe(key),
    action: (key, stored) => ({
      id: `secret:${key}`, type: stored ? 'noop' : 'create', verified: true, resource: { kind: 'secret', name: key, provider: 'azure' },
      reason: stored ? `Secret ${key} is stored in Key Vault.` : `Hypervibe will generate ${key} and store it in Key Vault (${context.vault.name}/${azureVaultSecretName(environmentName, key)}).`,
      metadata: { operation: AZURE_SECRET_OPERATION, subscriptionId: context.connection.subscriptionId, key, ...(stored ? {} : { generatesSecret: true }) },
    }),
  });
  if ('blocked' in secrets) return secrets;
  const secretActions = secrets.actions;

  const engine = await engineFor();
  if ('blocked' in engine) return { blocked: [engine.blocked], ...(engine.diagnostic ? { diagnostics: [engine.diagnostic] } : {}) };
  const domainObservations: Record<string, CloudDomainObservation> = {};
  const domainPlan = await planAzureDomain(context, params, engine, false, domainObservations);
  if (domainPlan) return domainPlan;
  // 1. Resources owned by the project, including the private DNS zone for either database placement.
  const sharedPlanId = crypto.randomUUID();
  const sharedInput = buildAzureSharedInput(spec, context, members, bindings);
  const sharedPlanned = await engine.plan({ backend: azureEngineBackend, ...reviewAzureSharedMonitoring(buildAzureSharedConfiguration(sharedInput), sharedInput), auth: context.auth, state: context.shared.state, planId: sharedPlanId });
  if (!sharedPlanned.ok) return { blocked: [redactEngineOutput(sharedPlanned.error, context.auth.redact)], ...(sharedPlanned.diagnostic ? { diagnostics: [sharedPlanned.diagnostic] } : {}) };
  if (sharedPlanned.blockers.length) return { blocked: sharedPlanned.blockers };
  // No default version: a server Azure would really create needs one recorded by every environment that will use it.
  const serverVersionProblem = (actions: PlanAction[], names: string[]) => actions.some((action) => actionCreates(action, 'azurerm_postgresql_flexible_server.postgres'))
    ? newServerVersionProblem('azure', names.map((name) => [name, spec.environments[name]!.database?.version])) : undefined;
  const sharedVersionProblem = serverVersionProblem(sharedPlanned.actions, azureSharedTenants(spec, members, bindings));
  if (sharedVersionProblem) return { blocked: [sharedVersionProblem] };
  // A failed earlier attempt can leave the app environment in Azure but not in the engine's state.
  const repair = sharedPlanned.actions.some((action) => action.id === 'shared:apps' && action.type === 'create') ? await azureFailedEnvironmentAction(context) : undefined;
  const sharedActions = withRepairFirst(repair, sharedPlanned.actions);
  const sharedChanging = changing(sharedActions);
  // Connections made before 2026-11-17 never turned on Azure networking; only the subscription Owner can.
  let networkingUnchecked = false;
  if (sharedChanging.includes('shared:network')) {
    const networking = await azureRest(context.tokens, AZURE_SCOPES.arm, 'GET', `${ARM}/subscriptions/${context.connection.subscriptionId}/providers/Microsoft.Network?api-version=2021-04-01`).catch(() => undefined);
    if (networking?.status === 200 && networking.body.registrationState !== 'Registered') {
      return { blocked: ['The database now lives in a private network, and networking (Microsoft.Network) is not turned on for this Azure subscription yet. Run hv_connections provider="azure" action="connect" (one sign-in) to turn it on, then plan again.'] };
    }
    networkingUnchecked = networking?.status !== 200;
  }

  const buildInput = buildAzureEngineInput(spec, environmentName, context, { secretKeys: [...keys.all, ...keys.build].filter((key) => !secrets.unset?.includes(key)) });
  const buildPlanId = crypto.randomUUID();
  const buildPlanned = await engine.plan({ backend: azureEngineBackend, configuration: buildAzureBuildConfiguration(buildInput), auth: context.auth, state: context.buildState, planId: buildPlanId });
  if (!buildPlanned.ok) return { blocked: [redactEngineOutput(buildPlanned.error, context.auth.redact)], ...(buildPlanned.diagnostic ? { diagnostics: [buildPlanned.diagnostic] } : {}) };
  if (buildPlanned.blockers.length) return { blocked: buildPlanned.blockers };
  const dedicatedVersionProblem = serverVersionProblem(buildPlanned.actions, [environmentName]);
  if (dedicatedVersionProblem) return { blocked: [dedicatedVersionProblem] };
  const buildInfrastructureActions = withDependencies(buildPlanned.actions, [...sharedChanging, ...changing(secretActions)]);

  // 2. The image. Built in this apply from the local commit when the environment has none, so the
  //    workloads are created in this same apply (no second plan round).
  const binding = azureBinding(context.environment);
  const workloads = Object.keys(environmentSpec.services).length;
  const commit = !binding.image && workloads ? await localCommit(project) : undefined;
  const buildRegistry = azureSelectedBuildRegistry(buildInput);
  const image = binding.image ?? (commit ? `${buildRegistry.loginServer}/${AZURE_IMAGE_REPOSITORY}:${commit.commitSha}` : undefined);
  let buildActions: PlanAction[] = commit ? [{
    id: 'build:image', type: 'create', verified: true, resource: { kind: 'service', name: 'image', provider: 'azure' },
    reason: `Hypervibe will build commit ${commit.commitSha.slice(0, 12)} with ACR Tasks (about 2 cents) so the workloads start from it.`,
    dependsOn: [...sharedChanging, ...changing(buildInfrastructureActions), ...changing(secretActions)],
    metadata: { operation: AZURE_IMAGE_BUILD_OPERATION, subscriptionId: context.connection.subscriptionId, commitSha: commit.commitSha, directory: commit.directory },
  }] : [];

  // 3. The environment's database and login on the server, before the workloads that read DATABASE_URL.
  const target = azureDatabaseTarget(environmentSpec, context);
  const needsWaker = Object.values(environmentSpec.services).some((service) => service.onDemand);
  const loginActions: PlanAction[] = environmentSpec.database && (!binding.databaseLoginAt || (needsWaker && !binding.wakerLoginAt)) ? [{
    id: 'database-login:postgres', type: 'create', verified: true, resource: { kind: 'secret', name: ENGINE_DATABASE_URL_KEY, provider: 'azure' },
    reason: `Hypervibe will create ${environmentName}'s database and login on ${target.serverName}${needsWaker ? ', and a read-only login for the worker\'s scale rule' : ''}, and store ${ENGINE_DATABASE_URL_KEY} in Key Vault. The server stays closed to the internet: the step runs as a short job inside the project's private network.`,
    // The setup job runs in the shared app environment, so it waits for that and its network as well as the server.
    dependsOn: [...sharedChanging.filter((id) => ['shared:database', 'shared:apps', 'shared:network'].includes(id)),
      ...changing(buildInfrastructureActions).filter(id => id === 'database:postgres')],
    metadata: { operation: AZURE_DATABASE_LOGIN_OPERATION, subscriptionId: context.connection.subscriptionId, host: target.host, waker: needsWaker },
  }] : [];

  // 4. Everything else, in the environment's own state.
  // An optional key without a value is left out, so no workload references a Key Vault secret that does not exist.
  // The error alarm reads the shared app environment, which a first launch only creates in this same apply.
  const logsEnvironmentPending = monitorsEnvironment(environmentSpec) && workloads > 0 && sharedActions.some(action => action.id === 'shared:apps' && action.type === 'create');
  let input = buildAzureEngineInput(spec, environmentName, context, { secretKeys: keys.all.filter((key) => !secrets.unset?.includes(key)), ...(image ? { image } : {}), logsEnvironmentPending });
  input.retireSpendWarning = !input.spendWarning && new ProjectSpecRepository().hadSpendWarning(context.environment.projectId, environmentName, 'azure');
  const retirementScope = { provider: 'azure' as const, subscriptionId: context.connection.subscriptionId, resourceGroup: context.connection.resourceGroup, prefix: context.prefix };
  let planId = crypto.randomUUID();
  let planned = await engine.plan({ backend: azureEngineBackend, configuration: buildAzureEnvironmentConfiguration(input), auth: context.auth, state: context.state, planId, retirementScope });
  if (!planned.ok) return { blocked: [redactEngineOutput(planned.error, context.auth.redact)], ...(planned.diagnostic ? { diagnostics: [planned.diagnostic] } : {}) };
  if (planned.blockers.length) return { blocked: azureEnvironmentPlanBlockers(planned.blockers) };
  // An apply interrupted after Azure created a role assignment leaves it unrecorded; take it over instead of colliding.
  const leftovers = await leftoverRoleAssignments(context, input, planned.actions);
  if ('unknown' in leftovers) return { blocked: [leftovers.unknown] };
  if (Object.keys(leftovers.adopt).length) {
    input = { ...input, adoptRoleAssignments: leftovers.adopt };
    planId = crypto.randomUUID();
    planned = await engine.plan({ backend: azureEngineBackend, configuration: buildAzureEnvironmentConfiguration(input), auth: context.auth, state: context.state, planId, retirementScope });
    if (!planned.ok) return { blocked: [redactEngineOutput(planned.error, context.auth.redact)], ...(planned.diagnostic ? { diagnostics: [planned.diagnostic] } : {}) };
    if (planned.blockers.length) return { blocked: azureEnvironmentPlanBlockers(planned.blockers) };
  }
  // A service this plan creates has no release of its own. Started from the last release's image it fails when its
  // code is newer than that release. So it is built from the commit being planned. Every service that already
  // exists keeps its image (Azure ignores the planned one for it), and the release record is not changed.
  const starting = binding.image ? planned.actions.filter(action => action.type === 'create' && action.resource.kind === 'service'
    && action.id === 'service:' + action.resource.name && environmentSpec.services[action.resource.name]).map(action => action.resource.name).sort() : [];
  const checkout = starting.length ? await localCommit(project) : undefined;
  const fresh = checkout && binding.imageCommit !== checkout.commitSha ? checkout : undefined;
  if (fresh) {
    const freshImage = `${buildRegistry.loginServer}/${AZURE_IMAGE_REPOSITORY}:${fresh.commitSha}`;
    input = { ...buildAzureEngineInput(spec, environmentName, context, { secretKeys: keys.all.filter((key) => !secrets.unset?.includes(key)), image: binding.image!, logsEnvironmentPending,
      images: Object.fromEntries(starting.map(name => [name, freshImage])) }), retireSpendWarning: input.retireSpendWarning, ...(input.adoptRoleAssignments ? { adoptRoleAssignments: input.adoptRoleAssignments } : {}) };
    planId = crypto.randomUUID();
    planned = await engine.plan({ backend: azureEngineBackend, configuration: buildAzureEnvironmentConfiguration(input), auth: context.auth, state: context.state, planId, retirementScope });
    if (!planned.ok) return { blocked: [redactEngineOutput(planned.error, context.auth.redact)], ...(planned.diagnostic ? { diagnostics: [planned.diagnostic] } : {}) };
    if (planned.blockers.length) return { blocked: azureEnvironmentPlanBlockers(planned.blockers) };
    buildActions = [{
      id: 'build:image', type: 'create', verified: true, resource: { kind: 'service', name: 'image', provider: 'azure' },
      reason: `Hypervibe will build commit ${fresh.commitSha.slice(0, 12)} with ACR Tasks (about 2 cents) for ${starting.join(', ')}, which ${starting.length > 1 ? 'do' : 'does'} not exist yet. Services that are already running keep their current release.`,
      dependsOn: [...sharedChanging, ...changing(buildInfrastructureActions), ...changing(secretActions)],
      metadata: { operation: AZURE_IMAGE_BUILD_OPERATION, subscriptionId: context.connection.subscriptionId, commitSha: fresh.commitSha, directory: fresh.directory, newWorkloads: starting },
    }];
  }
  if (!regions.retainedBy(planned.actions)) return { blocked: regions.warnings };
  const domainOwners = azureDomainBindings(azureBinding(context.environment));
  if (domainOwners.some(({ scope }) => planned.actions.some(action => action.id === 'service:' + scope.service && ['replace', 'destroy', 'create'].includes(action.type))))
    return { blocked: ['Retire the Azure hostname through a reviewed DNS and hosting plan before replacing its original Container App.'] };
  const imageBlocker = await azureWorkloadImageBlocker(ctx, context, spec, planned.actions);
  if (imageBlocker) return { blocked: [imageBlocker] };
  // A limited secret is a boundary only if the shared identity holds nothing that reaches it.
  if (Object.keys(input.secretServices ?? {}).length) {
    const held = await sharedIdentityAssignments(context);
    if ('unknown' in held) return { blocked: [held.unknown] };
    const reach = azureSharedIdentityReach(input, held.assignments,
      planned.actions.filter((action) => action.type === 'destroy' || action.type === 'replace' || action.type === 'update').flatMap((action) => engineSegmentOf(action)?.addresses ?? []));
    if (reach.length) return { blocked: reach };
  }
  const prerequisites = [...changing(aliasReview.actions), ...sharedChanging, ...changing(secretActions), ...changing(buildInfrastructureActions), ...changing(buildActions), ...changing(loginActions)];
  const actions = afterWorkloads([...aliasReview.actions, ...sharedActions, ...secretActions, ...buildInfrastructureActions, ...buildActions, ...loginActions, ...withDependencies(planned.actions, prerequisites)], secrets.retirements);
  const coverageNotice = runtimeMonitoringCoverageNotice(spec, environmentName, actions);
  const warnings = [
    ...residencyWarnings(spec, environmentName, context.environment, { azureSetup: context.connection.location }),
    ...regions.warnings, ...placement.warnings,
    ...continuousWorkerWarnings(environmentSpec),
    ...(coverageNotice ? [coverageNotice.text] : []),
    `Azure environments in ${location} share the project's private network (about $${azureNetworkMonthlyUsd}/month).`,
    ...(sharedInput.database ? [`Databases with app placement share one private PostgreSQL server (${azureDatabaseCost(spec.databaseServers?.azure).estimate}).`] : []),
    ...(environmentSpec.database?.automatedBackups ? ['Azure PostgreSQL automatically backs up the whole server. A new server starts with seven days of retention. An existing server keeps its retention and backup redundancy.'] : []),
    ...(planned.actions.some((action) => action.id === 'environment:base' && action.type !== 'noop') ? [`${environmentName}'s apps move into the project's shared private app environment: they are recreated, are briefly unavailable, and get new addresses.`] : []),
    ...(networkingUnchecked ? ['Hypervibe could not check that networking (Microsoft.Network) is turned on for this subscription. If the apply reports that the subscription is not registered for it, run hv_connections provider="azure" action="connect" and apply again.'] : []),
    ...(Object.keys(input.secretServices ?? {}).length ? [`Limited secrets (${Object.entries(input.secretServices!).map(([key, services]) => `${key}: ${services.join(', ') || 'no service'}`).join('; ')}): each named service runs as its own identity, and the shared runtime identity is given no role on them. Hypervibe checked the shared identity's built-in role assignments in Azure and found none that reaches them; custom roles and roles held through a group are not checked. A value that other services held before this apply stays known to them; rotate it afterwards.`] : []),
    ...newWorkloadImageNote(actions, Object.keys(environmentSpec.services), { released: Boolean(binding.image),
      fromThisCommit: Boolean(fresh) || (binding.imageCommit !== undefined && binding.imageCommit === (await localCommit(project))?.commitSha) }),
    ...(logsEnvironmentPending ? ['The alarm for errors in the logs is created by the next plan: it reads the shared app environment, which this apply creates. Run hv_plan and hv_apply once more after this apply.'] : []),
    ...(!image && workloads ? ['Hypervibe could not find this project\'s local repository, so the workloads are created after the first image build: run hv_deploy after this apply, then plan again.'] : []),
  ];
  const recorded = recordAzurePlan(context, params, actions, warnings, { planId, ...(aliasReview.databaseAliasImports && { databaseAliasImports: aliasReview.databaseAliasImports }), initialImage: binding.image ?? null, build: { planId: buildPlanId, state: context.buildState }, shared: { planId: sharedPlanId, state: context.shared.state } }, coverageNotice ? [coverageNotice] : undefined);
  return actions.every(action => action.type === 'noop') && Object.keys(domainObservations).length ? { ...recorded, domainObservations } : recorded;
}

/**
 * Plans removing an Azure environment completely, as one reviewed plan with
 * every destructive action confirmed: storage is emptied, OpenTofu destroys the
 * environment's resources, its database and logins are dropped from the shared
 * server, the shared network, app environment, server and registry go only when no Azure environment uses them,
 * and Hypervibe confirms nothing tagged for the environment remains.
 */
export async function planAzureTeardown(ctx: CommandContext, params: {
  project: Project; spec: ProjectSpec; specRevision: number; environmentName: string; deleteFinalSnapshot?: boolean;
}): Promise<InfrastructurePlanResult | { blocked: string[] }> {
  const { project, spec, environmentName } = params;
  const blocker = teardownSpecBlocker(params);
  if (blocker) return { blocked: [blocker] };
  const dns = await planCloudDomainRemoval(ctx, params, true);
  if (dns) return dns;
  if (!spec.environments[environmentName]) return { blocked: [`${environmentName} is not an environment in the spec.`] };
  if (params.deleteFinalSnapshot) {
    return { blocked: ['Azure Flexible Server has no final snapshot to keep or delete: a dropped database is gone, and the server\'s automatic backups (7 days) cover it only while the server exists. Plan the teardown without deleteFinalSnapshot.'] };
  }
  const members = azureProjectEnvironments(spec);
  const bindings = azureProjectBindings(ctx, project.id);
  const blocked = azureOwnershipProblems(spec, environmentName, bindings);
  if (blocked.length) return { blocked };
  const context = await resolveAzureInfrastructureContext(ctx, project, environmentName);
  if ('blocked' in context) return { blocked: [context.blocked] };
  const pending = await azureScheduledTeardownPending(context);
  if (pending) return { blocked: [pending] };
  const engine = await engineFor();
  if ('blocked' in engine) return { blocked: [engine.blocked], ...(engine.diagnostic ? { diagnostics: [engine.diagnostic] } : {}) };
  const domainPlan = await planAzureDomain(context, params, engine, true);
  if (domainPlan) return domainPlan;
  const environmentSpec = spec.environments[environmentName]!;
  const binding = azureBinding(context.environment);
  const keys = azureEnvironmentSecretKeys(spec, environmentName, importedOf(context.environment));
  const input = buildAzureEngineInput(spec, environmentName, context, { secretKeys: keys.all, image: binding.image ?? `${context.shared.registryLoginServer}/${AZURE_IMAGE_REPOSITORY}:none` });
  const planId = crypto.randomUUID();
  input.retireSpendWarning = !input.spendWarning && new ProjectSpecRepository().hadSpendWarning(context.environment.projectId, environmentName, 'azure');
  const planned = await engine.plan({ backend: azureEngineBackend, configuration: buildAzureEnvironmentConfiguration(input), auth: context.auth, state: context.state, planId, destroy: true });
  if (!planned.ok) return { blocked: [redactEngineOutput(planned.error, context.auth.redact)], ...(planned.diagnostic ? { diagnostics: [planned.diagnostic] } : {}) };
  if (planned.blockers.length) return { blocked: planned.blockers };
  const subscriptionId = context.connection.subscriptionId;
  const destroying = planned.actions.filter((action) => action.type !== 'noop');
  const account = azureStorageAccountName({ subscriptionId, environmentId: context.environment.id, prefix: context.prefix });
  const emptyActions: PlanAction[] = (input.storage ?? []).filter((bucket) => destroying.some((action) => action.id === `storage:${bucket.name}`)).map((bucket) => ({
    id: `storage-empty:${bucket.name}`, type: 'destroy', verified: true, dataBearing: true, requiresConfirm: true,
    resource: { kind: 'storage', name: bucket.name, provider: 'azure' },
    reason: `Hypervibe will permanently delete every file in ${account}/${bucket.container} so it can be removed.`,
    metadata: { operation: AZURE_STORAGE_EMPTY_OPERATION, subscriptionId, account, container: bucket.container },
  }));
  const environmentActions = withDependencies(destroying, changing(emptyActions));

  const buildPlanId = crypto.randomUUID();
  const buildPlanned = await engine.plan({ backend: azureEngineBackend, configuration: buildAzureBuildConfiguration({ ...input, ...(keys.build[0] ? { packageTokenKey: keys.build[0] } : {}) }), auth: context.auth, state: context.buildState, planId: buildPlanId, destroy: true });
  if (!buildPlanned.ok) return { blocked: [redactEngineOutput(buildPlanned.error, context.auth.redact)], ...(buildPlanned.diagnostic ? { diagnostics: [buildPlanned.diagnostic] } : {}) };
  if (buildPlanned.blockers.length) return { blocked: buildPlanned.blockers };
  const buildActions = withDependencies(buildPlanned.actions.filter((action) => action.type !== 'noop'), changing(environmentActions));

  const target = azureDatabaseTarget(environmentSpec, context);
  const remaining = members.filter((name) => name !== environmentName);
  let sharedActions: PlanAction[] = [];
  let shared: Record<string, unknown> = {};
  const sharedInput = buildAzureSharedInput(spec, context, members, bindings);
  const nextShared = buildAzureSharedInput(spec, context, remaining, bindings);
  const retiringSharedServer = Boolean(sharedInput.database && !nextShared.database);
  const retiringDns = Boolean((sharedInput.database || sharedInput.databaseDns) && !(nextShared.database || nextShared.databaseDns));
  const retiringMonitor = Boolean(sharedInput.database?.monitorStorage && !nextShared.database?.monitorStorage);
  if (!remaining.length || retiringSharedServer || retiringDns || retiringMonitor) {
    const sharedPlanId = crypto.randomUUID();
    const current = buildAzureSharedConfiguration(sharedInput);
    const next = remaining.length ? buildAzureSharedConfiguration(nextShared) : current;
    // While siblings remain, allow only deletions of the exact server, endpoint, DNS or alert addresses that lost their last tenant.
    const retiredAddresses = Object.keys(current.resources).filter(address => !(address in next.resources));
    for (const address of retiredAddresses) next.resources[address] = current.resources[address]!;
    const sharedPlanned = await engine.plan({ backend: azureEngineBackend,
      ...reviewAzureSharedMonitoring(next, sharedInput, remaining.length ? new Set(retiredAddresses) : undefined),
      auth: context.auth, state: context.shared.state, planId: sharedPlanId, ...(!remaining.length ? { destroy: true } : {}) });
    if (!sharedPlanned.ok) return { blocked: [redactEngineOutput(sharedPlanned.error, context.auth.redact)], ...(sharedPlanned.diagnostic ? { diagnostics: [sharedPlanned.diagnostic] } : {}) };
    if (sharedPlanned.blockers.length) return { blocked: sharedPlanned.blockers };
    sharedActions = withDependencies(sharedPlanned.actions.filter((action) => action.type !== 'noop'), [...changing(environmentActions), ...changing(buildActions)]);
    if (!remaining.length) {
      if (!environmentActions.length && !buildActions.length) {
        const recovery = await azureScheduledRemovalAction(context, sharedActions);
        // Removing the VNet also removes its subnets. Refresh state before planning any other deletes.
        if (recovery) return recordAzurePlan(context, params, [recovery], [], { planId, teardown: true });
      }
      // The engine never recorded a failed create, but may have recorded its log workspace.
      sharedActions = withRepairFirst(await azureFailedEnvironmentAction(context), sharedActions, [...changing(environmentActions), ...changing(buildActions)]);
    }
    shared = { shared: { planId: sharedPlanId, state: context.shared.state } };
  }
  const dropActions: PlanAction[] = environmentSpec.database && target.placement === 'app' && !retiringSharedServer ? [{
    id: 'database-drop:postgres', type: 'destroy', verified: true, dataBearing: true, requiresConfirm: true,
    resource: { kind: 'database', name: `${environmentName} database`, provider: 'azure' },
    reason: `Hypervibe will permanently delete ${environmentName}'s database and logins from the shared server ${context.shared.serverName}. Other environments' databases are untouched. The server stays closed to the internet: the step runs as a short job inside the project's private network.`,
    ...(changing(environmentActions).length ? { dependsOn: changing(environmentActions) } : {}),
    metadata: { operation: AZURE_DATABASE_DROP_OPERATION, subscriptionId, host: context.shared.databaseHost },
  }] : [];
  const cleanup: PlanAction = {
    id: 'cleanup:leftovers', type: 'destroy', verified: true, requiresConfirm: true,
    resource: { kind: 'secret', name: 'environment leftovers', provider: 'azure' },
    reason: `Hypervibe will delete and purge ${environmentName}'s secrets in Key Vault (${context.vault.name}, names starting ${azureVaultSecretName(environmentName, 'x').slice(0, -1)}), confirm nothing tagged for it remains${!remaining.length ? ' (nor the shared network, app environment, server and registry)' : ''}, and remove it from the spec. Its release workflow file, if Hypervibe wrote one, is deleted from this repository.`,
    dependsOn: [...changing(environmentActions), ...changing(buildActions), ...changing(sharedActions), ...changing(dropActions)],
    metadata: { operation: AZURE_TEARDOWN_CLEANUP_OPERATION, subscriptionId, sharedRemoved: !remaining.length },
  };
  if (!cleanup.dependsOn!.length) delete cleanup.dependsOn;
  const actions = [...emptyActions, ...environmentActions, ...buildActions, ...dropActions, ...sharedActions, cleanup];
  const warnings = [
    `Removes Azure environment ${environmentName} (${azureLocationFor(spec, environmentName, context.connection)}, resource group ${context.connection.resourceGroup}). This cannot be undone.`,
    ...retainedFileBackupWarning(context.state, environmentSpec),
    ...(environmentSpec.database ? ['Azure keeps no final snapshot of a deleted database; export it first if you need the data.'] : []),
    !remaining.length ? 'The last Azure environment is being removed, including the project network, app environment and registry.' : `The shared network, app environment and registry stay for ${remaining.join(', ')}.`,
    ...(retiringSharedServer ? ['The last database on the project’s shared PostgreSQL server is being removed. This teardown also removes that server.'] : []),
    `Hypervibe's access (resource group, Key Vault, deploy identity) stays, for other environments of ${project.name}. Once no environments remain, remove Hypervibe's setup with ${removeProjectCall({ provider: 'azure', projectName: project.name })}.`,
  ];
  return recordAzurePlan(context, params, actions, warnings, { planId, teardown: true, build: { planId: buildPlanId, state: context.buildState }, ...shared });
}

/** While Azure might still be processing a delete, no ordinary or recovery plan may send it again. */
async function azureScheduledTeardownPending(context: AzureEngineContext, environment = context.environment): Promise<string | undefined> {
  const pending = azureBinding(environment).scheduledTeardownPending;
  if (!pending) return;
  const network = pending === context.shared.networkId;
  if (!network && pending !== context.shared.appsEnvironmentId) return 'An earlier Azure deletion is still unconfirmed. Reconnect to the Azure resource group used for that teardown.';
  const response = await azureRest(context.tokens, AZURE_SCOPES.arm, 'GET', `${ARM}${pending}?api-version=${network ? '2024-05-01' : '2024-03-01'}`).catch(() => undefined);
  if (response?.status !== 404) return `Azure has not confirmed deletion of the ${network ? 'virtual network' : 'app environment'}. Check its status in Azure, then plan teardown again once it is gone.`;
}

export async function azureScheduledRemovalAction(context: Pick<AzureEngineContext, 'tokens' | 'shared' | 'connection'>, sharedActions: PlanAction[]): Promise<PlanAction | undefined> {
  const destroys = (address: string) => sharedActions.some(action => action.type === 'destroy' && engineSegmentOf(action)?.addresses.includes(address));
  if (!destroys('azurerm_container_app_environment.main')) return;
  const { appsEnvironmentId: appEnvironmentId, networkId, label } = context.shared;
  const observed = await observeAzureScheduledRemoval(context.tokens, { appEnvironmentId, networkId, label });
  if (typeof observed !== 'object' || (observed.networkPresent && !destroys('azurerm_virtual_network.main'))) return;
  return { id: 'shared-repair:stuck-teardown', type: 'destroy', verified: true, requiresConfirm: true,
    resource: { kind: 'service', name: 'shared app environment', provider: 'azure' },
    reason: observed.networkPresent ? 'Azure stopped partway through deleting the app environment. Remove its unused virtual network first, then retry deleting the environment.'
      : 'Azure stopped partway through deleting the app environment. Its virtual network is gone. Retry deleting the environment.',
    metadata: { operation: AZURE_SCHEDULED_TEARDOWN_OPERATION, subscriptionId: context.connection.subscriptionId, appEnvironmentId, networkId, removeNetwork: observed.networkPresent },
  };
}

export interface AzureApplyDependencies {
  /** Runs a psql script on the server from inside the project's private network; tests replace it. */
  setupSql?: (context: AzureEngineContext, host: string, script: string) => Promise<void>;
  /** Milliseconds between checks while waiting on Azure; tests use 0. */
  pollMs?: number;
  buildImage?: (context: AzureEngineContext, source: { directory: string; commitSha: string }) => Promise<{ image: string; logsUrl?: string } | { error: string; unknown?: boolean; logsUrl?: string }>;
}

function updateBinding(ctx: CommandContext, context: AzureEngineContext, patch: Partial<AzureEngineBinding>): void {
  const current = ctx.repos.environments.findById(context.environment.id) ?? context.environment;
  ctx.repos.environments.updatePlatformBindings(current.id, { azure: { ...azureBindingToSave(current), kind: 'opentofu', ...patch } });
}

/** Handles one non-engine action of an Azure plan; exported for tests. */
export async function runAzureAction(ctx: CommandContext, context: AzureEngineContext, action: PlanAction, params: { project: Project; spec: ProjectSpec }, deps: AzureApplyDependencies = {}): Promise<ActionResult> {
  const metadata = (action.metadata ?? {}) as Record<string, unknown>;
  const store = azureEnvironmentSecretStore(context);
  const setupSql = deps.setupSql ?? ((c: AzureEngineContext, host: string, script: string) => runAzureSetupSql(c.tokens, {
    id: `/subscriptions/${c.connection.subscriptionId}/resourceGroups/${c.connection.resourceGroup}/providers/Microsoft.App/jobs/${azureResourceName(c.prefix, 'dbsetup', c.legacyNames)}`,
    environmentId: c.shared.appsEnvironmentId, host, user: azureDeployAppName(c.project.name),
  }, script));
  switch (metadata.operation) {
    case 'retireRuntimeKey':
      return retireRuntimeKey(ctx, context.environment, params.spec, action, azureKeyRetirement(ctx, context, params.spec));
    case 'engineRetainDatabaseAliasImports':
      return applyDatabaseAliasImports(ctx, context.environment.id, params.spec.environments[context.environmentName]!, metadata.keys);
    case AZURE_SECRET_OPERATION: {
      const key = String(metadata.key);
      const existing = await store.observe(key);
      if (existing === 'present') return { success: true, message: `${key} already exists.` };
      if (typeof existing === 'object') return { success: false, status: 'blocked', message: existing.unknown };
      const failed = await store.write(key, crypto.randomBytes(32).toString('base64url'));
      return failed ? { success: false, message: failed } : { success: true, message: `Stored a generated ${key} in Key Vault.` };
    }
    case AZURE_IMAGE_BUILD_OPERATION: {
      if (engineCiIntent(params.spec, context.environmentName) && !azureBinding(context.environment).buildRegistry) {
        const engine = await engineFor();
        if ('blocked' in engine) return { success: false, status: 'blocked', message: engine.blocked };
        const observed = await engine.inspectState({ backend: azureEngineBackend,
          configuration: buildAzureBuildConfiguration(buildAzureEngineInput(params.spec, context.environmentName, context, { secretKeys: [] })),
          auth: context.auth, state: context.buildState,
          project: (state) => projectAzureCiRegistry(state, { subscriptionId: context.connection.subscriptionId, resourceGroup: context.connection.resourceGroup, environmentId: context.environment.id }),
        });
        if (!observed.ok || !observed.present) return { success: false, status: 'blocked', message: 'The applied environment build registry could not be verified; image builds stopped.' };
        updateBinding(ctx, context, { buildRegistry: observed.value });
        context.environment = ctx.repos.environments.findById(context.environment.id) ?? context.environment;
      }
      const build = deps.buildImage ?? (await import('./infrastructure-engine-azure-release.js')).buildAzureImage;
      const built = await build(context, { directory: String(metadata.directory), commitSha: String(metadata.commitSha) });
      if ('error' in built) return { success: false, ...(built.unknown ? { status: 'pending' as const } : {}), message: built.error, error: built.error, ...(built.logsUrl ? { data: { buildLogsUrl: built.logsUrl } } : {}) };
      // An image built only for services that do not exist yet is not the environment's release: the others still run the earlier one.
      if (!Array.isArray(metadata.newWorkloads)) updateBinding(ctx, context, { image: built.image, imageCommit: String(metadata.commitSha), imageEvidence: 'bootstrap' });
      return { success: true, message: `Built ${built.image}.`, data: { imageUri: built.image, ...(built.logsUrl ? { buildLogsUrl: built.logsUrl } : {}) } };
    }
    case AZURE_DATABASE_LOGIN_OPERATION: {
      const target = azureDatabaseTarget(params.spec.environments[context.environmentName]!, context);
      if (metadata.host !== target.host) return { success: false, status: 'blocked', message: 'The reviewed PostgreSQL server differs from the current database placement. Run hv_plan again.' };
      const { script, ...urls } = environmentDatabaseSetup({ host: String(metadata.host), environmentName: context.environmentName, waker: Boolean(metadata.waker) });
      await setupSql(context, String(metadata.host), script);
      for (const [key, value] of [[ENGINE_DATABASE_URL_KEY, urls.databaseUrl], ...(urls.wakerUrl ? [[WAKER_SECRET_KEY, urls.wakerUrl]] : [])] as Array<[string, string]>) {
        const failed = await store.write(key, value);
        if (failed) return { success: false, message: failed };
      }
      const now = new Date().toISOString();
      const declared = params.spec.environments[context.environmentName]!.database?.placement;
      updateBinding(ctx, context, { ...(!declared || declared === target.placement ? { databasePlacement: target.placement } : {}), database: {
        serverId: target.serverId,
        subscriptionId: context.connection.subscriptionId, resourceGroup: context.connection.resourceGroup, host: String(metadata.host),
        name: azureDatabaseNames(context.environmentName).database, owner: azureDatabaseNames(context.environmentName).login,
        secretUrl: `${context.vault.uri}secrets/${azureVaultSecretName(context.environmentName, ENGINE_DATABASE_URL_KEY)}`,
      }, databaseLoginAt: now, ...(urls.wakerUrl ? { wakerLoginAt: now } : {}) });
      return { success: true, message: `Created ${context.environmentName}'s database login and stored ${ENGINE_DATABASE_URL_KEY} in Key Vault.` };
    }
    case AZURE_STORAGE_EMPTY_OPERATION: {
      const emptied = await emptyContainer(context.tokens, String(metadata.account), String(metadata.container));
      if ('error' in emptied) return { success: false, message: emptied.error };
      return { success: true, message: 'gone' in emptied ? `${metadata.container} no longer exists.` : `Deleted ${emptied.deleted} file(s) from ${metadata.container}.` };
    }
    case AZURE_DATABASE_DROP_OPERATION: {
      const target = azureDatabaseTarget(params.spec.environments[context.environmentName]!, context);
      if (target.placement !== 'app' || metadata.host !== target.host) return { success: false, status: 'blocked', message: 'The reviewed shared database target changed. Run hv_plan again.' };
      await setupSql(context, String(metadata.host), environmentDatabaseDrop(context.environmentName));
      return { success: true, message: `Deleted ${context.environmentName}'s database and logins.` };
    }
    case AZURE_SCHEDULED_TEARDOWN_OPERATION: {
      const { appsEnvironmentId: appEnvironmentId, networkId, label } = context.shared;
      const members = azureProjectEnvironments(params.spec);
      if (action.type !== 'destroy' || !action.requiresConfirm || members.length !== 1 || members[0] !== context.environmentName
        || metadata.appEnvironmentId !== appEnvironmentId || metadata.networkId !== networkId || typeof metadata.removeNetwork !== 'boolean') {
        return { success: false, status: 'blocked', message: 'The approved Azure teardown scope changed. Plan teardown again.' };
      }
      const pending = await azureScheduledTeardownPending(context, ctx.repos.environments.findById(context.environment.id) ?? context.environment);
      if (pending) return { success: false, status: 'blocked', message: pending };
      const failed = await recoverAzureScheduledRemoval(context.tokens, { appEnvironmentId, networkId, label }, {
        removeNetwork: metadata.removeNetwork, pollMs: deps.pollMs, track: scheduledTeardownPending => updateBinding(ctx, context, { scheduledTeardownPending }),
      });
      return failed ? { success: false, message: failed } : { success: true, message: 'Azure confirmed the stuck app environment is gone. Plan teardown again to finish cleanup.' };
    }
    case AZURE_FAILED_ENVIRONMENT_OPERATION: {
      // Checked again now: only an environment that is still failed, and still Hypervibe's, is deleted.
      const observed = await observeFailedAppEnvironment(context.tokens, context.shared.appsEnvironmentId, context.shared.label);
      if (observed === 'absent') return { success: true, message: 'The failed shared app environment is already gone.' };
      if (typeof observed === 'object') return { success: false, status: 'blocked', message: observed.unknown };
      if (observed !== 'failed') return { success: false, status: 'blocked', message: 'The shared app environment is no longer in a failed state, so Hypervibe did not delete it. Run hv_plan again.' };
      const failed = await deleteFailedAppEnvironment(context.tokens, context.shared.appsEnvironmentId, { pollMs: deps.pollMs });
      return failed ? { success: false, message: failed } : { success: true, message: 'Deleted the shared app environment Azure had failed to create.' };
    }
    case AZURE_TEARDOWN_CLEANUP_OPERATION: {
      const purged = await purgeVaultSecrets(context.tokens, context.vault.uri, azureVaultSecretName(context.environmentName, 'x').slice(0, -1));
      if ('error' in purged) return { success: false, message: purged.error };
      const { subscriptionId, resourceGroup } = context.connection;
      const left = await taggedResources(context.tokens, subscriptionId, resourceGroup, 'hv-environment', context.environment.id.toLowerCase());
      if (!Array.isArray(left)) return { success: false, status: 'blocked', message: left.unknown };
      const sharedLeft = metadata.sharedRemoved ? await taggedResources(context.tokens, subscriptionId, resourceGroup, 'hv-shared', context.shared.label) : [];
      if (!Array.isArray(sharedLeft)) return { success: false, status: 'blocked', message: sharedLeft.unknown };
      if (left.length || sharedLeft.length) return { success: false, message: `These resources still exist: ${[...left, ...sharedLeft].join(', ')}. Run the teardown plan again.` };
      const current = ctx.repos.environments.findById(context.environment.id) ?? context.environment;
      const { azure: _azure, engine: _engine, ...rest } = current.platformBindings as Record<string, unknown>;
      ctx.repos.environments.updatePlatformBindings(current.id, { ...rest, engine: {}, azure: { tornDownAt: new Date().toISOString() } });
      // The environment is gone; removing it from the spec keeps the next plan from recreating it.
      const workflow = forgetTornDownEnvironment(params.project, params.spec, context.environmentName);
      const projectHint = lastEnvironmentRemovalHint(params.spec, context.environmentName, { provider: 'azure', projectName: params.project.name });
      return { success: true, message: `Purged ${purged.removed} secret(s) from Key Vault and confirmed that the app resources tagged for ${context.environmentName} are gone.${workflow}${projectHint}` };
    }
    default:
      return { success: false, status: 'blocked', message: `No engine-stage authority exists for ${action.id}.` };
  }
}

export async function applyAzureInfrastructureEngine(ctx: CommandContext, params: ReviewedEngineApply, deps: AzureApplyDependencies = {}): Promise<EngineApplyOutcome> {
  const executor = new ConvergeExecutor();
  type Reviewed = { databaseAliasImports?: string[]; azureDomain?: AzureDomainReview; initialImage?: string | null; teardown?: boolean; planId: string; state: EngineStateIdentity; build?: { planId: string; state: EngineStateIdentity }; shared?: { planId: string; state: EngineStateIdentity }; azure: { subscriptionId: string; resourceGroup: string; location?: string; prefix: string } };
  const document = params.document as PlanRunDocument & { engine: Reviewed };
  const environmentName = document.environmentName;
  const reviewed = document.engine;
  const bindings = azureProjectBindings(ctx, params.project.id);
  const blocked = azureOwnershipProblems(params.spec, environmentName, bindings);
  if (blocked.length) return { kind: 'blocked', reason: blocked.join(' ') };
  if (reviewed.teardown && document.actions.some(action => action.id === 'shared:database' && action.type === 'destroy' &&
    engineSegmentOf(action)?.addresses.includes('azurerm_postgresql_flexible_server.postgres'))) {
    const remaining = azureProjectEnvironments(params.spec).filter(name => name !== environmentName);
    if (azureSharedTenants(params.spec, remaining, bindings).length) return { kind: 'blocked', reason: 'Another Azure database now uses the shared PostgreSQL server. Run hv_plan again.' };
  }
  const context = await resolveAzureInfrastructureContext(ctx, params.project, environmentName);
  if ('blocked' in context) return { kind: 'blocked', reason: context.blocked };
  const location = azureLocationFor(params.spec, environmentName, context.connection);
  if (reviewed.state.environmentId !== context.environment.id || (reviewed.build && JSON.stringify(reviewed.build.state) !== JSON.stringify(context.buildState)) || (reviewed.shared && JSON.stringify(reviewed.shared.state) !== JSON.stringify(context.shared.state))
    || (reviewed.azure.location !== undefined && reviewed.azure.location !== location)
    || reviewed.azure.subscriptionId !== context.connection.subscriptionId || reviewed.azure.resourceGroup !== context.connection.resourceGroup || reviewed.azure.prefix !== context.prefix) {
    return { kind: 'blocked', reason: 'The reviewed plan targets a different Azure subscription, resource group, region or environment. Re-run hv_plan.' };
  }
  if (reviewed.azureDomain) {
    const engine = await engineFor();
    if ('blocked' in engine) return { kind: 'blocked', reason: engine.blocked };
    return applyAzureDomain(ctx, context, { ...params, environmentName }, reviewed.planId, reviewed.azureDomain, engine, executor);
  }
  if (!reviewed.teardown && !reviewedDatabaseAliasesMatch(context.environment, params.spec.environments[environmentName]!, reviewed.databaseAliasImports, document.actions)) {
    return { kind: 'blocked', reason: 'Run hv_plan again to review the current target database aliases.' };
  }
  const changedKey = await preflightKeyRetirements(document.actions, context.environment, params.spec, () => azureKeyRetirement(ctx, context, params.spec));
  if (changedKey) return { kind: 'blocked', reason: changedKey };
  if (initializesAzureWorkload(document.actions) && reviewed.initialImage !== (azureBinding(context.environment).image ?? null)) {
    return { kind: 'blocked', reason: 'The saved plan does not confirm the current image for new Azure workloads. Re-run hv_plan.' };
  }
  const imageBlocker = await azureWorkloadImageBlocker(ctx, context, params.spec, document.actions);
  if (imageBlocker) return { kind: 'blocked', reason: imageBlocker };
  clearEngineCiBinding(ctx, context.environment);
  const engine = await engineFor();
  if ('blocked' in engine) return { kind: 'blocked', reason: engine.blocked };
  const services = Object.keys(params.spec.environments[environmentName]!.services);
  const result = await executor.execute({
    planRunId: params.planId, currentSpecRevision: params.specRevision, confirmActions: params.confirmActions,
    handler: async (action) => {
      if ((action.metadata as { subscriptionId?: string } | undefined)?.subscriptionId !== context.connection.subscriptionId) {
        return { success: false, status: 'blocked', message: 'Azure target changed; re-run hv_plan.' };
      }
      try {
        return await runAzureAction(ctx, context, action, params, deps);
      } catch (error) {
        return { success: false, message: redactEngineOutput(error instanceof Error ? `${error.name}: ${error.message}` : String(error), [...context.auth.redact]) };
      }
    },
    segmentHandler: async (segment, members) => {
      const fresh = ctx.repos.environments.findById(context.environment.id) ?? context.environment;
      if (reviewed.teardown) {
        const pending = await azureScheduledTeardownPending(context, fresh);
        if (pending) return { outcomes: {}, diagnostics: [pending] };
      }
      const owners = azureDomainBindings(azureBinding(fresh));
      if (owners.some(({ scope }) => reviewed.teardown || members.some(a => a.id === 'service:' + scope.service && ['create', 'destroy', 'replace'].includes(a.type)))) {
        return { outcomes: {}, diagnostics: ['The Container App still holds an Azure hostname. Review its DNS and native retirement before replacing or deleting the app.'] };
      }
      const addresses = [...new Set(members.flatMap((member) => engineSegmentOf(member)?.addresses ?? []))];
      const target = reviewed.shared && segment.id === `opentofu:${reviewed.shared.planId}` ? reviewed.shared : reviewed.build && segment.id === `opentofu:${reviewed.build.planId}` ? reviewed.build : { planId: reviewed.planId, state: context.state };
      // Pin placement before a reviewed server mutation so a crash before login cannot redirect its retry.
      const environmentSpec = params.spec.environments[environmentName]!;
      const binding = azureBinding(context.environment);
      const placement = effectiveDatabasePlacement(environmentSpec, binding);
      const selectedServer = placement === 'app' ? 'shared:database' : 'database:postgres';
      if (!reviewed.teardown && environmentSpec.database && !boundDatabasePlacement('azure', binding) && members.some(action => action.id === selectedServer)) {
        updateBinding(ctx, context, { databasePlacement: placement });
      }
      const outcome = await engine.apply({ backend: azureEngineBackend, auth: context.auth, state: target.state, planId: target.planId,
        segment: { ...segment, addresses }, approvedAddresses: addresses });
      if (!reviewed.teardown && reviewed.build?.planId === target.planId && (engineCiIntent(params.spec, environmentName) || azureBinding(context.environment).buildRegistry)) {
        const inspected = await engine.inspectState({ backend: azureEngineBackend, configuration: buildAzureBuildConfiguration(buildAzureEngineInput(params.spec, environmentName, context, { secretKeys: [] })),
          auth: context.auth, state: context.buildState,
          project: (state) => projectAzureCiRegistry(state, { subscriptionId: context.connection.subscriptionId, resourceGroup: context.connection.resourceGroup, environmentId: context.environment.id }),
        });
        if (inspected.ok && inspected.present) {
          updateBinding(ctx, context, { buildRegistry: inspected.value });
          context.environment = ctx.repos.environments.findById(context.environment.id) ?? context.environment;
        } else if (addresses.includes('azurerm_container_registry.ci_images') && outcome.outcomes['azurerm_container_registry.ci_images'] === 'succeeded') {
          outcome.outcomes['azurerm_container_registry.ci_images'] = 'unknown';
          outcome.diagnostics.push('The build registry was applied but its exact state identity could not be verified; image builds stopped.');
        }
      }
      return { ...outcome, diagnostics: outcome.diagnostics.map((line) => redactEngineOutput(line, context.auth.redact)) };
    },
  });
  // This also repairs pre-diagnostics bindings on an ordinary no-op apply.
  // A teardown owns binding removal separately; never resurrect its identities.
  if (result.applyRunId && !(document.engine as { teardown?: boolean }).teardown) {
    const sharedApps = await engine.inspectState({ backend: azureEngineBackend, configuration: { files: {}, resources: {} }, auth: context.auth, state: context.shared.state, project: projectAzureSharedApps });
    const apps = sharedApps.ok && sharedApps.present && sharedApps.value.managedEnvironmentId?.toLowerCase() === context.shared.appsEnvironmentId.toLowerCase() ? sharedApps.value : {};
    const recorded = await recordEngineWorkloadBindings(ctx, engine, { environment: context.environment, backend: azureEngineBackend,
      auth: context.auth, state: context.state, provider: 'azure', projectId: context.connection.subscriptionId, environmentId: context.connection.resourceGroup,
      desiredServices: result.success ? services : undefined, appliedActions: document.actions,
      readCreation: async (name, bound) => {
        if (bound.ownerEnvironmentId !== context.environment.id) throw new Error('Unexpected applied Azure owner.');
        const { createdAt } = await observeAzureManualIdentity(context.tokens, bound);
        const type = bound.resourceType === 'container-job' ? 'azurerm_container_app_job' : 'azurerm_container_app';
        return { address: `${type}.${azureKey(name)}`, createdAt };
      },
      project: (state) => projectAzureWorkloadBindings(state, params.spec.environments[environmentName]!.services, { includeReleaseOwner: true, subscriptionId: context.connection.subscriptionId, resourceGroup: context.connection.resourceGroup, location }, apps) });
    if (!recorded.ok) return { kind: 'executed', envName: environmentName, result: { ...result, success: false, error: recorded.error } };
  }
  await recordEngineCiBindings(ctx, engine, { provider: 'azure', context, spec: params.spec, environmentName,
    location,
    succeeded: Boolean(result.success && result.applyRunId && !(document.engine as { teardown?: boolean }).teardown) });
  return { kind: 'executed', envName: environmentName, result };
}
