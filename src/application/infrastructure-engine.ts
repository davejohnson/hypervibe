import { chooseCloudSqlVersion } from '../domain/spec/database-defaults.js';
import { hostingWorkloadTarget, parseHostingBindings, type WorkloadAddress } from '../domain/ports/hosting.port.js';
import { workerPoolEvidence } from '../adapters/providers/gcp/gcp-workload-owner.js';
import { continuousWorkerWarnings } from './environment-costs.js';
import { chooseMemorystoreVersion } from '../domain/spec/cache-defaults.js';
import { actionCreates } from '../adapters/engine/opentofu/plan-mapping.js';
import { withProductionCheckout } from './production-checkout.js';
import { isCloudPreparedForHttps } from '../domain/services/cloud-prepare.js';
import { googleRoutingBudgetProblem } from '../domain/spec/google-routing.js';
import { frontendHosts } from '../adapters/providers/gcp/tofu/gcp-https-load-balancer.js';
import { planGoogleHttpsRoute, googleHttpsAbsent, loadBalancerOrigin, observeGoogleHttps, verifyFrontendPrerequisites, verifyFrontendRelease, type FrontendObservation, type FrontendReceipt } from './google-https-route.js';
import { retainedGoogleCallbackOwner } from './engine-workload-bindings.js';
import { browserAccessBlocker } from './google-private-browser.js';
import { hashEnvValue } from '../domain/ports/observe.port.js';
import { hostWorkerSettings, reviewHostWorkerSettings } from './gcp-database-worker-settings.js';
import { claimDatabaseHostReceipt, freshHostConsumer, hostDeletionBlocker, hostDependants, hostPrerequisite, resolveDatabaseHost, type HostReceipt } from './gcp-database-host.js';
import { applyHostLogins, hostLoginActionId } from './gcp-database-host-logins.js';
import { applyDatabaseHostAccess, verifyDatabaseHostAccess } from './gcp-database-host-access.js';
import { existedBeforeRelease } from '../domain/services/rollback-workload-identity.js';
import { googleDirectTarget } from './google-direct-origin.js';
import { cloudDomainProblem, cloudDomainRemovalPending, planCloudDomain, planCloudDomainRemoval, withDomainReadiness } from './cloud-domain.js';
import type { EngineRollbackParams, PreparedRollback } from './engine-rollback.js';
import { ProjectSpecRepository } from '../adapters/db/repositories/spec.repository.js';
import { engineBucketName } from '../domain/services/resource-names.js';
import { dnsZoneScopeForDomain } from '../domain/services/domain-scope.js';
import { classifyWakerReadError, type WakerReadFailure } from './waker-read-error.js';
import { checkHmacCreateAccess, publishNewHmacKey, retireStorageHmacKey } from '../adapters/providers/gcp/gcp-hmac-key.js';
import { releaseRepository, repositorySourceArchive } from './repository-source.js';
import { canonicalJsonSha256 } from '../lib/canonical-json.js';
import { CLOUD_RUN_REDIRECT, cloudRunHealthHeaders, cloudRunHealthProbe, googleHealthOrigin, healthCheckFailed, strictHealthCheck } from '../domain/services/release-health.js';
import { EnvironmentRepository } from '../adapters/db/repositories/environment.repository.js';
import { releaseWorkloadChanges, retainedReleaseIdentities, unknownReleaseIdentity, releaseAddress, type GcpReleaseIdentity } from './gcp-release-identities.js';
import type { OpenTofuEngine } from '../adapters/engine/opentofu/engine.js';
import { statSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { engineStatePaths } from '../adapters/engine/opentofu/workspace.js';
import { getDefaultAdminAccessToken } from '../domain/services/cloud-prepare.execute.js';
import { HvError } from './results.js';
import { infrastructurePlanCall } from './command-environment.js';
import { googleOperatorToken } from '../adapters/providers/gcp/gcp-project-operator.js';
import { projectStateBindingSchema } from '../domain/spec/project-engine-state.js';
import { readGoogleProjectManagementAccess } from '../adapters/providers/gcp/gcp-project-management-access.js';
import { recordProjectStateLineage } from './project-management-state.js';
import { withProjectState } from '../adapters/providers/project-engine-state.js';
import { environmentDomains, routeEnvironment, engineEnvironmentProblems } from '../domain/services/infrastructure-engine-selection.js';
import { buildDatabaseAliasEnvVars, databaseEnvAliasKeys } from '../domain/services/database-env.js';
import { resolveEnvironmentWorkloadAccess } from '../domain/services/workload-access.js';
import { gcpSecretScopeGate, gcpSecretScopeNotes, RELEASE_WORKLOAD, type GcpSecretScopeGate } from './gcp-secret-scope.js';
import { recordAppliedWorkloads } from '../adapters/providers/gcp/secret-scope-state.js';
import type { GcpAppliedWorkload } from '../domain/services/gcp-secret-scope.js';
import { databaseRemovalBlocker, gcpDatabaseShape } from './gcp-database-shape.js';
import { googleHostingRegion, reviewRegions } from '../domain/services/scaling-availability.service.js';
export { engineEnvironmentProblems, isEngineManaged } from '../domain/services/infrastructure-engine-selection.js';
import { createCommandContext } from './context.js';
import { requiresPublishedSource } from '../domain/spec/production-environment.js';
import { productionSource } from '../lib/production-source.js';
import { cloudEngineFor, cloudEngineForPlan, type EngineApplyOutcome, type EngineApplyParams, type ReviewedEngineApply, type EnginePlanOutcome, type EngineReleaseParams } from './cloud-engines.js';
import { runtimeSecretGrantReviewer, runtimeSecretGrantChanges, type RuntimeSecretGrant, type ReviewedRuntimeSecretGrant } from '../adapters/providers/gcp/gcp-runtime-secret-grants.js';
import { accessLatestSecretVersion, addSecretVersion, listSecretIds, readSecretContainer, readSecretVersionValue } from '../adapters/providers/gcp/gcp-secret-manager.client.js';
import {
  allTrafficOnReadyRevision, commandMatches, matchesJobExecution,
  cloudRunGet, verifiedReleaseExecution, latestWakerExecution, readFallbackScheduleState, readJobScheduleState, releaseImage, releaseJobImage, runCloudRunJobOnce, workloadContainers, type JobRunResult, type PendingJobRun, type WorkloadKind,
} from '../adapters/providers/gcp/gcp-cloud-run.client.js';
import { createStorageHmacKey, deleteBucketObject, listBucketObjects, readBucket, readGcpProjectNumber, readPubsubTopic, readRedisAuthString, readRedisInstance, sqlAdmin, readTeardownResource, teardownResourceIds } from '../adapters/providers/gcp/gcp-data.client.js';
export type { WorkloadKind } from '../adapters/providers/gcp/gcp-cloud-run.client.js';
import { ENGINE_PLAN_SCOPE, checkFederatedSecretConflicts, describeCronSchedulePauseChanges, describeFixedWorkerCountChanges, describeStorageAutoTieringChanges, lastEnvironmentRemovalHint, missingOutsideKeysMessage, openTofuEngine, recordEnginePlan, removeProjectCall, forgetTornDownEnvironment, teardownSpecBlocker } from './engine-shared.js';
import { federatedRuntimeEnvVarsForService, hasGcpNativeFederatedGemini } from '../domain/services/workload-identity-federation.js';
import { runtimeMonitoringCoverageNotice } from '../domain/plan/runtime-monitoring-coverage.js';
import { incidentEmailSuggestions, monitorsEnvironment } from '../domain/spec/runtime-observation.js';
import { applyGcpRuntimeObserver, planGcpRuntimeObserver, gcpObserverNeedsRevocation } from './gcp-runtime-observer.js';
import { googleBackupTeardownWarnings } from './gcp-bucket-backup-records.js';
export { ENGINE_PLAN_SCOPE, missingOutsideKeysMessage } from './engine-shared.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import { gcpEnvironmentProject } from '../domain/spec/gcp-environment-defaults.js';
import { gcpRuntimeBinding, gcpRuntimeSecretScopeBlocker, needsGcpRuntime } from './gcp-environment-runtime.js';
import { scopedCiId } from '../adapters/providers/gcp/tofu/gcp-ci.backend.js';
import { registerEngineWebServiceResolver } from '../domain/services/domain-target.service.js';
import { domainHandoffBlocker, forwardedDirectRoute } from '../domain/services/domain-handoff-guard.js';
import crypto from 'crypto';
import { fetchWithRetry } from '../utils/fetch-retry.js';
import { S3_COMPATIBLE_SECRET_KEYS, domainEngineKey, gcpWorkloadLabel, workerWakeQueueName } from '../adapters/providers/gcp/tofu/gcp-engine.backend.js';
import { configuredWorkerMode, isQueueOnDemandWorker } from '../domain/spec/worker-mode.js';
import { assessCronScheduleStatus, classifyGcpJobImage, configuredCronMode, type CronJobImageObservation, type ObservedCronScheduleState } from '../domain/spec/cron-schedule-state.js';
import { GCP_DATABASE_SETUP_ADDRESS, iamDatabaseUser, reviewDedicatedBackupPlan, reviewDedicatedSetupInstance, reviewDedicatedSetupLogin } from '../adapters/providers/gcp/tofu/gcp-dedicated-database.js';
import { databaseSetupLoginInState, retainedDatabaseSetupLogin } from './gcp-database-setup-state.js';
import { retainedCloudSqlBackup } from '../adapters/providers/gcp/cloud-sql-backup-run.js';
import { gcpDatabaseRecoverySource, gcpDatabaseLocation, gcpDatabaseOnSharedServer, gcpDatabasePlanBlocker, gcpOwnInstanceRecord, gcpRecordWithoutOwnInstance, type GcpDatabaseBinding, type GcpDatabaseLocation } from './gcp-database-location.js';
import { googleSharedDatabaseCloud, sharedDatabase, type SharedDatabaseEngine } from './shared-database/index.js';
import { imageRepositoryConfiguration, imageRepositoryState, observeImageRepository } from '../adapters/providers/gcp/gcp-image-repository.js';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { buildSourceBucketName } from '../domain/services/cloud-prepare.execute.js';
import { residencyWarnings } from './data-residency.js';
import { gcpPreparationProjectId, isCloudPreparedForBudgets, isCloudPreparedForCache, queuePreparationBlocker, vertexAiPreparationBlocker, isCloudPreparedForQueueWorker, isCloudPreparedForStorage, isCloudPreparedForWorkerWake } from '../domain/services/cloud-prepare.js';
import { buildQueueEnvVars, pubsubQueueResourceIds } from '../domain/services/queue-env.js';

const execFileAsync = promisify(execFile);
import { applyDatabaseAliasImports, retainDatabaseAliasImports } from './engine-database-alias-imports.js';
export { retainDatabaseAliasImports } from './engine-database-alias-imports.js';
import type { CommandContext } from './context.js';
import { buildTokenKey, engineOutsideKeys, federatedReplacement, isBuildTokenKey, optionalOutsideKeys, type EngineSecretStore, type SecretStoreBlocked } from './engine-secrets.js';
import { resourceName } from '../domain/services/resource-names.js';
import { ConvergeExecutor, planRunDocumentSchema, type ActionResult, type PlanRunDocument } from '../domain/plan/converge.executor.js';
import { RunRepository } from '../adapters/db/repositories/run.repository.js';
import { getSecretStore } from '../adapters/secrets/secret-store.js';
import { CloudRunAdapter } from '../adapters/providers/gcp/cloudrun.adapter.js';
import {
  buildCloudRunConfiguration,
  runtimeGrantKey,
  planWithCloudRunRevisionMinimums,
  gcpEngineAuthentication,
  gcpEngineBackend,
  type GcpCloudRunEngineInput,
} from '../adapters/providers/gcp/tofu/gcp-engine.backend.js';
import type { EngineAuthentication, EngineReleaseResult, EngineStateIdentity } from '../domain/ports/infrastructure-engine.port.js';
export type { EngineReleaseResult } from '../domain/ports/infrastructure-engine.port.js';
import { engineSegmentOf } from '../domain/ports/infrastructure-engine.port.js';
import type { PlanAction } from '../domain/plan/plan.types.js';
import { gcpInfrastructureNotes } from '../domain/plan/gcp-infrastructure-notes.js';
import {
  costNotice,
  DATABASE_STAGE_FOLLOWUP_WARNING,
  EXISTING_CLOUD_SQL_SETTINGS_WARNING,
  gcpNextPrerequisiteNotice,
  gcpReleaseStepNotice,
  noServicesDeclaredNotice,
  PlanNoticeCollector,
  suppressNotice,
  technicalNotice,
  type PlanNotice,
} from '../domain/plan/plan-notices.js';
import type { Project } from '../domain/entities/project.entity.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import type { Service } from '../domain/entities/service.entity.js';
import type { ProjectRuntime } from '../domain/spec/project-runtime.js';
import { projectSpecSchema, type EnvironmentSpec, type ProjectSpec } from '../domain/spec/spec.schema.js';
import { parseGitHubRepoFromRemote } from '../lib/git-remote.js';
import { gcpEnvironmentBindingConflict, gcpCredentialsMatchProject, findPinnedGcpConnection } from '../domain/services/gcp-environment-target.js';
import { ConnectionRepository } from '../adapters/db/repositories/connection.repository.js';
import { redactEngineOutput } from '../adapters/engine/opentofu/runner.js';
import {
  executeDatabaseCredential, grantWorkerWakeRead, observeDatabaseCredential,
  type DatabaseCredentialMetadata, type DatabaseCredentialObservation, type DatabaseLogin, type WorkerWakeGrantMetadata,
} from './infrastructure-engine-database.js';
import {
  DOMAIN_DNS_OPERATION, DOMAIN_DNS_REMOVE_OPERATION, DOMAIN_READY_OPERATION, DOMAIN_VERIFY_OPERATION,
  executeDomainAction, planDomain, observeDomainMapping, type DomainPlanActions,
} from './infrastructure-engine-domain.js';
import { getDnsBindingIdentity, getDnsBindingSelection, gcpDomainDnsOwner, ownedGcpDnsDomains, onlyGoogleProofRemains, hasOwnedDnsRecords, prepareDnsEnginePlan } from './dns-engine.js';
import { planRegistrarStage, applyRegistrarStage } from './registrar-stage.js';
import { persistDnsPlanBatch, persistDnsPlanRun, type PreparedDnsEntry } from './dns-hosting.js';
import { verifyDnsTrafficAbsent } from './dns-absence.js';
import { verifyGcpDomainEngineOwnership } from './gcp-domain-ownership.js';
import { dnsZoneIdentity } from '../domain/services/dns-policy.service.js';
import type { DnsZoneIdentity } from '../domain/ports/dns.port.js';

const DOMAIN_OPERATIONS = new Set([DOMAIN_VERIFY_OPERATION, DOMAIN_DNS_OPERATION, DOMAIN_READY_OPERATION, DOMAIN_DNS_REMOVE_OPERATION]);

/**
 * OpenTofu-managed GCP environments.
 *
 * Cloud Run environments always use OpenTofu. OpenTofu owns the
 * Cloud Run services and Secret Manager containers; Hypervibe owns secret values,
 * image builds and releases, health and bindings. The legacy Cloud Run service
 * writer never runs for these environments.
 */
export const ENGINE_SECRET_OPERATION = 'gcpSecretManagerEnsure';
export const ENGINE_RELEASE_OPERATION = 'engineImageRelease';
export const ENGINE_STORAGE_ACCESS_BLOCKER = 'Storage buckets need one more Google Cloud permission for Hypervibe. Approve it with hv_launch approveAccess=true, or run hv_connections provider="cloudrun" action="prepare" gcsAccess="lifecycle" (preview, then confirm).';
export const ENGINE_CACHE_CREDENTIAL_OPERATION = 'gcpCacheCredentialEnsure';
export const ENGINE_STORAGE_S3_KEY_OPERATION = 'gcpStorageS3KeyEnsure';
export const ENGINE_CACHE_URL_KEY = 'REDIS_URL';
export const ENGINE_CACHE_ACCESS_BLOCKER = 'Redis needs one more Google Cloud permission for Hypervibe. Approve it with hv_launch approveAccess=["memorystore"], or run hv_connections provider="cloudrun" action="prepare" memorystoreAccess="lifecycle" (preview, then confirm).';
export const ENGINE_DATABASE_CREDENTIAL_OPERATION = 'gcpDatabaseCredentialEnsure';
export const ENGINE_WORKER_WAKE_GRANT_OPERATION = 'gcpWorkerWakeGrant';
export const ENGINE_WORKER_ACCESS_BLOCKER = 'On-demand workers need one more Google Cloud permission for Hypervibe. Approve it with hv_launch approveAccess=["workers"], or run hv_connections provider="cloudrun" action="prepare" workerAccess="lifecycle" (preview, then confirm).';
export const ENGINE_WORKER_QUEUE_ACCESS_BLOCKER = 'Queue-triggered on-demand workers need Cloud Tasks permission for Hypervibe. Approve it with hv_launch approveAccess=["worker-queue"], or run hv_connections provider="cloudrun" action="prepare" workerAccess="queue" (preview, then confirm).';
/** Hypervibe-owned runtime secret holding the complete database connection URL. */
import { ENGINE_DATABASE_URL_KEY, engineSecretId } from '../domain/services/engine-secret-id.js';
export { ENGINE_DATABASE_URL_KEY, engineSecretId };
/** Google's public sample container, pinned by digest; serves until the first release. */
export const ENGINE_HOLDING_IMAGE = 'us-docker.pkg.dev/cloudrun/container/hello@sha256:1fde53e0b892bff3072b3cac1c0e37178e9c0b98cf0b01e83956915e02b828c7';

// Traffic handoffs (domainTarget) to an engine-managed environment verify its exact live web service.
registerEngineWebServiceResolver(async ({ project, environment, environmentName, service, requireRetainedOwner }) => {
  const spec = new SpecStore().getForInspection(project)?.spec;
  if (!spec) return { unknown: 'The project has no spec.' };
  const context = await resolveEngineContext(createCommandContext(), project, spec, environmentName);
  if ('blocked' in context) return { unknown: context.blocked };
  const binding = ((environment.platformBindings as { services?: Record<string, { serviceId?: string; resourceUid?: string; environmentLabel?: string; releaseIdentityUnknown?: boolean }> }).services ?? {})[service];
  if (!binding?.serviceId) return { unknown: `The target service ${service} has not been created yet.` };
  const observed = await cloudRunGet(await context.adapter.engineAccessToken(), context.gcpProjectId, context.region, binding.serviceId);
  if (observed.state !== 'present') return { unknown: `The target service ${service} could not be read from Cloud Run.` };
  const value = observed.value;
  if (requireRetainedOwner && !retainedGoogleCallbackOwner(binding, value, `projects/${context.gcpProjectId}/locations/${context.region}/services/${binding.serviceId}`, service)) {
    return { unknown: 'The native Google service no longer matches the retained UID, environment and ownership labels.' };
  }
  if (!value.uri || !value.uid) return { unknown: `Cloud Run could not verify the native identity and HTTPS endpoint for ${service}.` };
  const latestRevisionReady = value.terminalCondition?.state === 'CONDITION_SUCCEEDED'
    && Boolean(value.latestReadyRevision) && value.latestReadyRevision === value.latestCreatedRevision;
  return { latestRevisionReady, provider: 'cloudrun', providerProjectId: context.gcpProjectId, providerEnvironmentId: context.region, serviceId: binding.serviceId, resourceUid: value.uid, url: value.uri };
});

export function engineSecretKeys(spec: ProjectSpec, environmentName: string): string[] {
  return Object.entries(spec.secrets)
    .filter(([, secret]) => secret.ownership === 'hypervibe' && secret.environments.includes(environmentName))
    .map(([key]) => key)
    .sort();
}

function labelValue(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 63);
}

export interface MigrationCopyEvidence {
  copiedAt?: string;
  database?: { tables: number; rows: string; match: boolean; differences: string[]; restoreWarnings: number };
  storage?: Array<{ name: string; files: number; bytes: number; match: boolean; downloadVerifiedFor?: string; firstVerifiedAt?: string }>;
}

export interface EngineBinding {
  databaseHost?: HostReceipt;
  kind?: 'opentofu';
  /**
   * Read through gcpDatabaseLocation, never directly. `gcpProjectId` and `databaseName` are recorded only when
   * the database is not the environment's own instance; without them it is instance `instanceName` in the
   * environment's project, database `app`.
   */
  database?: NonNullable<GcpDatabaseBinding['database']> & { connectionName?: string };
  domains?: string[];
  /** Retained before attempting a mapping, including cancellation before DNS starts. */
  httpsFrontend?: FrontendReceipt;
  domainClaims?: Record<string, { zone: DnsZoneIdentity; connectionScope?: string; owner?: string }>;
  storage?: string[];
  cache?: { instanceName: string };
  queues?: string[];
  /** Native IDs retained across teardown attempts until Google confirms removal. */
  teardownResourceIds?: string[];
  /** Cloud Run job that runs the release command. */
  releaseJob?: string;
  releaseJobIdentity?: GcpReleaseIdentity;
  /** Access IDs of storage HMAC keys that were created but not fully stored; each is deleted before another is created. Not secret. */
  unpublishedHmacKeys?: string[];
  /** A release command run that was started and not yet seen to finish; reconciled before another start. */
  releaseRun?: PendingJobRun;
  /** Only the approved paused-source copy can resume these release effects. */
  cutoverRelease?: { id: string; fingerprint: string; source: ReleaseSource['summary']; images: Record<string, string>; command?: JobRunResult };
  /** IAM database user that was granted read access for on-demand worker wakers. */
  workerWakeGrant?: string;
  /** When that grant was made; a later data copy replaces the tables and drops it. */
  workerWakeGrantAt?: string;
  /** Runtime secrets copied from a migration source into Secret Manager. */
  importedSecrets?: string[];
  /** Import names awaiting approved container creation and direct value transfer. */
  pendingImportedSecrets?: string[];
  /** Former database alias imports, kept in their existing containers and excluded from runtime settings. */
  retainedDatabaseAliasImports?: string[];
  /** Container identities tracked in the environment engine state. */
  secrets?: string[];
  /** Local ownership evidence for the native generation of each confirmed per-secret IAM member. */
  runtimeSecretGrantOrigins?: Record<string, Pick<ReviewedRuntimeSecretGrant, 'name' | 'createTime'>>;
  /** Non-secret credential metadata bound to an acknowledged exact Secret Manager version. */
  secretMetadata?: Record<string, { gcpProjectId: string; version: string; labels: Record<string, string> }>;
  /** Keyless CI release trust granted for this exact repository. */
  ci?: { repository: string; trust?: string; provider: string; releaseIdentity: string; imageRepository?: string };
  /** Current copy evidence is cleared before replacement; prior evidence is historical only. */
  migration?: MigrationCopyEvidence & {
    from: string;
    sourceMajor?: number;
    copyAttempt?: { id: string; startedAt: string; status: 'incomplete' | 'complete' };
    release?: { commit: string; specRevision: number; status: 'pending' } | { commit: string; specRevision: number; status: 'complete'; urls: Record<string, string> };
    finalCopy?: import('./migration-cutover-readiness.js').FinalCopyReceipt;
    previousCopy?: MigrationCopyEvidence;
  };
}

function retainedImportConflict(environmentName: string, retainedIds: Set<string>, keys: string[]): string | undefined {
  const reused = keys.find(key => retainedIds.has(engineSecretId(environmentName, key)));
  if (reused) return `Secret name ${reused} belongs to a previous database alias import. Choose a separate name for the new runtime secret.`;
}

// Google grants access by container id. Check names before the planner deduplicates those ids.
function workloadSecretConflict(spec: ProjectSpec, environmentName: string, imports: EngineBinding): string | undefined {
  return resolveEnvironmentWorkloadAccess(spec, environmentName, {
    importedSecrets: imports.importedSecrets,
    pendingImportedSecrets: imports.pendingImportedSecrets,
    secretContainerId: engineSecretId,
  }).problems.find((problem) => problem.code === 'secret_id_collision')?.message;
}

export { engineBucketName } from '../domain/services/resource-names.js';

export interface EngineContext {
  adapter: CloudRunAdapter;
  environment: Environment;
  gcpProjectId: string;
  /** Project ID for scoped setup state, absent when using the existing repository setup. */
  preparationProjectId?: string;
  region: string;
  runtimeServiceAccountEmail: string;
  /** The base project account invokes scheduled Workflows for an isolated environment. */
  schedulerServiceAccountEmail?: string;
  ciReleaseAccount?: string;
  auth: EngineAuthentication;
  state: EngineStateIdentity;
}

export async function engineGcpAdapter(project: Pick<Project, 'gitRemoteUrl'> & Partial<Pick<Project, 'id' | 'name'>>, target?: string | EnvironmentSpec['hosting'], selectedEnvironment?: Environment | null): Promise<CloudRunAdapter | undefined> {
  const environmentProjectId = typeof target === 'string' ? target : target?.gcpProjectId;
  const hostingPin = typeof target === 'object' && target.provider === 'cloudrun' && Boolean(environmentProjectId);
  const repository = parseGitHubRepoFromRemote(project.gitRemoteUrl);
  if (!repository) return undefined;
  const connections = new ConnectionRepository();
  const connection = environmentProjectId
    ? findPinnedGcpConnection(connections, getSecretStore(), ['cloudrun'], project.gitRemoteUrl, environmentProjectId, hostingPin)
    : connections.findByProviderAndScope('cloudrun', repository);
  if (hostingPin && connection && connection.status !== 'verified') {
    throw new HvError('VALIDATION', 'Verify the saved Cloud Run connection for the selected Google project before continuing.');
  }
  // Preserve portable operator access when no explicit project key was saved.
  if (project.id && project.name && (!connection || connection.status !== 'verified' || environmentProjectId && connection.scope === repository)) {
    const projectName = project.name;
    const environments = selectedEnvironment?.platformBindings.projectState ? [selectedEnvironment] : new EnvironmentRepository().findByProjectId(project.id);
    const eligible = environments.flatMap(environment => {
      if (!environment.platformBindings.projectState) return [];
      const binding = projectStateBindingSchema.parse(environment.platformBindings.projectState);
      if (binding.stage !== 'active' || binding.store.provider !== 'gcp' || !binding.googleOperator ||
        environmentProjectId && environmentProjectId !== binding.store.project) return [];
      const { store, googleOperator } = binding;
      // Verify the repository, selected environment and deterministic store before an identity exchange.
      withProjectState({env:{},redact:[]}, environment, repository, {provider:'gcp', project:store.project, region:store.region}, projectName);
      return [{store, googleOperator}];
    });
    const target = eligible[0];
    // The computer that holds this very deployment account's key uses it. Signing in as that account through
    // a personal Google sign-in is for teammates without the key, and needs a grant the key holder may not have.
    const holdsKey = () => {
      if (!target || !environmentProjectId || connection?.status !== 'verified') return false;
      const saved = getSecretStore().decryptObject<Record<string, unknown>>(connection.credentialsEncrypted);
      if (!gcpCredentialsMatchProject(saved, environmentProjectId) || typeof saved.credentials !== 'string') return false;
      try { return (JSON.parse(saved.credentials) as { client_email?: unknown }).client_email === target.googleOperator.deployment.email; } catch { return false; }
    };
    if (target && !holdsKey()) {
      if (eligible.some(e => e.store.project !== target.store.project || e.googleOperator.deployment.id !== target.googleOperator.deployment.id ||
        e.googleOperator.runtime.id !== target.googleOperator.runtime.id)) return undefined;
      const adapter = new CloudRunAdapter();
      await adapter.connectProjectOperator(target.store.project, target.store.region, target.googleOperator.deployment.email, target.googleOperator.runtime.email,
        async scope => googleOperatorToken(target.googleOperator, await getDefaultAdminAccessToken(), scope));
      return adapter;
    }
  }
  if (connection?.status !== 'verified') return undefined;
  const credentials = getSecretStore().decryptObject<Record<string, unknown>>(connection.credentialsEncrypted);
  if (environmentProjectId && !gcpCredentialsMatchProject(credentials, environmentProjectId)) {
    if (!hostingPin) return undefined;
    throw new HvError('VALIDATION', 'The saved Cloud Run connection does not identify the selected Google project. Verify its deployment identity before continuing.');
  }
  const adapter = new CloudRunAdapter();
  await adapter.connect(credentials, connections.onCredentialRejected(connection));
  if (adapter.usesProjectOperator) await adapter.engineAccessToken();
  return adapter;
}

export function gcpEnvironmentState(environment: Environment): EngineStateIdentity {
  return { provider: 'gcp', projectId: environment.projectId, environmentId: environment.id, partition: 'environment' };
}

/** Older releases could leave private state behind before recording its Google project. */
export function gcpUnboundStateConflict(environment: Environment | null, selectedProjectId?: string): string | undefined {
  if (!selectedProjectId || !environment || environment.platformBindings.projectId) return;
  const paths = engineStatePaths(gcpEnvironmentState(environment));
  try {
    if (!statSync(paths.statePath, { throwIfNoEntry: false })) return;
  } catch {
    return `Cannot check the existing OpenTofu state for ${environment.name}. Restore access to its private state before selecting a Google Cloud project.`;
  }
  return `Environment ${environment.name} has existing OpenTofu state with no recorded Google Cloud project. Recover its original project binding or choose a fresh migration target.`;
}

/**
 * Names of queues, services and buckets that OpenTofu would delete from an environment's state although no
 * declared resource maps them. Only a resource's own address names it; companions (IAM members, schedules)
 * are covered once their owner is retired. Underscores come back as hyphens, which maps to the same address.
 */
export function strayStateResources(unmanagedDeletes: string[]): { queues: string[]; services: string[]; storage: string[] } {
  const names = (pattern: RegExp) => [...new Set(unmanagedDeletes.map((address) => pattern.exec(address)?.[1]).filter((key): key is string => Boolean(key)))]
    .map((key) => key.replace(/_/g, '-'));
  return {
    queues: names(/^google_pubsub_(?:topic|subscription|topic_iam_member|subscription_iam_member)\.queue_([a-z0-9_]+?)(?:_publisher|_subscriber)?$/),
    services: names(/^google_cloud_run_v2_(?:service|worker_pool|job)\.([a-z0-9_]+)$/),
    storage: names(/^google_storage_bucket\.storage_([a-z0-9_]+)$/),
  };
}

export async function resolveEngineContext(
  ctx: CommandContext,
  project: Project,
  spec: ProjectSpec,
  environmentName: string
): Promise<EngineContext | { blocked: string }> {
  const environmentSpec = spec.environments[environmentName]!;
  const environmentProjectId = gcpEnvironmentProject(spec, environmentName,
    name => ctx.repos.environments.findByProjectAndName(project.id, name)?.platformBindings);
  const region = googleHostingRegion(environmentSpec);
  const existing = ctx.repos.environments.findByProjectAndName(project.id, environmentName);
  if (environmentProjectId) {
    const conflict = gcpEnvironmentBindingConflict(existing?.platformBindings, environmentProjectId, region)
      ?? gcpUnboundStateConflict(existing, environmentProjectId);
    if (conflict) return { blocked: conflict };
  }
  let adapter;
  try { adapter = await engineGcpAdapter(project, { ...environmentSpec.hosting, gcpProjectId: environmentProjectId }, existing); }
  catch (error) { return { blocked: error instanceof Error ? error.message : 'Google project sign-in could not be verified.' }; }
  if (!adapter) {
    if (environmentProjectId) return { blocked: `Run hv_launch for ${environmentName} to connect its selected Google Cloud project ${environmentProjectId}.` };
    return { blocked: 'This project has no Google Cloud connection of its own yet. Run hv_launch (or hv_connections action="bootstrap") to set one up.' };
  }
  adapter.configureTarget({ region });
  const connection = adapter.engineConnection();
  if (!environmentProjectId) {
    const conflict = gcpEnvironmentBindingConflict(existing?.platformBindings, connection.projectId, region,
      { project: project.name, environment: environmentName });
    if (conflict) return { blocked: conflict };
  }
  if (!connection.runtimeServiceAccountEmail) {
    return { blocked: 'The GCP connection has no separate runtime identity. Re-run the GCP bootstrap so services never run as the deployment identity.' };
  }
  if (needsGcpRuntime(ctx, project, spec, environmentName, connection.projectId, existing)) {
    return { blocked: gcpRuntimeSecretScopeBlocker(spec, environmentName)
      ?? `Run hv_launch to prepare the runtime account for ${environmentName} in Google project ${connection.projectId}.` };
  }
  const environment = existing ?? ctx.repos.environments.create({ projectId: project.id, name: environmentName });
  const bindings = environment.platformBindings as { provider?: string; projectId?: string; environmentId?: string; engine?: { kind?: string } };
  if (bindings.projectId && (bindings.projectId !== connection.projectId || bindings.environmentId !== region)) {
    return { blocked: `Environment ${environmentName} is bound to ${bindings.projectId}/${bindings.environmentId}, not ${connection.projectId}/${region}. Hypervibe will not move it implicitly.` };
  }
  const services = (environment.platformBindings as { services?: Record<string, unknown> }).services ?? {};
  if (Object.keys(services).length > 0 && bindings.engine?.kind !== 'opentofu') {
    return { blocked: `Environment ${environmentName} has old GCP service bindings without OpenTofu ownership. Hypervibe cannot safely change those resources; explicit adoption is unavailable.` };
  }
  let auth: EngineAuthentication;
  try {
    auth = gcpEngineAuthentication(connection);
  } catch (error) {
    return { blocked: error instanceof Error ? error.message : String(error) };
  }
  const runtime = gcpRuntimeBinding(environment, connection.projectId);
  return {
    adapter,
    environment,
    gcpProjectId: connection.projectId,
    preparationProjectId: gcpPreparationProjectId(project, environmentProjectId, environmentSpec.hosting.gcpProjectId),
    region,
    runtimeServiceAccountEmail: runtime?.email ?? connection.runtimeServiceAccountEmail,
    ...(runtime && { schedulerServiceAccountEmail: connection.runtimeServiceAccountEmail }),
    ...(runtime?.ci && environmentSpec.deploy?.strategy === 'branch' && {
      ciReleaseAccount: `${scopedCiId(environment.id)}@${connection.projectId}.iam.gserviceaccount.com`,
    }),
    auth: withProjectState(auth, environment, parseGitHubRepoFromRemote(project.gitRemoteUrl), { provider: 'gcp', project: connection.projectId, region }, project.name, recordProjectStateLineage(ctx, environment.id)),
    state: gcpEnvironmentState(environment),
  };
}

export function serviceResourceName(context: EngineContext, environmentName: string, serviceName: string): string {
  const binding = (context.environment.platformBindings as { services?: Record<string, WorkloadAddress> }).services?.[serviceName];
  const bound = hostingWorkloadTarget(binding, 'recovery')?.resource;
  return bound ?? resourceName(serviceName, { maxLength: 49, scope: [context.gcpProjectId, environmentName] });
}

/** The optional bucket settings a storage entry asks for; absent settings add nothing to the engine input. */
export function gcpStorageSettings(storage: { versioning?: boolean; browserUploads?: boolean; autoTiering?: boolean }): { versioning?: true; browserUploads?: true; autoTiering?: true } {
  return {
    ...(storage.versioning ? { versioning: true as const } : {}),
    ...(storage.browserUploads ? { browserUploads: true as const } : {}),
    ...(storage.autoTiering ? { autoTiering: true as const } : {}),
  };
}

function frontendBudgetProblem(ctx: CommandContext, project: Project, spec: ProjectSpec) {
  if (spec.googleRoutingBudgetUsd === undefined) return;
  const held = ctx.repos.environments.findByProjectId(project.id)
    .filter(env => (env.platformBindings.engine as EngineBinding | undefined)?.httpsFrontend).map(env => env.name);
  return googleRoutingBudgetProblem(spec, held);
}

export function buildEngineInput(spec: ProjectSpec, environmentName: string, context: Pick<EngineContext, 'gcpProjectId' | 'region' | 'runtimeServiceAccountEmail'> & {
  schedulerServiceAccountEmail?: string;
  ciReleaseAccount?: string;
  resourceNameFor: (service: string) => string;
  databaseWired?: boolean;
  cacheWired?: boolean;
  /** Storage names whose S3-compatible access key has been published. */
  s3WiredStorage?: string[];
  /** Keys of secrets imported from a migration source. */
  importedSecrets?: string[];
  /** Exact secret versions to pin; a new version then rolls services through a reviewed update. */
  secretVersions?: Record<string, string>;
  /**
   * Services that run as their own identity because a secret is limited to them (service -> email).
   * Every other service, and the release command unless it borrows one of these, runs as the shared runtime identity.
   */
  serviceIdentities?: Record<string, string>;
}): GcpCloudRunEngineInput {
  const environmentSpec = spec.environments[environmentName]!;
  const workloadAccess = resolveEnvironmentWorkloadAccess(spec, environmentName, {
    importedSecrets: context.importedSecrets,
  });
  // A package token is for image builds only; running services never receive it.
  const aliasKeys = databaseEnvAliasKeys(environmentSpec);
  const imports = (context.importedSecrets ?? []).filter(key => !isBuildTokenKey(key) && !aliasKeys.has(key));
  const connectionKeys = [
    ...(context.databaseWired ? [ENGINE_DATABASE_URL_KEY] : []),
    ...(context.cacheWired ? [ENGINE_CACHE_URL_KEY] : []),
  ];
  const appCandidateKeys = [...engineSecretKeys(spec, environmentName), ...imports];
  // A secret that names services goes only to them; the release command borrows one service's set below.
  const secretEnvFor = (service: string) => {
    const workload = workloadAccess.workloads[service];
    const allowedAppSecrets = new Set([
      ...(workload?.storedAppSecrets ?? []),
      ...(workload?.importedAppSecrets ?? []),
    ]);
    const keys = [
      ...appCandidateKeys.filter((key) => allowedAppSecrets.has(key)),
      ...connectionKeys,
    ];
    return Object.fromEntries(keys
      .filter((key) => context.secretVersions?.[key])
      .map((key) => [key, { secretId: engineSecretId(environmentName, key), version: context.secretVersions?.[key] ?? 'latest' }]));
  };
  // S3-compatible keys go only to the services that use that bucket.
  const s3SecretEnvFor = (service: string) => Object.fromEntries(
    (workloadAccess.workloads[service]?.managedConnections.s3Storage ?? [])
      .filter((storageName) => context.s3WiredStorage?.includes(storageName))
      .flatMap((storageName) => S3_COMPATIBLE_SECRET_KEYS.map((key) => {
        const secretKey = `${storageName}_${key}`;
        return [key, { secretId: engineSecretId(environmentName, secretKey), version: context.secretVersions?.[secretKey] ?? 'latest' }];
      }))
  );
  const services = Object.entries(environmentSpec.services).sort(([a], [b]) => a.localeCompare(b)).map(([name, service]) => {
      const workload = service.workloadKind === 'cron' ? 'job' as const : service.workloadKind === 'worker' ? 'worker' as const : 'web' as const;
      const secretEnv = { ...secretEnvFor(name), ...s3SecretEnvFor(name) };
      const databaseRef = context.databaseWired && secretEnv[ENGINE_DATABASE_URL_KEY];
      if (databaseRef) {
        // Cloud SQL's login connects directly over its socket. Both supported alias sources use that pinned reference.
        const aliases = buildDatabaseAliasEnvVars({ DATABASE_URL: databaseRef, DIRECT_URL: databaseRef }, service.databaseEnvAliases);
        for (const [alias, reference] of Object.entries(aliases)) {
          if (Object.hasOwn(secretEnv, alias) || alias === 'CLOUD_SQL_CONNECTION_NAME' || alias === 'PGHOST') {
            throw new Error(`Service ${name}'s database alias ${alias} conflicts with a managed runtime variable.`);
          }
          secretEnv[alias] = reference;
        }
      }
      const federatedEnv = federatedRuntimeEnvVarsForService(spec, environmentName, name, { gcpProjectId: context.gcpProjectId });
      for (const key of Object.keys(federatedEnv)) {
        if (Object.hasOwn(environmentSpec.envVars, key) || Object.hasOwn(secretEnv, key)) {
          throw new Error(`Service ${name}'s federated variable ${key} conflicts with an existing environment variable or secret.`);
        }
      }
      return {
        logicalName: name,
        resourceName: context.resourceNameFor(name),
        workload,
        initialImage: ENGINE_HOLDING_IMAGE,
        runtimeServiceAccountEmail: context.serviceIdentities?.[name] ?? context.runtimeServiceAccountEmail,
        // Queue names follow the shared Pub/Sub contract so apps see the same variables on every path.
        env: { ...buildQueueEnvVars({ environmentSpec, environment: { name: environmentName, platformBindings: { projectId: context.gcpProjectId } }, backend: environmentSpec.queues ? 'pubsub' : undefined, gcpProjectId: context.gcpProjectId }), ...environmentSpec.envVars, ...federatedEnv },
        secretEnv,
        public: service.public ?? workload === 'web',
        ...(service.gcpIap && { iap: true as const }),
        ...(service.healthCheckPath ? { healthCheckPath: service.healthCheckPath } : {}),
        ...(service.cpu ? { cpu: service.cpu } : {}),
        ...(service.memory ? { memory: service.memory } : {}),
        ...(workload === 'web' && service.alwaysOn ? { alwaysOn: true } : {}),
        ...(service.workerPaused ? { minInstances: 0 } : service.minInstances !== undefined ? { minInstances: service.minInstances } : {}),
        ...(service.maxInstances !== undefined ? { maxInstances: service.maxInstances } : {}),
        ...(workload === 'web' && service.concurrency !== undefined ? { concurrency: service.concurrency } : {}),
        ...(workload === 'worker' && service.onDemand ? { pendingWorkQuery: service.onDemand.pendingWorkQuery } : {}),
        ...(workload === 'worker' && isQueueOnDemandWorker(service) ? { queueOnDemand: true } : {}),
        ...(workload === 'job' ? {
          schedule: service.cronSchedule, timeZone: service.timeZone ?? 'UTC', jobCommand: service.startCommand,
          ...(service.cronPaused !== undefined ? { cronPaused: service.cronPaused } : {}),
        } : {}),
        ...(service.extensions && Object.keys(service.extensions).length ? { extensions: service.extensions } : {}),
      };
    });
  // The release command runs with the web service's configuration (secrets, database, storage),
  // so it never holds a secret that is limited to other services.
  const command = releaseCommandFor(environmentSpec);
  const primaryName = workloadAccess.releaseJob?.inheritedFrom;
  const primary = services.find(service => service.logicalName === primaryName);
  return {
    ...(environmentSpec.billingExport ? { labelForBillingExport: true as const } : {}),
    ...(environmentSpec.spendWarning ? { spendWarning: environmentSpec.spendWarning,
      budgetDisplayName: `Hypervibe ${spec.project} / ${environmentName}`.slice(0, 60).replace(/[$%]\{/g, '(') } : {}),
    projectId: context.gcpProjectId,
    region: context.region,
    ...(context.schedulerServiceAccountEmail ? {
      gcpRuntimeSecretGrants: 'per-secret' as const, isolatedRuntime: true as const, schedulerServiceAccountEmail: context.schedulerServiceAccountEmail,
    } : environmentSpec.hosting.gcpRuntimeSecretGrants ? { gcpRuntimeSecretGrants: environmentSpec.hosting.gcpRuntimeSecretGrants } : {}),
    ...(context.ciReleaseAccount && { ciReleaseAccount: context.ciReleaseAccount }),
    services,
    ...(command && primary ? { releaseJob: {
      ...primary, logicalName: 'release', resourceName: context.resourceNameFor('release-command'), workload: 'worker' as const,
      public: false, jobCommand: command, healthCheckPath: undefined,
    } } : {}),
  };
}

/** The reviewed migration command run before each release, when the spec asks for one. */
export function releaseCommandFor(environmentSpec: EnvironmentSpec): string | undefined {
  return environmentSpec.migrations?.mode === 'releaseCommand' ? environmentSpec.migrations.command?.trim() || undefined : undefined;
}

// ---------------------------------------------------------------- Secret Manager (Hypervibe-owned)

type Observed<T> = { state: 'present'; value: T } | { state: 'absent' } | { state: 'unknown'; reason: string };

interface ObservedSecret { resourceName?: string; labels: Record<string, string>; containerLabels?: Record<string, string>; empty?: true; hasEnabledVersion: boolean; latestVersion?: string }

export async function observeSecret(token: string, gcpProjectId: string, secretId: string): Promise<Observed<ObservedSecret>> {
  const read = await readSecretContainer(token, gcpProjectId, secretId);
  if (read.state !== 'present') return read;
  const { resourceName, labels: containerLabels, hasEnabledVersion, latestVersionName: latestVersion } = read.value;
  if (!read.value.hasVersion) return { state: 'present', value: { resourceName, labels: containerLabels, hasEnabledVersion: false, empty: true } };
  // Credential metadata Hypervibe recorded for this exact version replaces the container's labels.
  const environment = containerLabels['hv-environment'] ? new EnvironmentRepository().findById(containerLabels['hv-environment']) : undefined;
  const metadata = (environment?.platformBindings as { engine?: EngineBinding } | undefined)?.engine?.secretMetadata?.[secretId];
  if (metadata && (metadata.gcpProjectId !== gcpProjectId || metadata.version !== latestVersion)) {
    return { state: 'unknown', reason: `Secret ${secretId} has an unrecognized version; its credential metadata cannot be reused. Inspect the interrupted value write before retrying.` };
  }
  return { state: 'present', value: { resourceName, labels: metadata ? { ...metadata.labels, 'managed-by': containerLabels['managed-by']!, 'hv-environment': containerLabels['hv-environment']! } : containerLabels, containerLabels,
    hasEnabledVersion,
    ...(latestVersion && /^[1-9][0-9]*$/.test(latestVersion) ? { latestVersion } : {}) } };
}

/** The container alone: who owns it. Says nothing about its versions. */
async function observeSecretContainer(token: string, gcpProjectId: string, secretId: string): Promise<Observed<ObservedSecret>> {
  const read = await readSecretContainer(token, gcpProjectId, secretId);
  if (read.state !== 'present') return read;
  return { state: 'present', value: { resourceName: read.value.resourceName, labels: read.value.labels, containerLabels: read.value.labels, hasEnabledVersion: read.value.hasEnabledVersion } };
}

function listEngineSecrets(token: string, gcpProjectId: string, environmentId: string): Promise<Observed<string[]>> {
  return listSecretIds(token, gcpProjectId, `labels.managed-by=hypervibe AND labels.hv-environment=${labelValue(environmentId)}`);
}

async function ensureSecret(token: string, action: PlanAction): Promise<ActionResult> {
  const { gcpProjectId, secretId, labels } = action.metadata as { gcpProjectId: string; secretId: string; labels: Record<string, string> };
  const observed = await observeSecret(token, gcpProjectId, secretId);
  if (observed.state === 'unknown') return { success: false, status: 'blocked', message: observed.reason };
  if (observed.state === 'present') {
    if (observed.value.labels['managed-by'] !== 'hypervibe' || observed.value.labels['hv-environment'] !== labels['hv-environment']) {
      return { success: false, status: 'blocked', message: `Secret ${secretId} exists but is not owned by this Hypervibe environment.` };
    }
    if (observed.value.hasEnabledVersion) return { success: true, message: `Secret ${secretId} already has a value; it was preserved.` };
  } else {
    return { success: false, status: 'blocked', message: `Secret container ${secretId} is absent. Run hv_plan and apply its OpenTofu container action first.` };
  }
  // Hypervibe generates and writes the value; it never enters plans, engine state or output.
  const value = crypto.randomBytes(32).toString('base64url');
  let added: Response;
  try {
    added = await addSecretVersion(token, gcpProjectId, secretId, value);
  } catch {
    return { success: false, status: 'pending', message: `The value write for ${secretId} has an unknown outcome. Run hv_plan again to observe it before retrying.` };
  }
  if (!added.ok) return { success: false, message: `Writing the value of ${secretId} failed (HTTP ${added.status}).`, error: `HTTP ${added.status}` };
  const verified = await observeSecret(token, gcpProjectId, secretId);
  if (verified.state !== 'present' || !verified.value.hasEnabledVersion) {
    return { success: false, status: 'pending', message: `Secret ${secretId} was written but could not be verified yet.` };
  }
  return { success: true, message: `Secret ${secretId} was created with a Hypervibe-generated value.` };
}

// ---------------------------------------------------------------- Database login (Hypervibe-owned)

/** Records only non-secret operational metadata; the engine owns container metadata. */
export function recordSecretVersionMetadata(gcpProjectId: string, secretId: string, version: string, labels: Record<string, string>): boolean {
  const repo = new EnvironmentRepository();
  const environment = repo.findById(labels['hv-environment'] ?? '');
  if (!environment || !/^[1-9][0-9]*$/.test(version)) return false;
  const engine = (environment.platformBindings as { engine?: EngineBinding }).engine ?? {};
  repo.updatePlatformBindings(environment.id, { engine: { ...engine,
    secretMetadata: { ...engine.secretMetadata, [secretId]: { gcpProjectId, version, labels } } } });
  return true;
}

/** Google Secret Manager as an environment's secret store. */
async function matchesSecretPath(token: string, projectId: string, secretId: string, name?: string) {
  if (name === 'projects/' + projectId + '/secrets/' + secretId) return true;
  const number = /^projects\/([1-9][0-9]*)\/secrets\//.exec(name ?? '')?.[1];
  return !!number && name === 'projects/' + number + '/secrets/' + secretId
    && number === await readGcpProjectNumber(token, projectId);
}

export async function gcpSecretStore(ctx: CommandContext, project: Project, spec: ProjectSpec, environmentName: string): Promise<EngineSecretStore | SecretStoreBlocked> {
  const context = await resolveEngineContext(ctx, project, spec, environmentName);
  if ('blocked' in context) return context;
  const labels = { 'managed-by': 'hypervibe', 'hv-environment': labelValue(context.environment.id), 'hv-imported': 'true' };
  const observe: EngineSecretStore['observe'] = async (key) => {
    const secretId = engineSecretId(environmentName, key);
    const observed = await observeSecret(await context.adapter.engineAccessToken(), context.gcpProjectId, secretId);
    if (observed.state === 'unknown') return { unknown: observed.reason };
    if (observed.state === 'absent') return { unknown: `${environmentName} has nowhere to save ${key} yet. A plan creates it.`,
      nextCall: infrastructurePlanCall(project.name, spec, environmentName) };
    const ownership = observed.value.containerLabels ?? observed.value.labels;
    if (ownership['managed-by'] !== 'hypervibe' || ownership['hv-environment'] !== labels['hv-environment']) {
      return { unknown: `Secret ${secretId} is not owned by this Hypervibe environment.` };
    }
    return observed.value.hasEnabledVersion && observed.value.latestVersion ? 'present' : 'absent';
  };
  // Finish approved container creation before asking the user to paste private values.
  // This also covers explicit key requests, which can bypass the missing-value scan.
  const binding = (context.environment.platformBindings as { engine?: EngineBinding }).engine;
  const imports = retainDatabaseAliasImports(binding ?? {}, databaseEnvAliasKeys(spec.environments[environmentName]!));
  const outside = engineOutsideKeys(spec, environmentName, imports.importedSecrets);
  const retainedIds = new Set(imports.retainedDatabaseAliasImports?.map(key => engineSecretId(environmentName, key)));
  const conflict = workloadSecretConflict(spec, environmentName, imports) ?? retainedImportConflict(environmentName, retainedIds, outside);
  if (conflict) return { blocked: conflict };
  for (const key of outside) {
    const observed = await observe(key);
    if (typeof observed === 'object') return { blocked: observed.unknown, ...(observed.nextCall && { nextCall: observed.nextCall }) };
  }
  const canInitialize = async (key: string) => {
    const scope = await gcpSecretScopeGate(ctx, project, spec, environmentName, { gcpProjectId: context.gcpProjectId,
      runtimeServiceAccountEmail: context.runtimeServiceAccountEmail, accessToken: () => context.adapter.engineAccessToken(),
      runtimeSecretGrantOrigins: binding?.runtimeSecretGrantOrigins });
    return !scope.blocked && !scope.unlocked?.includes(key);
  };
  return {
    name: 'Google Secret Manager', observe,
    nativeSecretId: key => `projects/${context.gcpProjectId}/secrets/${engineSecretId(environmentName, key)}`,
    copyVersion: async key => {
      const id = engineSecretId(environmentName, key);
      const token = await context.adapter.engineAccessToken();
      const observed = await observeSecret(token, context.gcpProjectId, id);
      if (observed.state !== 'present' || observed.value.labels['managed-by'] !== 'hypervibe'
        || observed.value.labels['hv-environment'] !== labels['hv-environment']
        || !await matchesSecretPath(token, context.gcpProjectId, id, observed.value.resourceName)) return undefined;
      if (observed.value.empty) return await canInitialize(key) ? null : undefined;
      return observed.value.hasEnabledVersion && observed.value.labels['hv-imported'] === 'true' ? observed.value.latestVersion : undefined;
    },
    readVersion: async (key, version) => {
      const token = await context.adapter.engineAccessToken();
      const id = engineSecretId(environmentName, key);
      const container = await readSecretContainer(token, context.gcpProjectId, id);
      if (container.state !== 'present' || container.value.labels['managed-by'] !== 'hypervibe'
        || container.value.labels['hv-environment'] !== labels['hv-environment']
        || !await matchesSecretPath(token, context.gcpProjectId, id, container.value.resourceName) || !container.value.hasEnabledVersion
        || container.value.latestVersionName !== version) return undefined;
      const current = await readSecretVersionValue(token, context.gcpProjectId, id, version, container.value.resourceName + '/versions/' + version);
      return current.state === 'present' ? { value: current.value } : undefined;
    },
    writeInitial: async (key, value, stillCurrent) => {
      if (!await canInitialize(key)) return 'The destination access limits are not verified.';
      const failure = await writeSecretVersion(await context.adapter.engineAccessToken(), context.gcpProjectId,
        engineSecretId(environmentName, key), labels, value, () => stillCurrent() ? undefined :
          { success: false, status: 'blocked', message: 'The reviewed environment changed.' }, { requireEmpty: true });
      return failure?.message;
    },
    inspectValueHash: async key => {
      const token = await context.adapter.engineAccessToken();
      const id = engineSecretId(environmentName, key);
      const container = await readSecretContainer(token, context.gcpProjectId, id);
      if (container.state !== 'present' || container.value.labels['managed-by'] !== 'hypervibe'
        || container.value.labels['hv-environment'] !== labels['hv-environment']
        || !container.value.resourceName.endsWith('/secrets/' + id)) return undefined;
      if (!container.value.hasVersion) return null;
      if (!container.value.hasEnabledVersion || !container.value.latestVersionName) return undefined;
      const current = await readSecretVersionValue(token, context.gcpProjectId, id, container.value.latestVersionName,
        container.value.resourceName + '/versions/' + container.value.latestVersionName);
      return current.state === 'present' ? hashEnvValue(current.value) : undefined;
    },
    write: async (key, value) => (await writeSecretVersion(await context.adapter.engineAccessToken(), context.gcpProjectId, engineSecretId(environmentName, key), labels, value))?.message,
    read: async (key) => {
      const response = await accessLatestSecretVersion(await context.adapter.engineAccessToken(), context.gcpProjectId, engineSecretId(environmentName, key));
      if (!response.ok) return { error: `Secret Manager returned HTTP ${response.status}.` };
      const data = (await response.json() as { payload?: { data?: string } }).payload?.data;
      return data ? { value: Buffer.from(data, 'base64').toString('utf8') } : { error: 'The secret has no value.' };
    },
  };
}

/**
 * Whether the latest stored version of an owned secret already holds this exact value.
 * Used to settle a write whose response was lost without ever adding a second version.
 * The value is compared in memory only.
 */
async function storedVersionHolding(token: string, gcpProjectId: string, secretId: string, labels: Record<string, string>, value: string): Promise<{ state: 'stored'; version: string } | { state: 'different'; version?: string } | { state: 'unknown' }> {
  try {
    const container = await readSecretContainer(token, gcpProjectId, secretId);
    if (container.state !== 'present' || container.value.labels['managed-by'] !== 'hypervibe' || container.value.labels['hv-environment'] !== labels['hv-environment']) return { state: 'unknown' };
    const version = container.value.latestVersionName;
    if (!container.value.hasVersion || !version) return { state: 'different' };
    const response = await accessLatestSecretVersion(token, gcpProjectId, secretId);
    if (!response.ok) return { state: 'unknown' };
    const data = (await response.json() as { payload?: { data?: string } }).payload?.data;
    if (data === undefined) return { state: 'unknown' };
    return Buffer.from(data, 'base64').toString('utf8') === value ? { state: 'stored', version } : { state: 'different', version };
  } catch {
    return { state: 'unknown' };
  }
}

/** Writes a version only after the approved engine has created the owned container. */
export async function writeSecretVersion(
  token: string, gcpProjectId: string, secretId: string, labels: Record<string, string>, value: string,
  beforeWrite?: () => ActionResult | undefined,
  options?: { requireEmpty: true },
): Promise<ActionResult | undefined> {
  const observed = await observeSecret(token, gcpProjectId, secretId);
  if (options?.requireEmpty && (observed.state !== 'present' || !observed.value.empty
    || !await matchesSecretPath(token, gcpProjectId, secretId, observed.value.resourceName))) {
    return { success: false, status: 'blocked', message: 'Could not confirm an empty destination.' };
  }
  if (observed.state === 'unknown') {
    // An earlier write may have been stored without Hypervibe hearing back. If the stored value is
    // the one being written now, record that version instead of adding another.
    const held = await storedVersionHolding(token, gcpProjectId, secretId, labels, value);
    const blocked = beforeWrite?.();
    if (blocked) return blocked;
    if (held.state === 'stored' && recordSecretVersionMetadata(gcpProjectId, secretId, held.version, labels)) return undefined;
    return { success: false, status: 'blocked', message: observed.reason };
  }
  if (observed.state === 'absent') return { success: false, status: 'blocked', message: `Secret container ${secretId} is absent. Run hv_plan and apply its OpenTofu container action first.` };
  if (observed.value.labels['managed-by'] !== 'hypervibe' || observed.value.labels['hv-environment'] !== labels['hv-environment']) {
    return { success: false, status: 'blocked', message: `Secret ${secretId} is not owned by this Hypervibe environment.` };
  }
  const environment = new EnvironmentRepository().findById(labels['hv-environment'] ?? '');
  if (!environment) return { success: false, status: 'blocked', message: 'The secret environment cannot be verified locally.' };
  const blocked = beforeWrite?.();
  if (blocked) return blocked;
  // A lost addVersion acknowledgement must not let an old generation describe a new value.
  const currentBinding = (environment.platformBindings as { engine?: EngineBinding }).engine ?? {};
  new EnvironmentRepository().updatePlatformBindings(environment.id, { engine: { ...currentBinding, secretMetadata: {
    ...currentBinding.secretMetadata, [secretId]: { gcpProjectId, version: observed.value.latestVersion ?? 'pending', labels: observed.value.labels },
  } } });
  let added: Response;
  try {
    added = await addSecretVersion(token, gcpProjectId, secretId, value);
  } catch {
    // A later editor can advance "latest" before a lost first-write response is reconciled.
    if (options?.requireEmpty) {
      const first = await readSecretVersionValue(token, gcpProjectId, secretId, '1', observed.value.resourceName + '/versions/1');
      if (first.state === 'present' && first.value === value && recordSecretVersionMetadata(gcpProjectId, secretId, '1', labels)) return undefined;
      return { success: false, status: 'pending', message: 'Could not verify the first version. Inspect the destination before retrying.' };
    }
    // The response was lost. Read what is stored to settle it now.
    const held = await storedVersionHolding(token, gcpProjectId, secretId, labels, value);
    if (held.state === 'stored' && held.version !== observed.value.latestVersion && recordSecretVersionMetadata(gcpProjectId, secretId, held.version, labels)) return undefined;
    if (held.state === 'different' && held.version === observed.value.latestVersion) {
      return { success: false, status: 'pending', message: `The value for ${secretId} was not stored (the connection dropped first). It is safe to save it again.` };
    }
    return { success: false, status: 'pending', message: `The value write for ${secretId} has an unknown outcome. Save the same value again: Hypervibe checks what is stored first and does not add a duplicate.` };
  }
  if (!added.ok) return { success: false, message: `Writing ${secretId} failed (HTTP ${added.status}).`, error: `HTTP ${added.status}` };
  const result = await added.json() as { name?: string };
  const prefix = `${observed.value.resourceName}/versions/`;
  const version = result.name?.startsWith(prefix) ? result.name.slice(prefix.length) : undefined;
  if (options?.requireEmpty && version !== '1') {
    return { success: false, status: 'pending', message: 'Another version may have been saved. Inspect the destination before retrying.' };
  }
  if (!version || !recordSecretVersionMetadata(gcpProjectId, secretId, version, labels)) {
    return { success: false, status: 'pending', message: `The new version of ${secretId} could not be recorded with its credential metadata. Inspect the version before retrying.` };
  }
  return undefined;
}

// ---------------------------------------------------------------- Redis URL (Hypervibe-owned)

/** Publishes REDIS_URL from the instance's private address and Google-generated AUTH string. */
async function ensureCacheCredential(token: string, action: PlanAction): Promise<ActionResult> {
  const { gcpProjectId, region, instanceName, secretId, labels } = action.metadata as { gcpProjectId: string; region: string; instanceName: string; secretId: string; labels: Record<string, string> };
  const instanceResponse = await readRedisInstance(token, gcpProjectId, region, instanceName);
  if (instanceResponse.status === 404) return { success: false, status: 'blocked', message: `Redis instance ${instanceName} does not exist yet.` };
  if (!instanceResponse.ok) return { success: false, status: 'blocked', message: `Memorystore returned HTTP ${instanceResponse.status} for ${instanceName}.` };
  const instance = await instanceResponse.json() as { state?: string; host?: string; port?: number; labels?: Record<string, string> };
  if (instance.state !== 'READY' || !instance.host) return { success: false, status: 'pending', message: `Redis instance ${instanceName} is not ready yet.` };
  if (instance.labels?.['managed-by'] !== 'hypervibe') return { success: false, status: 'blocked', message: `Redis instance ${instanceName} is not managed by Hypervibe.` };
  const authResponse = await readRedisAuthString(token, gcpProjectId, region, instanceName);
  if (!authResponse.ok) return { success: false, status: 'blocked', message: `Reading the Redis AUTH string returned HTTP ${authResponse.status}.` };
  const authString = (await authResponse.json() as { authString?: string }).authString;
  if (!authString) return { success: false, status: 'pending', message: `Redis instance ${instanceName} has no AUTH string yet.` };
  const failure = await writeSecretVersion(token, gcpProjectId, secretId, labels, `redis://:${encodeURIComponent(authString)}@${instance.host}:${instance.port ?? 6379}`);
  if (failure) return failure;
  return { success: true, message: `REDIS_URL for ${instanceName} is stored in ${secretId}.` };
}

/** Creates a Cloud Storage HMAC key for the runtime identity and publishes both halves to Secret Manager. */
async function ensureStorageS3Key(token: string, action: PlanAction): Promise<ActionResult> {
  const { gcpProjectId, storageName, runtimeServiceAccountEmail, secretIds, labels } = action.metadata as {
    gcpProjectId: string; storageName: string; runtimeServiceAccountEmail: string; secretIds: Record<string, string>; labels: Record<string, string>;
  };
  for (const secretId of Object.values(secretIds)) {
    const container = await observeSecret(token, gcpProjectId, secretId);
    if (container.state !== 'present' || container.value.labels['managed-by'] !== 'hypervibe' || container.value.labels['hv-environment'] !== labels['hv-environment']) {
      return { success: false, status: 'blocked', message: 'Create the owned S3 credential containers with hv_plan/hv_apply before generating an access key.' };
    }
  }
  const environments = new EnvironmentRepository();
  const environment = environments.findById(labels['hv-environment']!);
  const binding = (): EngineBinding => ((environment && environments.findById(environment.id)?.platformBindings as { engine?: EngineBinding } | undefined)?.engine) ?? {};
  const savePending = (ids: string[]) => { if (environment) environments.updatePlatformBindings(environment.id, { engine: { ...binding(), unpublishedHmacKeys: ids } }); };
  const published = await publishNewHmacKey({
    create: () => createStorageHmacKey(token, gcpProjectId, runtimeServiceAccountEmail),
    publish: async (accessId, secret) => {
      for (const [name, value] of [['AWS_ACCESS_KEY_ID', accessId], ['AWS_SECRET_ACCESS_KEY', secret]] as const) {
        const failure = await writeSecretVersion(token, gcpProjectId, secretIds[name]!, labels, value);
        if (failure) return failure.message ?? 'The S3 access key could not be stored in Secret Manager.';
      }
      return undefined;
    },
    retire: (accessId) => retireStorageHmacKey(token, gcpProjectId, accessId),
    pending: {
      list: () => binding().unpublishedHmacKeys ?? [],
      add: (accessId) => savePending([...(binding().unpublishedHmacKeys ?? []), accessId]),
      remove: (accessId) => savePending((binding().unpublishedHmacKeys ?? []).filter((id) => id !== accessId)),
    },
  });
  if (!published.ok) return { success: false, ...(published.pending ? { status: 'pending' as const } : {}), message: published.message };
  return { success: true, message: `An S3-compatible access key for ${storageName} is stored in Secret Manager.` };
}

// ---------------------------------------------------------------- Database login lifecycle

function workerWakeNames(environment: EnvironmentSpec): string[] {
  return Object.entries(environment.services)
    .filter(([, service]) => service.workloadKind === 'worker' && service.onDemand).map(([name]) => name);
}

/** Exported for tests. */
export async function planDatabaseCredential(params: {
  token: string;
  context: Pick<EngineContext, 'gcpProjectId' | 'region' | 'environment'>;
  environmentName: string;
  database: GcpDatabaseLocation;
  databaseSecretId: string;
  labels: Record<string, string>;
  observation: DatabaseCredentialObservation;
  appAccess?: 'database-only';
  workerIamUser?: string;
  dependsOn: string[];
  servicesUpdating: boolean;
}): Promise<PlanAction[] | { blocked: string }> {
  const { observation, database } = params;
  // Finish the previous credential change with its original permissions.
  const appAccess = observation.retirePending ? observation.appAccess : params.appAccess ?? observation.appAccess;
  const base = {
    id: 'database-credential:postgres',
    resource: { kind: 'secret' as const, name: ENGINE_DATABASE_URL_KEY, provider: 'gcp' },
    verified: true,
  };
  const metadata = (mode: DatabaseCredentialMetadata['mode'], login?: DatabaseLogin): DatabaseCredentialMetadata => ({
    operation: ENGINE_DATABASE_CREDENTIAL_OPERATION, mode, gcpProjectId: params.context.gcpProjectId, instanceName: database.instanceName,
    secretId: params.databaseSecretId, labels: params.labels, databaseName: database.databaseName,
    generation: Math.max(1, observation.generation),
    ...(appAccess ? { appAccess, ...(mode === 'initialize' ? { setupLogin: true } : {}), region: params.context.region, ...(params.workerIamUser ? { workerIamUser: params.workerIamUser } : {}),
      ...(observation.latestVersion ? { expectedVersion: observation.latestVersion } : {}) } : {}),
    ...(login ? { login } : {}),
  });
  const permissionScope = `Remove server administration privileges from app_a and app_b. Keep app_owner as the owner of app objects and remove public access to database ${database.databaseName} on ${database.instanceName}.${params.workerIamUser ? ` Preserve access for the worker login ${params.workerIamUser}.` : ''}`;
  if (!observation.ready) {
    if (appAccess && (observation.latestVersion || observation.login)) {
      return { blocked: 'The connection secret already records a database login. Verify its current instance and version before changing app access.' };
    }
    return [{ ...base, type: 'create', ...(params.dependsOn.length ? { dependsOn: params.dependsOn } : {}),
      reason: `Hypervibe will create two database logins that take turns, generate their passwords and store the connection URL in Secret Manager (${params.databaseSecretId}). Passwords never enter OpenTofu.${appAccess ? ` Use the engine-owned setup login to create the owner role. ${permissionScope}` : ''}`,
      metadata: metadata('initialize') as unknown as Record<string, unknown> }];
  }
  if (appAccess && (!observation.login || !observation.latestVersion)) {
    return { blocked: 'The current database login and its exact secret version must be known before changing app access.' };
  }
  if (appAccess && !observation.appAccess) {
    return [{ id: 'database-access:postgres', type: 'update', verified: true, requiresConfirm: true,
      resource: { kind: 'database', name: 'postgres', provider: 'gcp' },
      reason: `${permissionScope} Keep the current passwords and DATABASE_URL version ${observation.latestVersion}.`,
      ...(params.dependsOn.length ? { dependsOn: params.dependsOn } : {}),
      metadata: metadata('restrict', observation.login) as unknown as Record<string, unknown> }];
  }
  if (observation.retirePending) {
    // Revoke only once every service runs the published version; otherwise wait for the rollout.
    if (params.servicesUpdating) return [];
    const pinned = await pinnedDatabaseVersions(params.token, params.context);
    if ('blocked' in pinned) return pinned;
    if (((params.appAccess || observation.appAccess) && pinned.unsettled.length) || pinned.versions.some((version) => version !== observation.latestVersion)) return [];
    return [{ ...base, type: 'update',
      reason: `Every service now uses the new database password; Hypervibe will revoke the previous password (${observation.retirePending}).`,
      metadata: metadata('revoke', observation.retirePending) as unknown as Record<string, unknown> }];
  }
  return [];
}

/** The DATABASE_URL secret version each bound service currently runs. */
async function pinnedDatabaseVersions(token: string, context: Pick<EngineContext, 'gcpProjectId' | 'region' | 'environment'>): Promise<{ versions: string[]; unsettled: string[] } | { blocked: string }> {
  const versions: string[] = [];
  // Workloads whose answer says nothing certain about what is running: not found, or a service whose newest revision is not the one serving.
  const unsettled: string[] = [];
  const releaseJob = (context.environment.platformBindings as { engine?: EngineBinding }).engine?.releaseJob;
  // The release job runs migrations with the same connection secret, so it counts like any service.
  for (const workload of [...boundWorkloads(context.environment), ...(releaseJob ? [{ name: 'release-command', kind: 'jobs' as const, resource: releaseJob }] : [])]) {
    const observed = await cloudRunGet(token, context.gcpProjectId, context.region, workload.resource, workload.kind);
    if (observed.state === 'unknown') return { blocked: observed.reason };
    if (observed.state === 'absent') { unsettled.push(`${workload.name} could not be found on Cloud Run`); continue; }
    const serving = observed.value as { terminalCondition?: { state?: string }; latestReadyRevision?: string; latestCreatedRevision?: string };
    if (workload.kind === 'services' && (serving.terminalCondition?.state !== 'CONDITION_SUCCEEDED' || !serving.latestReadyRevision || serving.latestReadyRevision !== serving.latestCreatedRevision)) unsettled.push(`${workload.name} is not serving its newest revision`);
    const env = (workloadContainers(workload.kind, observed.value)[0]?.env ?? []) as Array<{ name?: string; valueSource?: { secretKeyRef?: { version?: string } } }>;
    const entry = env.find((item) => item.name === ENGINE_DATABASE_URL_KEY);
    if (entry) versions.push(entry.valueSource?.secretKeyRef?.version ?? 'unknown');
  }
  return { versions, unsettled };
}

// ---------------------------------------------------------------- Interrupted creates

/** Domains whose reviewed DNS removal an earlier apply attempted but did not complete. */
function unfinishedDomainRemovals(environmentId: string): string[] {
  const runs = new RunRepository();
  const pending = new Map<string, boolean>();
  // Oldest first, so a later successful removal clears an earlier unfinished one.
  for (const run of [...runs.findByEnvironmentId(environmentId, 100)].reverse()) {
    if (run.type !== 'apply') continue;
    const planRunId = (run.plan as { planRunId?: unknown } | undefined)?.planRunId;
    const plan = typeof planRunId === 'string' ? runs.findById(planRunId)?.plan as { actions?: PlanAction[] } | undefined : undefined;
    for (const action of plan?.actions ?? []) {
      if (action.metadata?.operation !== DOMAIN_DNS_REMOVE_OPERATION) continue;
      const done = (run.receipts ?? []).some((receipt) => receipt.step === action.id && receipt.status === 'success');
      pending.set(String(action.metadata.domain), !done);
    }
  }
  return [...pending].filter(([, unfinished]) => unfinished).map(([domain]) => domain);
}

function retainsNativeDomain(environment: EngineContext['environment'], binding: EngineBinding, hostname: string) {
  return binding.domains?.includes(hostname) || Boolean(binding.domainClaims?.[hostname])
    || ownedGcpDnsDomains(environment).includes(hostname) || unfinishedDomainRemovals(environment.id).includes(hostname);
}

/** Database identity of the most recent engine plan that an apply actually attempted. */
function lastAttemptedDatabaseInstance(environmentId: string): string | undefined {
  const runs = new RunRepository();
  for (const run of runs.findByEnvironmentId(environmentId, 100)) {
    if (run.type !== 'apply') continue;
    const planRunId = (run.plan as { planRunId?: unknown } | undefined)?.planRunId;
    if (typeof planRunId !== 'string') continue;
    const engine = (runs.findById(planRunId)?.plan as { engine?: { teardown?: unknown; gcpProjectId?: unknown } & GcpDatabaseBinding } | undefined)?.engine;
    // After a teardown the earlier instance is gone, and Google holds its name back for days.
    if (engine?.teardown === true) return undefined;
    const attempted = gcpDatabaseLocation(typeof engine?.gcpProjectId === 'string' ? engine.gcpProjectId : '', engine);
    if (attempted) return attempted.instanceName;
  }
  return undefined;
}

/**
 * Finds resources the engine is about to create that already exist on Google
 * and carry Hypervibe's ownership evidence (recorded identity plus labels).
 * Anything with the same name but without that evidence blocks the plan.
 */
/**
 * Why a database instance that already exists cannot be taken over yet. An instance Google is still creating
 * accepts no databases or logins, so adopting it fails halfway (observed live on 2026-12-01 after an apply lost
 * its connection during the create).
 */
export function leftoverInstanceBlocker(instanceName: string, instance: { state?: string; createTime?: string; settings?: { userLabels?: Record<string, string> } }): string | undefined {
  if (instance.settings?.userLabels?.['managed-by'] !== 'hypervibe') return `A Cloud SQL instance named ${instanceName} exists but is not managed by Hypervibe.`;
  if (instance.state === 'PENDING_CREATE') {
    return `Google Cloud is still creating the database ${instanceName}${instance.createTime ? ` (started ${instance.createTime})` : ''}. This usually takes 10 to 20 minutes. `
      + 'Nothing needs to be redone: run this again when it is ready and the plan continues from there.';
  }
  return undefined;
}

async function findOwnLeftovers(
  token: string,
  context: EngineContext,
  environmentName: string,
  actions: PlanAction[],
  instanceName: string | undefined,
  storageNames: string[]
): Promise<{ databaseInstance?: string; buckets: string[] } | { blocked: string }> {
  const creating = new Set(actions.filter((action) => action.type === 'create').map((action) => action.id));
  const result: { databaseInstance?: string; buckets: string[] } = { buckets: [] };
  if (instanceName && creating.has('database:postgres')) {
    const response = await sqlAdmin(token, context.gcpProjectId, `instances/${instanceName}`);
    if (response.ok) {
      const instance = await response.json() as { state?: string; createTime?: string; settings?: { userLabels?: Record<string, string> } };
      const blocked = leftoverInstanceBlocker(instanceName, instance);
      if (blocked) return { blocked };
      result.databaseInstance = instanceName;
    } else if (response.status !== 404) {
      return { blocked: `Cloud SQL returned HTTP ${response.status} while checking ${instanceName}; Hypervibe will not create a possible duplicate.` };
    }
  }
  for (const name of storageNames) {
    if (!creating.has(`storage:${name}`)) continue;
    const bucket = engineBucketName(context.gcpProjectId, environmentName, name);
    const response = await readBucket(token, bucket);
    if (response.status === 404) continue;
    if (!response.ok) return { blocked: `Bucket ${bucket} could not be checked (HTTP ${response.status}); it may belong to someone else.` };
    const labels = (await response.json() as { labels?: Record<string, string> }).labels ?? {};
    if (labels['managed-by'] !== 'hypervibe' || labels['hv-storage'] !== name) return { blocked: `Bucket ${bucket} exists but is not managed by Hypervibe.` };
    result.buckets.push(name);
  }
  return result;
}

/** The engine, bound to this environment's credentials, for a module that plans and applies in a saved state of its own. */
export function boundEngine(auth: EngineContext['auth']): SharedDatabaseEngine {
  return {
    async plan(configuration, state, planId, review, destroy) {
      const engine = await openTofuEngine();
      if ('blocked' in engine) return { ok: false, error: engine.blocked, ...(engine.diagnostic ? { diagnostic: engine.diagnostic } : {}) };
      const planned = await engine.plan({ backend: gcpEngineBackend, configuration, auth, state, planId, verifyPlannedChanges: review, ...(destroy ? { destroy } : {}) });
      return planned.ok ? planned : { ok: false, error: redactEngineOutput(planned.error, auth.redact), ...(planned.diagnostic ? { diagnostic: planned.diagnostic } : {}) };
    },
    async apply(state, planId, segment, review) {
      const engine = await openTofuEngine();
      if ('blocked' in engine) {
        return {
          outcomes: Object.fromEntries(segment.addresses.map((address) => [address, 'not_started' as const])),
          diagnostics: [engine.blocked],
          ...(engine.diagnostic ? { structuredDiagnostics: [engine.diagnostic] } : {}),
        };
      }
      const outcome = await engine.apply({ backend: gcpEngineBackend, auth, state, planId, segment, approvedAddresses: segment.addresses, verifySavedPlan: review });
      return { ...outcome, diagnostics: outcome.diagnostics.map((line) => redactEngineOutput(line, auth.redact)) };
    },
  };
}

/** What the module for a database on the app's shared server is told about this environment. */
function sharedDatabaseTarget(context: EngineContext, project: Project, token: string) {
  return {
    project: { id: project.id, name: project.name }, environment: { id: context.environment.id, name: context.environment.name },
    gcpProjectId: context.gcpProjectId, region: context.region, engine: boundEngine(context.auth),
    secret: { id: engineSecretId(context.environment.name, ENGINE_DATABASE_URL_KEY), labels: { 'managed-by': 'hypervibe', 'hv-environment': labelValue(context.environment.id) } },
    runningSecretVersions: () => pinnedDatabaseVersions(token, context),
    cloud: googleSharedDatabaseCloud({
      token,
      ...(context.adapter.engineConnection().operatorToken ? { operatorToken: context.adapter.engineConnection().operatorToken } : {}),
      credentials: () => JSON.parse(context.adapter.engineConnection().credentials) as Record<string, unknown>,
    }),
  };
}

// ---------------------------------------------------------------- Plan

export interface DomainReadiness {
  name: string;
  status: 'pending' | 'serving';
  verificationRecord?: { name: string; type: 'CNAME'; value: string };
  trafficRecord?: { name: string; type: 'A'; value: string; replaceCname?: string };
}

function frontendReadiness(frontend: NonNullable<EnvironmentSpec['googleHttpsLoadBalancer']>, privateService: boolean, observed?: FrontendObservation): DomainReadiness[] {
  const row = (name: string, serving: boolean, proof?: { name: string; values: string[] }, address?: string, replaceCname?: string): DomainReadiness =>
    ({ name, status: serving ? 'serving' : 'pending',
      ...(privateService && proof?.values[0] && { verificationRecord: { name: proof.name, type: 'CNAME', value: proof.values[0] } }),
      ...(!privateService && address && !serving && { trafficRecord: { name, type: 'A', value: address, ...(replaceCname && { replaceCname }) } }) });
  return [row(frontend.hostname, !!observed?.publicReady, observed?.records.find(r => r.purpose === 'verification' && r.type === 'CNAME')),
    ...(frontend.externalHostnames ?? []).map(name => {
      const host = observed?.external?.find(h => h.name === name);
      return row(name, !!host?.serving, host?.proof, host?.address, host?.replaceCname);
    })];
}

export interface InfrastructurePlanResult {
  customDomain?: DomainReadiness;
  customDomains?: DomainReadiness[];
  /** Only carried from native planning to the shared DNS step in the current invocation. */
  domainObservations?: Record<string, import('./cloud-domain.js').CloudDomainObservation>;
  planRunId: string;
  environmentName: string;
  specRevision: number;
  actions: PlanAction[];
  confirmActions: string[];
  warnings: string[];
}

export async function planInfrastructureEngine(ctx: CommandContext, params: {
  project: Project;
  spec: ProjectSpec;
  specRevision: number;
  environmentName: string;
}): Promise<EnginePlanOutcome> {
  const engine = cloudEngineFor(params.spec, params.environmentName);
  const handoff = domainHandoffBlocker(params.spec, params.environmentName, ctx.repos.environments.findByProjectAndName(params.project.id, params.environmentName));
  if (handoff) return { blocked: [handoff] };
  if (!engine) return { blocked: [`Environment ${params.environmentName} is not managed by the OpenTofu engine. Its hosting provider is not Google Cloud, AWS or Azure.`] };
  if (params.spec.environments[params.environmentName]?.hosting.managementState || ctx.repos.environments.findByProjectAndName(params.project.id, params.environmentName)?.platformBindings.projectState) {
    const stage = await (await import('./project-management-state.js')).planProjectManagement(ctx, params, engine.projectManagement);
    if (stage) return stage;
  }
  if (engine.observeDomain) {
    const problem = cloudDomainProblem(params.spec.environments[params.environmentName]!);
    if (problem) return { blocked: [problem] };
    const retirement = await planCloudDomainRemoval(ctx, params);
    if (retirement) return retirement;
    return planCloudDomain(ctx, params, await engine.plan(ctx, params), engine.observeDomain);
  }
  return engine.plan(ctx, params);
}

function storageS3AccessMessage(message: string, environmentName: string): string {
  return `${message} Run hv_launch env=${JSON.stringify(environmentName)} to review S3 access, or preview hv_connections provider="cloudrun" action="prepare" environment=${JSON.stringify(environmentName)} gcsAccess="s3" for this project.`;
}

/** Inspect the owned key pair before asking Google about access to create another. */
export async function observeStorageS3Access(token: string, context: EngineContext, environmentName: string, spec: EnvironmentSpec): Promise<
  { state: 'ready'; ready: string[]; pending: string[]; secretIds: string[]; versions: Record<string, string> }
  | { state: 'needs_access' | 'blocked'; message: string }
> {
  const ready: string[] = [];
  const pending: string[] = [];
  const secretIds: string[] = [];
  const versions: Record<string, string> = {};
  for (const [storageName, storage] of Object.entries(spec.storage ?? {})) {
    if (storage.access !== 's3') continue;
    let complete = true;
    for (const key of S3_COMPATIBLE_SECRET_KEYS) {
      const secretKey = `${storageName}_${key}`;
      const secretId = engineSecretId(environmentName, secretKey);
      secretIds.push(secretId);
      const observed = await observeSecret(token, context.gcpProjectId, secretId);
      if (observed.state === 'unknown') return { state: 'blocked', message: observed.reason };
      if (observed.state === 'present' && (observed.value.labels['managed-by'] !== 'hypervibe' || observed.value.labels['hv-environment'] !== labelValue(context.environment.id))) {
        return { state: 'blocked', message: `Secret Manager already has ${secretId}, but its ownership does not match this environment.` };
      }
      if (observed.state === 'present' && observed.value.hasEnabledVersion && observed.value.latestVersion) versions[secretKey] = observed.value.latestVersion;
      else complete = false;
    }
    if (complete) ready.push(storageName);
    else pending.push(storageName);
  }
  if (pending.length) {
    const access = await checkHmacCreateAccess(token, context.gcpProjectId);
    if (access.state === 'missing') return { state: 'needs_access', message: storageS3AccessMessage(access.message, environmentName) };
    if (access.state === 'unknown') return { state: 'blocked', message: access.message };
  }
  return { state: 'ready', ready, pending, secretIds, versions };
}

/** Google Cloud's plan: Cloud Run, Cloud SQL, storage, queues, Redis and custom domains. */
/** Adds what only a teardown does to the ordinary plan: empty each bucket first, and finish by checking nothing is left. */
function gcpTeardownActions(planned: PlanAction[], context: EngineContext, environmentName: string, binding: EngineBinding): PlanAction[] {
  // The cleanup confirms the instance this environment owns is gone, so it reads the environment's own project.
  const boundDatabase = gcpDatabaseLocation(context.gcpProjectId, binding);
  const bucketOf = (name: string) => engineBucketName(context.gcpProjectId, environmentName, name);
  const removed = planned.filter((action) => action.id.startsWith('storage:') && action.type === 'destroy');
  const empties: PlanAction[] = removed.map((action) => ({
    id: `storage-empty:${action.resource.name}`, type: 'destroy', verified: true, dataBearing: true, requiresConfirm: true,
    resource: { kind: 'storage', name: `files in ${action.resource.name}`, provider: 'gcp' },
    reason: `Hypervibe will permanently delete every file in bucket ${bucketOf(action.resource.name)}, older versions included, so the bucket can be removed.`,
    metadata: { operation: GCP_STORAGE_EMPTY_OPERATION, gcpProjectId: context.gcpProjectId, bucket: bucketOf(action.resource.name), environmentLabel: labelValue(context.environment.id) },
  }));
  const ordered = planned.map((action) => removed.includes(action)
    ? { ...action, dependsOn: [...new Set([...(action.dependsOn ?? []), `storage-empty:${action.resource.name}`])] } : action);
  const changing = [...empties, ...ordered].filter((action) => action.type !== 'noop').map((action) => action.id);
  const cleanup: PlanAction = {
    id: 'cleanup:leftovers', type: 'destroy', verified: true, requiresConfirm: true,
    resource: { kind: 'secret', name: 'environment leftovers', provider: 'gcp' },
    reason: `Hypervibe will confirm with Google that ${environmentName}'s recorded resources are gone, including schedules, worker workflows and queue subscriptions. It will then remove the environment and its managed release workflow from this repository.`,
    ...(changing.length ? { dependsOn: changing } : {}),
    metadata: { operation: GCP_TEARDOWN_CLEANUP_OPERATION, gcpProjectId: context.gcpProjectId,
      workloads: [...boundWorkloads(context.environment), ...(binding.releaseJob ? [{ name: 'release-command', kind: 'jobs' as const, resource: binding.releaseJob }] : [])],
      ...(boundDatabase ? { instanceName: boundDatabase.instanceName } : {}), buckets: (binding.storage ?? []).map(bucketOf),
      ...(binding.cache?.instanceName ? { cacheInstanceName: binding.cache.instanceName } : {}),
      topics: (binding.queues ?? []).map((name) => pubsubQueueResourceIds({ name: environmentName, platformBindings: { projectId: context.gcpProjectId } }, name, context.gcpProjectId).topicId) },
  };
  return [...empties, ...ordered, cleanup];
}

/** Deletes every stored version of every file in one of the environment's own buckets. A bucket that is already gone is done. */
export async function emptyGcpBucket(token: string, action: PlanAction): Promise<ActionResult> {
  const { bucket, environmentLabel } = action.metadata as { bucket: string; environmentLabel: string };
  const read = await readBucket(token, bucket);
  if (read.status === 404) return { success: true, message: `Bucket ${bucket} is already gone.` };
  if (!read.ok) return { success: false, status: 'blocked', message: `Reading bucket ${bucket} returned HTTP ${read.status}; nothing was deleted.` };
  const labels = (await read.json() as { labels?: Record<string, string> }).labels ?? {};
  if (labels['managed-by'] !== 'hypervibe' || labels['hv-environment'] !== environmentLabel) {
    return { success: false, status: 'blocked', message: `Bucket ${bucket} is not labelled as this environment's; nothing was deleted.` };
  }
  let deleted = 0;
  for (let page = 0; ; page++) {
    if (page === 1000) return { success: false, message: `Bucket ${bucket} still has files after ${deleted} deletions. Run the teardown plan again.` };
    // Always the first page: what was listed before is gone.
    const listed = await listBucketObjects(token, bucket);
    if (!listed.ok) return { success: false, message: `Listing bucket ${bucket} returned HTTP ${listed.status} after ${deleted} deletions. Run the teardown plan again.` };
    const items = (await listed.json() as { items?: Array<{ name?: string; generation?: string }> }).items ?? [];
    if (!items.length) return { success: true, message: `Deleted ${deleted} file version(s) from ${bucket}.` };
    for (const item of items) {
      if (typeof item.name !== 'string' || typeof item.generation !== 'string') return { success: false, message: `Bucket ${bucket} listed a file without a name or version.` };
      const removed = await deleteBucketObject(token, bucket, item.name, item.generation);
      if (!removed.ok && removed.status !== 404) return { success: false, message: `Deleting a file from ${bucket} returned HTTP ${removed.status} after ${deleted} deletions. Run the teardown plan again.` };
      deleted++;
    }
  }
}

/** The last teardown step: every piece the plan removed must be confirmed gone before the environment leaves the spec. */
export async function finishGcpTeardown(ctx: CommandContext, token: string, context: Pick<EngineContext, 'gcpProjectId' | 'region' | 'environment'>,
  params: { project: Project; spec: ProjectSpec }, environmentName: string, action: PlanAction, reviewedIds: Iterable<string> = []): Promise<ActionResult> {
  const meta = action.metadata as { workloads: Array<{ kind: WorkloadKind; resource: string }>; instanceName?: string; buckets: string[]; cacheInstanceName?: string; topics?: string[] };
  const left: string[] = [];
  for (const workload of meta.workloads) {
    const observed = await cloudRunGet(token, context.gcpProjectId, context.region, workload.resource, workload.kind);
    if (observed.state === 'unknown') return { success: false, status: 'blocked', message: observed.reason };
    if (observed.state === 'present') left.push(workload.resource);
  }
  const reads: Array<[string, Promise<Response>]> = [
    ...(meta.instanceName ? [[meta.instanceName, sqlAdmin(token, context.gcpProjectId, `instances/${meta.instanceName}`)] as [string, Promise<Response>]] : []),
    ...meta.buckets.map((bucket) => [bucket, readBucket(token, bucket)] as [string, Promise<Response>]),
    ...(meta.cacheInstanceName ? [[meta.cacheInstanceName, readRedisInstance(token, context.gcpProjectId, context.region, meta.cacheInstanceName)] as [string, Promise<Response>]] : []),
    ...(meta.topics ?? []).map((topic) => [topic, readPubsubTopic(token, context.gcpProjectId, topic)] as [string, Promise<Response>]),
  ];
  for (const [name, pending] of reads) {
    const response = await pending;
    if (response.ok) left.push(name);
    else if (response.status !== 404) return { success: false, status: 'blocked', message: `Reading ${name} returned HTTP ${response.status}; whether it is gone is unknown.` };
  }
  const recorded = ctx.repos.environments.findById(context.environment.id) ?? context.environment;
  const ids = new Set([...(recorded.platformBindings.engine as EngineBinding | undefined)?.teardownResourceIds ?? [], ...reviewedIds]);
  for (const id of ids) {
    const response = await readTeardownResource(token, context.gcpProjectId, context.region, id);
    if (response.ok) left.push(id);
    else if (response.status !== 404) return { success: false, status: 'blocked', message: `Reading ${id} returned HTTP ${response.status}; whether it is gone is unknown.` };
  }
  const secrets = await listEngineSecrets(token, context.gcpProjectId, context.environment.id);
  if (secrets.state === 'unknown') return { success: false, status: 'blocked', message: secrets.reason };
  if (secrets.state === 'present') left.push(...secrets.value);
  if (left.length) return { success: false, message: `These resources still exist: ${left.join(', ')}. Run the teardown plan again.` };
  const current = ctx.repos.environments.findById(context.environment.id) ?? context.environment;
  if ((current.platformBindings.engine as EngineBinding | undefined)?.databaseHost) return { success: false, status: 'blocked', message: 'Finish the reviewed database host removal before forgetting this environment.' };
  const { services: _services, engine: _engine, ...rest } = current.platformBindings as Record<string, unknown>;
  ctx.repos.environments.updatePlatformBindings(current.id, { ...rest, services: {}, engine: {}, gcp: { tornDownAt: new Date().toISOString() } });
  // The environment is gone; removing it from the spec keeps the next plan from recreating it.
  const workflow = forgetTornDownEnvironment(params.project, params.spec, environmentName);
  const projectHint = lastEnvironmentRemovalHint(params.spec, environmentName, { provider: 'cloudrun', projectName: params.project.name, gcpProjectId: context.gcpProjectId });
  return { success: true, message: `Google confirms ${environmentName}'s recorded resources are gone from ${context.gcpProjectId}. It was removed from the spec.${workflow}${projectHint}` };
}

export const GCP_STORAGE_EMPTY_OPERATION = 'gcpStorageEmpty';
export const GCP_TEARDOWN_CLEANUP_OPERATION = 'gcpTeardownCleanup';

/**
 * Removes a whole Google Cloud environment as one reviewed plan: the ordinary plan
 * toward the same environment with nothing to run or keep, with each bucket emptied
 * before it is deleted and a last step that confirms nothing remains and takes the
 * environment out of the spec. The project's own setup (enabled services, permissions,
 * image repository, build storage) is shared with other environments and stays.
 */
export async function planGcpTeardown(ctx: CommandContext, params: {
  project: Project; spec: ProjectSpec; specRevision: number; environmentName: string;
}): Promise<InfrastructurePlanResult | { blocked: string[] }> {
  const name = params.environmentName;
  const declared = params.spec.environments[name];
  const handoff = domainHandoffBlocker(params.spec, name, ctx.repos.environments.findByProjectAndName(params.project.id, name), true);
  if (handoff) return { blocked: [handoff] };
  const blocker = teardownSpecBlocker(params);
  if (blocker) return { blocked: [blocker] };
  if (!declared) return { blocked: [`Environment ${name} is not in the spec.`] };
  const owner = ctx.repos.environments.findByProjectAndName(params.project.id, name);
  const dependants = owner ? hostDependants(ctx, params.project, params.spec, owner) : [];
  if (dependants.length) return { blocked: [`Release the databases of ${dependants.join(', ')} before tearing down their host ${name}.`] };
  const receipt = owner?.platformBindings;
  if (monitorsEnvironment(declared) || gcpObserverNeedsRevocation(params.project.id, name, receipt)) return {
    blocked: [`Turn off alarms on ${name} and apply its saved Google monitoring removal with hv_plan and hv_apply before tearing down the environment.`],
  };
  if (declared.googleHttpsLoadBalancer || (receipt?.engine as EngineBinding | undefined)?.httpsFrontend) return { blocked: ['Remove the Google HTTPS frontend from the spec and apply its reviewed DNS and frontend retirement before tearing down this environment.'] };
  if (environmentDomains(declared).length) {
    return { blocked: [`Remove ${name}'s custom domains from the spec and apply that first; teardown does not change DNS.`] };
  }
  const emptied = projectSpecSchema.parse({ version: 1, project: params.spec.project, environments: { [name]: {
    hosting: declared.hosting, services: {}, email: { enabled: false }, envVars: {}, deploy: { strategy: 'manual' } } } }).environments[name]!;
  const secrets = Object.fromEntries(Object.entries(params.spec.secrets).map(([key, secret]) =>
    [key, { ...secret, environments: secret.environments.filter((entry) => entry !== name) }])) as ProjectSpec['secrets'];
  return planGcpInfrastructureEngine(ctx, { ...params, spec: { ...params.spec, secrets, environments: { ...params.spec.environments, [name]: emptied } } }, { teardown: true });
}

export async function planGcpInfrastructureEngine(ctx: CommandContext, params: {
  project: Project;
  spec: ProjectSpec;
  specRevision: number;
  environmentName: string;
}, options: { teardown?: boolean } = {}): Promise<InfrastructurePlanResult | { blocked: string[]; missingOutsideKeys?: string[] }> {
  const { project, spec, environmentName } = params;
  const environmentSpec = spec.environments[environmentName];
  const problems = engineEnvironmentProblems(spec, environmentName);
  const regions = environmentSpec && !options.teardown ? reviewRegions(environmentSpec, googleHostingRegion(environmentSpec)) : undefined;
  if (regions) problems.push(...regions.blocked);
  if (regions?.warnings.length && !ctx.repos.environments.findByProjectAndName(project.id, environmentName)) problems.push(...regions.warnings);
  if (problems.length) return { blocked: problems };
  const budget = environmentSpec?.googleHttpsLoadBalancer && frontendBudgetProblem(ctx, project, spec);
  if (budget) return { blocked: [budget] };
  // The spec check above reads declarations; where the source database really is comes from its saved record.
  const copy = environmentSpec?.dataMigration;
  const copySource = copy?.include.database ? ctx.repos.environments.findByProjectAndName(project.id, copy.fromEnvironment) : undefined;
  if (copySource && gcpDatabaseOnSharedServer((copySource.platformBindings as { engine?: EngineBinding }).engine)) {
    return { blocked: [`dataMigration copies the database of ${copySource.name}, which is on the app's shared database server. That is not available yet.`] };
  }
  const context = await resolveEngineContext(ctx, project, spec, environmentName);
  if ('blocked' in context) return { blocked: [context.blocked] };
  const engineBinding = (context.environment.platformBindings as { engine?: EngineBinding }).engine ?? {};
  const browserBlocker = browserAccessBlocker(context.environment, context.gcpProjectId, context.region, options.teardown ? undefined : environmentSpec);
  if (browserBlocker) return { blocked: [browserBlocker] };
  const aliasKeys = databaseEnvAliasKeys(environmentSpec!);
  const importBinding = retainDatabaseAliasImports(engineBinding, aliasKeys);
  const conflict = !options.teardown && workloadSecretConflict(spec, environmentName, importBinding);
  if (conflict) return { blocked: [conflict] };
  const preparation = ctx.repos.projects.findById(project.id) ?? project;
  const environmentProjectId = context.preparationProjectId;
  if (environmentSpec!.spendWarning && !isCloudPreparedForBudgets(preparation, environmentProjectId)) {
    return { blocked: ['Review Google project billing warning access with hv_launch, or hv_connections provider="cloudrun" action="prepare" budgetAccess=true.'] };
  }
  const checkStorage = !!Object.keys(environmentSpec!.storage ?? {}).length && !isCloudPreparedForStorage(preparation, environmentProjectId);
  const queueBlocker = Object.keys(environmentSpec!.queues ?? {}).length ? queuePreparationBlocker(preparation, 'cloudrun', environmentProjectId) : undefined;
  const checkQueues = Boolean(queueBlocker);
  const checkWorkerQueue = Object.values(environmentSpec!.services).some(isQueueOnDemandWorker) && !isCloudPreparedForQueueWorker(preparation, environmentProjectId);
  const vertexAiBlocker = hasGcpNativeFederatedGemini(spec, environmentName, context.gcpProjectId)
    ? vertexAiPreparationBlocker(preparation, environmentProjectId)
    : undefined;
  const checkVertexAi = Boolean(vertexAiBlocker);
  const sharedAccess = context.environment.platformBindings.projectState && (checkStorage || checkQueues || checkWorkerQueue || checkVertexAi)
    ? await readGoogleProjectManagementAccess({ project: context.gcpProjectId, deployment: JSON.parse(context.adapter.engineConnection().credentials).client_email,
      runtime: context.runtimeServiceAccountEmail, token: await context.adapter.engineAccessToken(), storage: checkStorage, queues: checkQueues, workerQueue: checkWorkerQueue, ...(checkVertexAi ? { vertexAi: true } : {}) }) : undefined;
  if (checkStorage && !sharedAccess?.storage) {
    return { blocked: [ENGINE_STORAGE_ACCESS_BLOCKER] };
  }
  if (environmentSpec!.cache && !isCloudPreparedForCache(preparation, environmentProjectId)) {
    return { blocked: [ENGINE_CACHE_ACCESS_BLOCKER] };
  }
  if (checkWorkerQueue && !sharedAccess?.workerQueue) {
    return { blocked: [ENGINE_WORKER_QUEUE_ACCESS_BLOCKER] };
  }
  if (Object.values(environmentSpec!.services).some((service) => service.onDemand) && !isCloudPreparedForWorkerWake(preparation, environmentProjectId)) {
    return { blocked: [ENGINE_WORKER_ACCESS_BLOCKER] };
  }
  if (queueBlocker && !sharedAccess?.queues) {
    return { blocked: [queueBlocker] };
  }
  if (vertexAiBlocker && !sharedAccess?.vertexAi) {
    return { blocked: [vertexAiBlocker] };
  }

  // Secrets limited to named services: each named service needs its own verified identity, or nothing is planned.
  const secretScopeBlocker = context.schedulerServiceAccountEmail && gcpRuntimeSecretScopeBlocker(spec, environmentName);
  if (secretScopeBlocker) return { blocked: [secretScopeBlocker] };
  const secretScope: GcpSecretScopeGate = context.schedulerServiceAccountEmail ? { active: false, identities: {}, warnings: [] }
    : await gcpSecretScopeGate(ctx, project, spec, environmentName, { gcpProjectId: context.gcpProjectId,
    runtimeServiceAccountEmail: context.runtimeServiceAccountEmail,
    accessToken: () => context.adapter.engineAccessToken(),
    runtimeSecretGrantOrigins: (context.environment.platformBindings as { engine?: EngineBinding }).engine?.runtimeSecretGrantOrigins });
  if (secretScope.blocked) return { blocked: [secretScope.blocked] };

  if (environmentSpec!.domainRegistration?.register) {
    const registration = await planRegistrarStage(ctx, project, context.environment, environmentSpec!, params.specRevision);
    if (registration) return registration;
  }

  // Hypervibe-owned secrets: explicit, observed, tri-state.
  const token = await context.adapter.engineAccessToken();
  const desiredKeys = engineSecretKeys(spec, environmentName);
  const labels = { 'managed-by': 'hypervibe', 'hv-environment': labelValue(context.environment.id) };
  const secretActions: PlanAction[] = [];
  const secretVersions: Record<string, string> = {};
  for (const key of desiredKeys) {
    const secretId = engineSecretId(environmentName, key);
    const observed = await observeSecret(token, context.gcpProjectId, secretId);
    if (observed.state === 'unknown') return { blocked: [observed.reason] };
    if (observed.state === 'present' && observed.value.labels['hv-environment'] !== labels['hv-environment']) {
      return { blocked: [`Secret Manager already has ${secretId}, but it is not owned by this Hypervibe environment.`] };
    }
    const ready = observed.state === 'present' && observed.value.hasEnabledVersion;
    if (ready && observed.value.latestVersion) secretVersions[key] = observed.value.latestVersion;
    secretActions.push({
      id: `secret:${key}`,
      type: ready ? 'noop' : observed.state === 'absent' ? 'create' : 'update',
      resource: { kind: 'secret', name: key, provider: 'gcp' },
      verified: true,
      reason: ready ? `Secret ${key} is stored in Secret Manager.` : `Hypervibe will generate ${key} and store it in Secret Manager (${secretId}).`,
      metadata: { operation: ENGINE_SECRET_OPERATION, gcpProjectId: context.gcpProjectId, secretId, labels, ...(ready ? {} : { generatesSecret: true }) },
    });
  }
  // Database: OpenTofu owns the instance; Hypervibe owns the login and the URL secret.
  const databaseSpec = environmentSpec!.database;
  const selectedFrontend = environmentSpec!.googleHttpsLoadBalancer;
  let googleHttps: Awaited<ReturnType<typeof planGoogleHttpsRoute>> = {};
  if (selectedFrontend && (environmentSpec?.services[selectedFrontend.service]?.public === false
    && retainsNativeDomain(context.environment, engineBinding, selectedFrontend.hostname)
    || selectedFrontend.externalHostnames?.some(h => retainsNativeDomain(context.environment, engineBinding, h)))) {
    return { blocked: ['Keep the existing Cloud Run hostname in place. Review its handoff before preparing private verification.'] };
  }
  if (selectedFrontend || engineBinding.httpsFrontend) {
    if (!isCloudPreparedForHttps(preparation, environmentProjectId)) return { blocked: ['Review hv_connections provider="cloudrun" action="prepare" frontendAccess="lifecycle" for the selected Google project before managing its HTTPS frontend.'] };
    try { googleHttps = await planGoogleHttpsRoute(ctx, params, context, engineBinding.httpsFrontend); }
    catch (error) { return { blocked: [error instanceof Error ? error.message : 'The Google HTTPS frontend could not be verified.'] }; }
    if (googleHttps.stage) return googleHttps.stage;
  }
  // Reuse a recorded identity before inventing one: an interrupted create may have succeeded on Google.
  const dependants = hostDependants(ctx, project, spec, context.environment);
  const protectedHost = dependants.length > 0;
  if (protectedHost && (!databaseSpec || databaseSpec.appAccess !== 'database-only' || databaseSpec.hostEnvironment)) {
    return { blocked: [`${dependants.join(', ')} still use this environment as their database host. Release their databases before removing or changing the owner database.`] };
  }
  const removingHost = Boolean(options.teardown || !databaseSpec);
  const host = await resolveDatabaseHost(ctx, project, spec, context, removingHost, secretScope);
  if (host && 'blocked' in host) return { blocked: [host.blocked!] };
  const recordPlan = (actions: PlanAction[], warnings: string[], engine: Record<string, unknown>, reviewNotices?: PlanNotice[]) => {
    const save = () => recordEnginePlan({ projectId: project.id, environmentId: context.environment.id, environmentName,
      specRevision: params.specRevision, actions, warnings, ...(reviewNotices?.length ? { reviewNotices } : {}), ...(host && { lockEnvironmentIds: [host.receipt.identity.id] }),
      engine: { ...engine, ...(host && { databaseHost: host.receipt }),
        ...(context.schedulerServiceAccountEmail && { runtimeAccount: context.runtimeServiceAccountEmail }) } });
    // Use the same host that this plan locks, including a recorded host during removal.
    // Independent stages such as DNS save their own plans without the host lock.
    return host ? withProductionCheckout(ctx, 'hv_plan', { project: project.id, env: environmentName }, save, [host.receipt.identity.name]) : save();
  };
  if (host) {
    if (!await freshHostConsumer(context, sharedDatabaseTarget(context, project, token).cloud)) {
      return { blocked: ['The consumer already owns a Cloud SQL database, or its state could not be verified. Choose a fresh environment to use the existing host.'] };
    }
    const step = await hostPrerequisite(host, token, removingHost, Boolean(engineBinding.database?.hostEnvironment));
    if (step && 'blocked' in step) return { blocked: [step.blocked] };
    const forget: PlanAction | undefined = removingHost && !engineBinding.database && engineBinding.databaseHost ? {
      id: 'database-host:forget', type: 'update', verified: true, resource: { kind: 'environment', provider: 'gcp', name: environmentName },
      reason: 'Finish detaching this environment after confirming its database logins and host permissions are gone.',
      metadata: { operation: 'gcpDatabaseHostForget', gcpProjectId: context.gcpProjectId }
    } : undefined;
    if (step || forget) {
      const action = step ?? forget!;
      action.metadata = { ...action.metadata, gcpProjectId: context.gcpProjectId };
      return recordPlan([action], [DATABASE_STAGE_FOLLOWUP_WARNING], {
        planId: crypto.randomUUID(), state: context.state, gcpProjectId: context.gcpProjectId, region: context.region,
        ...(options.teardown && { teardown: true }),
        ...((aliasKeys.size || importBinding.retainedDatabaseAliasImports?.length) && { databaseAliasImports: importBinding.retainedDatabaseAliasImports ?? [] }),
      }, [technicalNotice(DATABASE_STAGE_FOLLOWUP_WARNING, 'Any further database changes need a separate plan.')]);
    }
  }
  const databaseBlocker = gcpDatabasePlanBlocker(context.gcpProjectId, engineBinding, context.environment.id);
  if (databaseBlocker) return { blocked: [databaseBlocker] };
  const workerSettings = databaseSpec?.allowWorkerQueries ? await hostWorkerSettings(project, context, environmentSpec!) : undefined;
  if (databaseSpec?.allowWorkerQueries && !workerSettings) return { blocked: ['Verify the existing dedicated Cloud SQL host and its current database flags before enabling worker queries.'] };
  const restorePoint = databaseSpec?.restoreCopy;
  const recoverySource = restorePoint && gcpDatabaseRecoverySource({ projectId: project.id, cloudProject: context.gcpProjectId,
    region: context.region, environmentId: context.environment.id }, engineBinding);
  if (restorePoint && !recoverySource) {
    return { blocked: ['Restore a copy from an existing Cloud SQL database bound to this environment. Finish any database move first.'] };
  }
  const databaseSecretId = engineSecretId(environmentName, ENGINE_DATABASE_URL_KEY);
  // A database on the app's shared server belongs to its own module. This planner places what the module returns
  // (actions, the connection for workloads, the secret version) and plans no instance, login or removal of its own.
  const sharedTarget = sharedDatabaseTarget(context, project, token);
  const placed = await sharedDatabase.plan({
    ...sharedTarget, ...(host && { host: host.attachment, cloud: host.cloud(sharedTarget.cloud) }), binding: engineBinding, desired: databaseSpec, ...(options.teardown ? { teardown: true } : {}),
    others: ctx.repos.environments.findByProjectId(project.id).filter((other) => other.id !== context.environment.id)
      .map((other) => ({ environment: other.name, binding: (other.platformBindings as { engine?: EngineBinding }).engine })),
  });
  if (placed && 'blocked' in placed) return { blocked: [placed.blocked], ...(placed.diagnostic ? { diagnostics: [placed.diagnostic] } : {}) };
  const boundDatabase = placed ? undefined : gcpDatabaseLocation(context.gcpProjectId, engineBinding);
  // An instance not recorded yet is one this environment is about to own, so it gets the defaults.
  const database = boundDatabase ?? gcpDatabaseLocation(context.gcpProjectId, { database: {
    instanceName: lastAttemptedDatabaseInstance(context.environment.id)
      ?? `hv-${environmentName}-db-${crypto.randomBytes(3).toString('hex')}`.toLowerCase().replace(/[^a-z0-9-]/g, '-') } })!;
  const instanceName = database.instanceName;
  const databaseShape = databaseSpec ? gcpDatabaseShape(databaseSpec) : undefined;
  // A server about to be created needs its version chosen; one that exists keeps what it runs.
  if (databaseSpec && !placed && !boundDatabase && !databaseSpec.version && !options.teardown && !lastAttemptedDatabaseInstance(context.environment.id)) return { blocked: [chooseCloudSqlVersion(environmentName)] };
  const dedicatedAutomatedBackups = databaseSpec?.automatedBackups && !placed;
  if (!databaseSpec && boundDatabase) {
    // Removing the instance this environment owns: checked in the environment's own project.
    const name = boundDatabase.instanceName;
    const blocker = await databaseRemovalBlocker(name, () => sqlAdmin(token, context.gcpProjectId, `instances/${name}`));
    if (blocker) return { blocked: [blocker] };
    const hostBlocker = await hostDeletionBlocker(token, context.gcpProjectId, name);
    if (hostBlocker) return { blocked: [hostBlocker] };
  }
  let databaseCredential: DatabaseCredentialObservation = { ready: false, generation: 0 };
  if (databaseSpec && !placed) {
    const observed = await observeDatabaseCredential(token, context.gcpProjectId, databaseSecretId, instanceName, labels['hv-environment']);
    if ('blocked' in observed) return { blocked: [observed.blocked] };
    databaseCredential = observed;
    if (observed.ready && observed.latestVersion) secretVersions[ENGINE_DATABASE_URL_KEY] = observed.latestVersion;
  }
  if (placed?.credential.version) secretVersions[ENGINE_DATABASE_URL_KEY] = placed.credential.version;
  const databaseCredentialReady = placed ? placed.credential.ready : databaseCredential.ready;
  const ownDatabaseDesired = Boolean(databaseSpec && !placed);
  const retiringDatabase = Boolean(!databaseSpec && boundDatabase);
  const needsInitialSetup = !databaseCredential.ready && !databaseCredential.login && !databaseCredential.latestVersion && databaseSpec?.appAccess === 'database-only';
  let setupLogin = ownDatabaseDesired && Boolean(databaseCredential.setupLogin || needsInitialSetup);
  let retireSetupLogin = false;
  const setupScope = { projectId: context.gcpProjectId, region: context.region, environmentId: context.environment.id, instanceName };
  // Cache: OpenTofu owns the Redis instance; Hypervibe publishes REDIS_URL from Google's generated AUTH string.
  const cacheSpec = environmentSpec!.cache;
  const cacheInstanceName = engineBinding.cache?.instanceName
    ?? `hv-${environmentName}-cache-${crypto.randomBytes(3).toString('hex')}`.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 40);
  const cacheSecretId = engineSecretId(environmentName, ENGINE_CACHE_URL_KEY);
  let cacheReady = false;
  if (cacheSpec) {
    const observed = await observeSecret(token, context.gcpProjectId, cacheSecretId);
    if (observed.state === 'unknown') return { blocked: [observed.reason] };
    if (observed.state === 'present' && observed.value.labels['hv-environment'] !== labels['hv-environment']) {
      return { blocked: [`Secret Manager already has ${cacheSecretId}, but it is not owned by this Hypervibe environment.`] };
    }
    cacheReady = observed.state === 'present' && observed.value.hasEnabledVersion && observed.value.labels['hv-cache-instance'] === cacheInstanceName;
    if (cacheReady && observed.state === 'present' && observed.value.latestVersion) secretVersions[ENGINE_CACHE_URL_KEY] = observed.value.latestVersion;
  }
  // Outside values arrive only after the engine creates their reviewed containers.
  // Migration imports keep their private transfer stage instead of opening a collection page.
  // A teardown keeps nothing, imported values included.
  const pendingImportedSecrets = options.teardown ? [] : importBinding.pendingImportedSecrets ?? [];
  const importedSecrets = options.teardown ? [] : engineOutsideKeys(spec, environmentName, importBinding.importedSecrets);
  const replacements = new Map<string, string>();
  const replacementVersions = new Map<string, string>();
  if (!options.teardown) {
    for (const key of Object.keys(spec.secrets ?? {})) {
      if (!federatedReplacement(spec, environmentName, key)) continue;
      const id = engineSecretId(environmentName, key);
      if (engineBinding.secrets?.includes(id) && !pendingImportedSecrets.includes(key)) replacements.set(id, key);
    }
    const federatedConflict = await checkFederatedSecretConflicts({
      spec,
      environmentName,
      storeName: 'Google Secret Manager',
      retiring: new Set(replacements.values()),
      importedSecrets: [...(importBinding.importedSecrets ?? []), ...pendingImportedSecrets],
      observe: async (key) => {
        const observed = await observeSecret(token, context.gcpProjectId, engineSecretId(environmentName, key));
        if (observed.state === 'unknown') return { unknown: observed.reason };
        return observed.state === 'present' && observed.value.hasEnabledVersion ? 'present' : 'absent';
      },
    });
    if (federatedConflict) return federatedConflict;
  }
  const retainedAliasIds = new Set((options.teardown ? [] : importBinding.retainedDatabaseAliasImports ?? []).map(key => engineSecretId(environmentName, key)));
  const reused = retainedImportConflict(environmentName, retainedAliasIds, [...desiredKeys, ...importedSecrets, ...pendingImportedSecrets]);
  if (reused) return { blocked: [reused] };
  const missingKeys: string[] = [];
  let outsideContainersMissing = false;
  for (const key of importedSecrets) {
    const secretId = engineSecretId(environmentName, key);
    const observed = await observeSecret(token, context.gcpProjectId, secretId);
    if (observed.state === 'unknown') return { blocked: [observed.reason] };
    if (observed.state === 'present') {
      const ownership = observed.value.containerLabels ?? observed.value.labels;
      if (ownership['managed-by'] !== 'hypervibe' || ownership['hv-environment'] !== labels['hv-environment']) {
        return { blocked: [`Secret Manager already has ${secretId}, but its ownership does not match this environment.`] };
      }
    } else outsideContainersMissing = true;
    if (observed.state !== 'present' || !observed.value.hasEnabledVersion || !observed.value.latestVersion) {
      // A pending import supplies its own value. Keep an existing verified version wired until then.
      if (!pendingImportedSecrets.includes(key) && !optionalOutsideKeys(spec, environmentName).includes(key)) missingKeys.push(key);
      continue;
    }
    secretVersions[key] = observed.value.latestVersion;
  }
  const cloudKeylessContext = {
    hostingProvider: 'cloudrun' as const, gcpServiceAccountEmail: context.runtimeServiceAccountEmail,
    gcpChooseService: Object.keys(environmentSpec.services).length !== 1 || Boolean(environmentSpec.migrations?.command)
      || boundWorkloads(context.environment).length > 1 || Object.keys(secretScope.identities).length > 0,
  };
  if (missingKeys.length && !outsideContainersMissing) {
    return { blocked: [missingOutsideKeysMessage(environmentName, missingKeys, environmentSpec?.recaptcha, environmentSpec?.turnstile, cloudKeylessContext)], missingOutsideKeys: missingKeys };
  }
  const credentials = await observeStorageS3Access(token, context, environmentName, environmentSpec!);
  if (credentials.state !== 'ready') return { blocked: [credentials.message] };
  const { ready: s3Ready, pending: pendingS3Storage, secretIds: s3SecretIds } = credentials;
  Object.assign(secretVersions, credentials.versions);
  const existing = await listEngineSecrets(token, context.gcpProjectId, context.environment.id);
  if (existing.state === 'unknown') return { blocked: [existing.reason] };
  const desiredIds = new Set([...desiredKeys.map((key) => engineSecretId(environmentName, key)), ...(databaseSpec ? [databaseSecretId] : []),
    ...(cacheSpec ? [cacheSecretId] : []), ...s3SecretIds, ...[...importedSecrets, ...pendingImportedSecrets].map((key) => engineSecretId(environmentName, key))]);
  // Legacy owned containers enter engine state in one reviewed import round before retirement.
  const existingIds = existing.state === 'present' ? existing.value : [];
  // Keep an old alias container only if it still exists and belongs to this environment.
  for (const secretId of retainedAliasIds) {
    if (desiredIds.has(secretId)) return { blocked: [`A managed database, cache, or storage secret uses the retained database alias container ${secretId}. Resolve the name conflict before applying.`] };
  }
  const untrackedRetired = existingIds.filter((id) => !desiredIds.has(id) && !retainedAliasIds.has(id) && !engineBinding.secrets?.includes(id));
  const retiredSecrets = (engineBinding.secrets ?? []).filter((id) => !desiredIds.has(id) && !retainedAliasIds.has(id));
  for (const id of replacements.keys()) {
    if (!retiredSecrets.includes(id)) return { blocked: [`Another setting still uses Google secret ${id}. Review its name before switching to workload identity.`] };
  }
  const containers: NonNullable<GcpCloudRunEngineInput['secrets']> = [];
  const adoptSecrets: string[] = [];
  for (const secretId of [...new Set([...desiredIds, ...retainedAliasIds, ...untrackedRetired, ...retiredSecrets])].sort()) {
    // Only the container's ownership is decided here. What the versions of a placed database's secret hold, including one
    // Google stored without Hypervibe hearing back, is for the module that writes them: it sets such a version aside.
    const observed = placed && secretId === databaseSecretId ? await observeSecretContainer(token, context.gcpProjectId, secretId) : await observeSecret(token, context.gcpProjectId, secretId);
    if (observed.state === 'unknown') return { blocked: [observed.reason] };
    if (observed.state === 'present') {
      const ownership = observed.value.containerLabels ?? observed.value.labels;
      if (ownership['managed-by'] !== 'hypervibe' || ownership['hv-environment'] !== labels['hv-environment']) {
        return { blocked: [`Secret Manager already has ${secretId}, but its ownership does not match this environment.`] };
      }
      if (replacements.has(secretId)) {
        if (!observed.value.latestVersion) return { blocked: [`Google did not confirm the version of ${secretId} to retire.`] };
        replacementVersions.set(secretId, observed.value.latestVersion);
      }
      if (desiredIds.has(secretId) || retainedAliasIds.has(secretId) || untrackedRetired.includes(secretId)) {
        adoptSecrets.push(secretId);
        containers.push({ secretId, labels: ownership });
      }
    } else if (desiredIds.has(secretId)) containers.push({ secretId, labels });
  }
  const anyService = Object.keys(environmentSpec!.services).length > 0;

  // DNS and hosting use separate saved engine stages: proof, claim, traffic, readiness.
  const desiredDomains = environmentDomains(environmentSpec!);
  const customDomains = selectedFrontend ? frontendReadiness(selectedFrontend,
    environmentSpec?.services[selectedFrontend.service]?.public === false, googleHttps.observed) : [];
  const primary = environmentSpec!.domain && desiredDomains[0]?.domain;
  const domainContext = { adapter: context.adapter, gcpProjectId: context.gcpProjectId, region: context.region };
  const nativeDomains: NonNullable<GcpCloudRunEngineInput['domains']> = [];
  const domainPlans = new Map<string, DomainPlanActions>();
  const domainClaims = { ...engineBinding.domainClaims };
  const ownerFor = (domain: string) => gcpDomainDnsOwner(context.environment, domain, environmentSpec!.domain,
    domainClaims[domain] && (domainClaims[domain].owner ?? 'gcp-domain'));
  const addressNames = new Set<string>();
  for (const domain of new Set([...desiredDomains.map(item => item.domain), ...(engineBinding.domains ?? []), ...Object.keys(engineBinding.domainClaims ?? {})])) {
    const address = domainEngineKey(domain, ownerFor(domain) !== 'gcp-domain');
    if (addressNames.has(address)) return { blocked: ['Two Cloud Run hostnames share a legacy engine address. Preserve the current claims until the addresses are migrated.'] };
    addressNames.add(address);
  }
  const proofOwners = new Map<string, string>();
  const pendingDesiredDns: PreparedDnsEntry[] = [];
  for (const { domain, dns, service } of desiredDomains) {
    if (!dns || !service) return { blocked: [`Select the DNS provider, exact zone and public web service for ${domain}.`] };
    nativeDomains.push({ domain, service });
    const serviceName = serviceResourceName(context, environmentName, service);
    const owner = ownerFor(domain);
    domainClaims[domain] = { zone: dnsZoneIdentity(dns), connectionScope: dns.connectionScope, owner };
    const replacing = forwardedDirectRoute(environmentSpec, context.environment);
    if (replacing && 'blocked' in replacing) return { blocked: [replacing.blocked!] };
    if (replacing?.review?.hostname === domain && (domain.length > 64 || !['asia-east1','asia-northeast1','asia-southeast1','europe-north1','europe-west1',
      'europe-west4','us-central1','us-east1','us-east4','us-west1'].includes(context.region))) return { blocked: ['This hostname or region is outside the Cloud Run domain-mapping limits. The forwarding Worker stays in service.'] };
    const forwardedHostname = replacing?.review?.hostname === domain;
    const actions = await planDomain({ ...domainContext, serviceName }, domain, environmentSpec!.services[service]!.healthCheckPath ?? '/', dns.zone.name, forwardedHostname ? undefined : dns);
    if (actions.blocked) return { blocked: [actions.blocked] };
    domainPlans.set(domain, actions);
    const readiness: DomainReadiness = { name: domain, status: 'pending' };
    customDomains.push(readiness);
    if (actions.mapping) {
      const ownership = await verifyGcpDomainEngineOwnership(context, domain, actions.mapping, owner !== 'gcp-domain');
      if (!ownership.ready) return { blocked: [ownership.reason ?? 'The live domain mapping is not owned by the saved engine state.'] };
    }
    if (!actions.ownershipPresent && actions.verificationDomain) {
      // Google verifies a registrable domain once. Use one reviewed TXT contribution across sibling hostnames.
      const first = proofOwners.get(actions.verificationDomain);
      if (first) {
        actions.before = domainPlans.get(first)!.before;
        continue;
      }
      proofOwners.set(actions.verificationDomain, domain);
    }
    if (replacing && 'review' in replacing && replacing.review?.hostname === domain && actions.ownershipPresent && actions.mappingPresent) {
      // The normal DNS planner may create an unclaimed A/AAAA RRset while an adopted CNAME still serves the apex.
      // A replacement must instead verify direct TLS and switch the exact transferred DNS record in its own plan.
      const direct = actions.mapping && googleDirectTarget(actions.mapping, replacing.review.zone.zoneName);
      if (!direct) return { blocked: ['Google has not supplied a supported direct route for this hostname. Keep its forwarding Worker.'] };
      actions.dnsRecords = direct.records;
      actions.after = [];
      actions.serving = Boolean(context.environment.platformBindings.directDomain) && actions.serving;
    }
    if (!actions.ownershipPresent || actions.mappingPresent) {
      const prepared = await prepareDnsEnginePlan({ ctx, project, environment: context.environment, environmentSpec: routeEnvironment(environmentSpec!, domain),
        owner, domain, records: actions.dnsRecords ?? [], retainExistingTypes: ['TXT'],
        ...(actions.retainedAlias && actions.mapping && { adoptOnly: { mode: 'plan', providerDomainId: actions.mapping.uid,
          retainedAliasId: actions.retainedAlias.id } }) });
      if (prepared.blocked) return { blocked: prepared.blocked };
      if (!prepared.ready) {
        pendingDesiredDns.push({
          prepared,
          source: { kind: 'gcp-domain', environmentName, domain,
            gcpProjectId: context.gcpProjectId, region: context.region, serviceName,
            sourceFingerprint: actions.sourceFingerprint,
            ...(actions.retainedAlias && { retainedAlias: actions.retainedAlias }),
            ...(replacing && 'review' in replacing && replacing.review?.hostname === domain && { forwarded: replacing.review.recordId }), remove: false },
        });
        continue;
      }
      if (actions.serving) readiness.status = 'serving';
    }
  }
  if (pendingDesiredDns.length) {
    const saved = pendingDesiredDns.length === 1
      ? persistDnsPlanRun(ctx, { project, environment: context.environment, environmentName, specRevision: params.specRevision,
        prepared: pendingDesiredDns[0]!.prepared, source: pendingDesiredDns[0]!.source })
      : persistDnsPlanBatch(ctx, { project, environment: context.environment, environmentName, specRevision: params.specRevision, entries: pendingDesiredDns });
    return withDomainReadiness(saved, customDomains, primary);
  }
  const unfinished = unfinishedDomainRemovals(context.environment.id);
  const retiredDomains = [...new Set([...(engineBinding.domains ?? []), ...ownedGcpDnsDomains(context.environment), ...unfinished])]
    .filter(domain => !domainPlans.has(domain)).sort();
  const cancelledDomainProofs: Record<string, { zoneFingerprint: string; connectionId: string }> = {};
  const pendingRetiredDns: PreparedDnsEntry[] = [];
  for (const domain of retiredDomains) {
    const owner = ownerFor(domain);
    const proofName = dnsZoneScopeForDomain(domain);
    const keepProof = desiredDomains.some(item => dnsZoneScopeForDomain(item.domain) === proofName);
    const proofOnly = keepProof && onlyGoogleProofRemains(ctx, context.environment, owner, proofName);
    if (proofOnly && !engineBinding.domains?.includes(domain) && !engineBinding.domainClaims?.[domain] && !unfinished.includes(domain)) continue;
    const mapping = await observeDomainMapping(domainContext, domain);
    if (mapping.state === 'unknown') return { blocked: [mapping.reason] };
    if (mapping.state === 'present') {
      const ownership = await verifyGcpDomainEngineOwnership(context, domain, mapping, owner !== 'gcp-domain');
      if (!ownership.ready) return { blocked: [ownership.reason ?? 'The retired Cloud Run mapping is not owned by this environment.'] };
    }
    if (!getDnsBindingIdentity(context.environment, owner)) {
      const selected = engineBinding.domainClaims?.[domain];
      if (!selected) return { blocked: ['The retired domain has no verified engine DNS ownership or saved initial DNS selection. Explicitly adopt its exact DNS records before removing the hosting claim.'] };
      const absence = await verifyDnsTrafficAbsent({ ctx, project, domain, ...selected });
      if (!absence.ready) return { blocked: [absence.reason] };
      cancelledDomainProofs[domain] = absence;
      continue;
    }
    if (!hasOwnedDnsRecords(context.environment, owner) || proofOnly) {
      const selected = getDnsBindingSelection(context.environment, owner)!;
      domainClaims[domain] = { ...selected, owner };
      const absence = await verifyDnsTrafficAbsent({ ctx, project, domain, ...selected });
      if (!absence.ready) return { blocked: [absence.reason] };
      cancelledDomainProofs[domain] = absence;
      continue;
    }
    const prepared = await prepareDnsEnginePlan({ ctx, project, environment: context.environment, environmentSpec: environmentSpec!,
      owner, domain, records: [], remove: true, ...(keepProof ? { retainExistingTypes: ['TXT'] as const } : {}) });
    if (prepared.blocked) return { blocked: prepared.blocked };
    if (!prepared.ready) {
      pendingRetiredDns.push({
        prepared,
        source: { kind: 'gcp-domain', environmentName, domain,
          gcpProjectId: context.gcpProjectId, region: context.region,
          sourceFingerprint: mapping.state === 'present' ? mapping.sourceFingerprint : 'absent', remove: true },
      });
    }
  }
  if (pendingRetiredDns.length) {
    const saved = pendingRetiredDns.length === 1
      ? persistDnsPlanRun(ctx, { project, environment: context.environment, environmentName, specRevision: params.specRevision,
        prepared: pendingRetiredDns[0]!.prepared, source: pendingRetiredDns[0]!.source })
      : persistDnsPlanBatch(ctx, { project, environment: context.environment, environmentName, specRevision: params.specRevision, entries: pendingRetiredDns });
    return withDomainReadiness(saved, customDomains, primary);
  }

  const engine = await openTofuEngine();
  if ('blocked' in engine) return { blocked: [engine.blocked], ...(engine.diagnostic ? { diagnostics: [engine.diagnostic] } : {}) };
  const boundServiceEntries = (context.environment.platformBindings as { services?: Record<string, { serviceId?: string; workerPoolName?: string }> }).services ?? {};
  const boundServices = Object.keys(boundServiceEntries);
  const retainedQueueWorkers = boundServices.filter((name) => Boolean(boundServiceEntries[name]?.serviceId)
    && (environmentSpec!.services[name]?.workloadKind === 'worker' || !environmentSpec!.services[name]));
  const input = buildEngineInput(spec, environmentName, {
    ...context, resourceNameFor: (service) => serviceResourceName(context, environmentName, service),
    databaseWired: databaseCredentialReady,
    cacheWired: cacheReady,
    s3WiredStorage: s3Ready,
    importedSecrets,
    secretVersions,
    ...(Object.keys(secretScope.identities).length ? { serviceIdentities: secretScope.identities } : {}),
  });
  if (input.gcpRuntimeSecretGrants && input.services.some(service => Object.keys(service.secretEnv ?? {}).some(isBuildTokenKey))) {
    return { blocked: ['A workload references a build-only package token. Its runtime identity cannot receive a grant on that token.'] };
  }
  const retireSpendWarning = !input.spendWarning && new ProjectSpecRepository().hadSpendWarning(project.id, environmentName, 'cloudrun');
  const configure = (adopt?: { databaseInstance?: string; buckets?: string[] }) => buildCloudRunConfiguration({ retireSpendWarning,
    adopt: { ...adopt, secrets: adoptSecrets },
    ...(restorePoint && recoverySource ? { recoveryCopy: { source: `${context.gcpProjectId}:${context.region}:${recoverySource.instanceName}`,
      database: recoverySource.databaseName, point: restorePoint,
      owner: recoverySource.owner } } : {}),
    secrets: containers, retiredSecrets,
    environmentId: context.environment.id,
    ...(selectedFrontend ? { httpsLoadBalancer: { hostname: selectedFrontend.hostname, service: selectedFrontend.service, externalHostnames: selectedFrontend.externalHostnames, redirectHttp: selectedFrontend.redirectHttp,
      loadBalancerOnly: selectedFrontend.loadBalancerOnly, cloudArmorPreview: selectedFrontend.cloudArmorPreview, phase: googleHttps.observed?.phase ?? 'authorize' } }
      : engineBinding.httpsFrontend ? { retiredHttpsLoadBalancer: engineBinding.httpsFrontend.hostname, retiredExternalHostnames: engineBinding.httpsFrontend.externalHostnames } : {}),
    ...input,
    retiredServices: boundServices.filter((name) => !environmentSpec!.services[name]),
    retainedWebServices: boundServices.filter(name => boundServiceEntries[name]?.serviceId),
    ...(retainedQueueWorkers.length ? { retainedQueueWorkers } : {}),
    ...(placed?.connection ? { databaseConnection: placed.connection } : {}),
    ...(databaseSpec && databaseShape && !placed ? { database: { instanceName, databaseName: database.databaseName, wireServices: databaseCredentialReady,
      ...(setupLogin ? { setupLogin: true } : {}),
      ...(workerSettings && { workerQueryFlags: workerSettings.desired }),
      // ignore_changes applies only after creation, including when the old instance is rediscovered by import.
      preserveTier: databaseShape.preserveTier,
      preserveProtection: databaseShape.preserveProtection,
      tier: databaseShape.tier, deletionProtection: databaseShape.deletionProtection,
      retainedBackups: databaseShape.retainedBackups, transactionLogDays: databaseShape.transactionLogDays,
      ...(dedicatedAutomatedBackups ? { automatedBackups: true } : {}),
      ...(databaseSpec.version ? { majorVersion: databaseSpec.version } : {}),
      ...(databaseSpec.resilience?.availability ? { availability: databaseSpec.resilience.availability } : {}),
      ...(environmentSpec!.hosting.allowedRegions?.length ? { backupLocation: context.region } : {}) } } : {}),
    ...(retiringDatabase ? { retiredDatabase: retireSetupLogin ? 'with-setup-login' : true } as const : {}),
    ...(cacheSpec ? { cache: {
      instanceName: cacheInstanceName, tier: (cacheSpec.tier === 'STANDARD_HA' ? 'STANDARD_HA' : 'BASIC') as 'BASIC' | 'STANDARD_HA',
      memorySizeGb: Math.max(1, parseInt(cacheSpec.size ?? '1', 10) || 1),
      ...(cacheSpec.version ? { redisVersion: cacheSpec.version } : {}),
      network: cacheSpec.network ?? 'default', subnetwork: cacheSpec.subnetwork ?? cacheSpec.network ?? 'default', wireServices: cacheReady,
    } } : {}),
    ...(!cacheSpec && engineBinding.cache ? { retiredCache: true } : {}),
    ...(!releaseCommandFor(environmentSpec!) && engineBinding.releaseJob ? { retiredReleaseJob: true } : {}),
    queues: Object.entries(environmentSpec!.queues ?? {}).map(([name, queue]) => ({
      name, topicId: pubsubQueueResourceIds({ name: environmentName, platformBindings: { projectId: context.gcpProjectId } }, name, context.gcpProjectId).topicId,
      ...(queue.ackDeadlineSeconds ? { ackDeadlineSeconds: queue.ackDeadlineSeconds } : {}),
    })),
    retiredQueues: (engineBinding.queues ?? []).filter((name) => !environmentSpec!.queues?.[name]),
    ...(nativeDomains.length ? { domains: nativeDomains } : {}),
    ...(retiredDomains.length ? { retiredDomains } : {}),
    extraDomains: [...desiredDomains.map(item => item.domain), ...retiredDomains].filter(domain => ownerFor(domain) !== 'gcp-domain'),
    runtimeServiceAccountEmail: context.runtimeServiceAccountEmail,
    ...(secretScope.active ? { serviceIdentityAddresses: true } : {}),
    ...(secretScope.dedicatedRuntimeAccounts && { dedicatedRuntimeAccounts: Object.keys(secretScope.dedicatedRuntimeAccounts) }),
    storage: Object.entries(environmentSpec!.storage ?? {}).map(([name, storage]) => ({
      name, bucketName: engineBucketName(context.gcpProjectId, environmentName, name), location: storage.region, injectInto: storage.injectInto,
      ...(storage.access === 's3' ? { s3: { wired: s3Ready.includes(name) } } : {}),
      ...gcpStorageSettings(storage),
    })),
    retiredStorage: (engineBinding.storage ?? []).filter((name) => !environmentSpec!.storage?.[name]),
  });
  let planId = crypto.randomUUID();
  let grantChanges: RuntimeSecretGrant[] = [];
  let checkCreatingInstance = true;
  let plannedTeardownIds: string[] = [];
  let reviewedSetupLogin: 'create' | 'present' | undefined;
  let restoreSetupLogin = false;
  const planEnvironment = (adopt?: { databaseInstance?: string; buckets?: string[] }) => planWithCloudRunRevisionMinimums(input.services, async verifyPlannedChanges => {
    let databaseBlocker: string | undefined;
    const result = await engine.plan({ backend: gcpEngineBackend, configuration: configure(adopt), auth: context.auth,
      state: context.state, planId, verifyPlannedChanges: shown => {
        if (options.teardown) plannedTeardownIds = teardownResourceIds(shown, context.gcpProjectId, context.region);
        grantChanges = runtimeSecretGrantChanges(shown, context.gcpProjectId, context.runtimeServiceAccountEmail, Object.keys(secretScope.dedicatedRuntimeAccounts ?? {}));
        if (workerSettings?.changed && !reviewHostWorkerSettings(shown, { ...setupScope, projectId: context.gcpProjectId }, workerSettings.desired)) {
          databaseBlocker = 'The saved engine plan does not preserve the verified host and its other database flags.';
          return false;
        }
        if (setupLogin) {
          reviewedSetupLogin = reviewDedicatedSetupLogin(shown, setupScope);
          if (!reviewedSetupLogin || (reviewedSetupLogin === 'create' && !needsInitialSetup)) {
            databaseBlocker = 'The engine could not verify the setup login for this dedicated Cloud SQL instance. Check its saved state before changing database permissions.';
            return false;
          }
          if (!databaseCredential.ready) {
            const instance = reviewDedicatedSetupInstance(shown, setupScope);
            if (!instance) {
              databaseBlocker = 'The engine could not verify the instance and its environment owner before setting up the database login.';
              return false;
            }
            checkCreatingInstance = instance === 'create';
          }
        } else if ((shown as { resource_changes?: { address?: string }[] }).resource_changes?.some(row => row.address === GCP_DATABASE_SETUP_ADDRESS) || retireSetupLogin) {
          if (!(ownDatabaseDesired || retiringDatabase) || !retainedDatabaseSetupLogin(shown, setupScope)) {
            databaseBlocker = 'The engine could not verify the previously managed database setup login. Check its saved state before changing database permissions.';
            return false;
          }
          if (!retireSetupLogin) {
            // Replan with the exact state-owned login retained, or mapped for removal with its instance.
            restoreSetupLogin = true;
            return false;
          }
        }
        if (dedicatedAutomatedBackups) {
          const review = reviewDedicatedBackupPlan(shown, instanceName, { projectId: context.gcpProjectId, region: context.region, environmentId: context.environment.id });
          if ('blocked' in review) { databaseBlocker = review.blocked; return false; }
          // Creating a login or logical database can also appear as a grouped database create. Only a new instance needs adoption discovery.
          checkCreatingInstance = review.instance === 'create';
        }
        return verifyPlannedChanges(shown);
      } });
    return !result.ok && databaseBlocker ? { ...result, error: databaseBlocker } : result;
  });
  let planned = await planEnvironment();
  if (!planned.ok && restoreSetupLogin) {
    setupLogin = ownDatabaseDesired;
    retireSetupLogin = retiringDatabase;
    planId = crypto.randomUUID();
    planned = await planEnvironment();
  }
  if (!planned.ok) return { blocked: [redactEngineOutput(planned.error, context.auth.redact)], ...(planned.diagnostic ? { diagnostics: [planned.diagnostic] } : {}) };
  // A create for something that already exists means engine state lost track of it (for example,
  // an apply interrupted mid-create). Adopt it only with proof it is ours; otherwise block.
  const leftovers = await findOwnLeftovers(token, context, environmentName, planned.actions, databaseSpec && !placed && checkCreatingInstance ? instanceName : undefined,
    Object.keys(environmentSpec!.storage ?? {}));
  if ('blocked' in leftovers) return { blocked: [leftovers.blocked] };
  if (leftovers.databaseInstance || leftovers.buckets.length) {
    planId = crypto.randomUUID();
    planned = await planEnvironment(leftovers);
    if (!planned.ok) return { blocked: [redactEngineOutput(planned.error, context.auth.redact)], ...(planned.diagnostic ? { diagnostics: [planned.diagnostic] } : {}) };
  }
  // Queues, services and buckets recorded only in engine state are Hypervibe's own: the state belongs to this
  // environment alone. They get there when queue bindings were not yet recorded, or when an apply was cut off
  // after the engine created them and before Hypervibe wrote them down. Retire them by state address, then plan again.
  const stray = strayStateResources(planned.unmanagedDeletes);
  const strayQueues = stray.queues.filter((name) => !environmentSpec!.queues?.[name]);
  const strayServices = stray.services.filter((name) => !environmentSpec!.services[name] && !boundServices.includes(name));
  const strayStorage = stray.storage.filter((name) => !environmentSpec!.storage?.[name]);
  if (strayQueues.length || strayServices.length || strayStorage.length) {
    engineBinding.queues = [...new Set([...(engineBinding.queues ?? []), ...strayQueues])];
    engineBinding.storage = [...new Set([...(engineBinding.storage ?? []), ...strayStorage])];
    boundServices.push(...strayServices);
    planId = crypto.randomUUID();
    planned = await planEnvironment(leftovers);
    if (!planned.ok) return { blocked: [redactEngineOutput(planned.error, context.auth.redact)], ...(planned.diagnostic ? { diagnostics: [planned.diagnostic] } : {}) };
  }
  if (planned.blockers.length) return { blocked: planned.blockers };
  if ((host || protectedHost) && (planned.unmanagedDeletes.some(a => a.startsWith('google_sql_')) || planned.actions.some(action =>
    action.id === 'database:postgres' && (host ? action.type !== 'noop' : ['replace', 'destroy'].includes(action.type))))) {
    return { blocked: ['This plan would remove or replace a database that must stay on its existing instance. Release the hosted databases before changing that server.'] };
  }
  if (setupLogin && !reviewedSetupLogin) return { blocked: ['The engine could not verify the dedicated database setup login in the reviewed plan.'] };
  if (restorePoint && 'backupRunId' in restorePoint && recoverySource &&
      planned.actions.some(action => action.id === 'database:restore-copy' && ['create', 'replace'].includes(action.type))) {
    const read = (suffix: string) => sqlAdmin(token, context.gcpProjectId, 'instances/' + recoverySource.instanceName + suffix,
      { signal: AbortSignal.timeout(15_000), redirect: 'error' });
    if (!await retainedCloudSqlBackup(read, context.gcpProjectId, recoverySource.instanceName, restorePoint.backupRunId).catch(() => false)) {
      return { blocked: ['Choose a retained, successful automatic backup of this Cloud SQL instance.'] };
    }
  }
  // What each workload runs as and references under this plan. A workload the refreshed plan leaves
  // unchanged is already in that state; the rest are recorded when their change is applied.
  const scopeWorkloads = secretScope.active ? plannedScopeWorkloads(input) : undefined;
  if (scopeWorkloads) recordAppliedWorkloads(project.id, context.environment.id, scopeRecordsAtPlan(scopeWorkloads, planned.actions));
  const grantActions = planned.actions.filter(action => action.id.startsWith('secret-runtime-access:') && action.type !== 'noop');
  const changeIds = new Set(grantChanges.map(grant => 'secret-runtime-access:' + runtimeGrantKey(grant.secretId, grant.accountId)));
  if (changeIds.size !== grantChanges.length || grantActions.length !== grantChanges.length || !grantActions.every(action => changeIds.has(action.id))) {
    return { blocked: ['The engine changes could not be matched to the reviewed secret grants.'] };
  }
  const runtimeGrants: Record<string, ReviewedRuntimeSecretGrant> = {};
  const reviewGrant = runtimeSecretGrantReviewer(token, context.gcpProjectId, context.environment.id);
  for (const grant of grantChanges) {
    if (grant.accountId && grant.after && !Object.values(scopeWorkloads ?? {}).some(workload =>
      grant.after === 'serviceAccount:' + workload.identity && workload.secretIds.includes(grant.secretId))) {
      return { blocked: ['The proposed secret grant does not match a workload that uses the secret.'] };
    }
    const checked = await reviewGrant(grant);
    if ('blocked' in checked) return { blocked: [checked.blocked] };
    if (grant.before && !sameGrantOrigin(engineBinding, checked)) return { blocked: [originalSecretRequired(grant.secretId)] };
    runtimeGrants['secret-runtime-access:' + runtimeGrantKey(grant.secretId, grant.accountId)] = checked;
  }
  const replacementIdentities = new Map<string, ReviewedRuntimeSecretGrant>();
  for (const id of replacementVersions.keys()) {
    if (!planned.actions.some(action => action.id === 'secret-container:' + id && action.type === 'destroy' && action.requiresConfirm)) {
      return { blocked: [`The saved Google plan could not verify removal of the original secret ${id}.`] };
    }
    // A previous attempt can remove a grant before the secret itself is deleted.
    const original = Object.values(runtimeGrants).find(grant => grant.secretId === id && grant.before && !grant.after)
      ?? await reviewGrant({ secretId: id });
    if ('blocked' in original) return { blocked: [original.blocked] };
    if (Object.entries(engineBinding.runtimeSecretGrantOrigins ?? {}).some(([key, origin]) =>
      key.split(':')[0] === id && (origin.name !== original.name || origin.createTime !== original.createTime))) {
      return { blocked: [originalSecretRequired(id)] };
    }
    replacementIdentities.set(id, original);
  }

  // Releases push to the repository in this environment's region; project setup made only one.
  const repository = await observeImageRepository(token, context.gcpProjectId, context.region, fetch, !options.teardown && !engineBinding.kind);
  if (repository.state === 'unknown') return { blocked: [repository.reason] };
  let imageRepository: { planId: string; state: EngineStateIdentity } | undefined;
  let imageRepositoryActions: PlanAction[] = [];
  // A teardown never creates the shared image repository.
  if (repository.state === 'absent' && !options.teardown) {
    imageRepository = { planId: crypto.randomUUID(), state: imageRepositoryState(project.id, context.region, environmentProjectId) };
    const repositoryPlanned = await engine.plan({ backend: gcpEngineBackend, configuration: imageRepositoryConfiguration(context.gcpProjectId, context.region),
      auth: context.auth, state: imageRepository.state, planId: imageRepository.planId });
    if (!repositoryPlanned.ok) return { blocked: [redactEngineOutput(repositoryPlanned.error, context.auth.redact)], ...(repositoryPlanned.diagnostic ? { diagnostics: [repositoryPlanned.diagnostic] } : {}) };
    if (repositoryPlanned.blockers.length) return { blocked: repositoryPlanned.blockers };
    imageRepositoryActions = repositoryPlanned.actions.filter((action) => action.type !== 'noop');
    if (!imageRepositoryActions.length) imageRepository = undefined;
  }

  const domainBefore = [...new Map([...domainPlans.values()].flatMap(plan => plan.before).map(action => [action.id, action])).values()];
  const serviceActions = planned.actions.map(action => {
    const id = action.resource.name;
    if (action.id.startsWith('google-armor-preview:') && action.type !== 'noop') {
      return { ...action, requiresConfirm: true, reason: action.type === 'destroy'
        ? 'Remove the preview firewall and its request logging. No blocking rules are being removed.'
        : 'Preview SQL injection and cross-site scripting checks. Requests still pass. Google logs requests, which can include URLs and client addresses.' };
    }
    if (action.diff?.some(change => change.field === 'google_cloud_run_v2_service.ingress')) {
      return { ...action, requiresConfirm: true, reason: selectedFrontend?.loadBalancerOnly && action.id === 'service:' + selectedFrontend.service
        ? 'Allow public traffic through Google load balancing and keep internal traffic. Direct internet requests to the Cloud Run address will fail.'
        : 'Review the change to who can reach this service, including direct access to its Cloud Run address.' };
    }
    const original = replacementIdentities.get(id);
    if (action.id === 'secret-container:' + id && original) {
      return { ...action, reason: `Switch to workload identity and permanently delete ${id} and all its versions from Google Secret Manager. This does not revoke the key at its issuer.`,
        metadata: { ...action.metadata, replacedKey: replacements.get(id), replacedVersion: replacementVersions.get(id),
          replacedName: original.name, replacedCreateTime: original.createTime } };
    }
    const grant = runtimeGrants[action.id];
    if (grant) {
      const changes = [grant.before && `remove Secret Accessor from ${grant.before}`, grant.after && `grant Secret Accessor to ${grant.after}`].filter(Boolean);
      return {
        ...action,
        reason: `On ${grant.name}, ${changes.join(' and ')}.`,
        metadata: {
          ...action.metadata,
          secretGrant: {
            resource: grant.name,
            secretId: grant.secretId,
            ...(grant.before ? { before: grant.before } : {}),
            ...(grant.after ? { after: grant.after } : {}),
          },
        },
      };
    }
    if (!action.id.startsWith('domain:') || !['create', 'update', 'replace'].includes(action.type)) return action;
    const extra = domainPlans.get(action.resource.name)?.before.filter(before => before.type !== 'noop').map(before => before.id) ?? [];
    return extra.length ? { ...action, dependsOn: [...(action.dependsOn ?? []), ...extra] } : action;
  });
  const domainAfter = [...domainPlans.entries()].flatMap(([domain, plan]) => {
    const mapping = serviceActions.find(action => action.id === `domain:${domain}` && action.type !== 'noop');
    return plan.mappingPresent ? plan.after.map(action => mapping && action.type !== 'noop' ? { ...action, dependsOn: [mapping.id] } : action) : [];
  });
  const forgottenDomains: PlanAction[] = [];
  for (const domain of retiredDomains.filter(name => !serviceActions.some(action => action.id === `domain:${name}` && action.type !== 'noop'))) {
    if (!engineBinding.domains?.includes(domain) && !engineBinding.domainClaims?.[domain] && !unfinished.includes(domain)) continue;
    const observed = await observeDomainMapping(domainContext, domain);
    if (observed.state !== 'absent') return { blocked: [observed.state === 'unknown' ? observed.reason : 'The retired mapping remains present without a corresponding engine removal action. Preserve its state and refresh the plan.'] };
    if (!cancelledDomainProofs[domain]) return { blocked: ['The cancelled domain still needs verified DNS cleanup before its ownership receipt can be retired.'] };
    forgottenDomains.push({ id: `domain-forget:${domain}`, type: 'update', resource: { kind: 'domain', name: domain, provider: 'gcp' }, verified: true,
      reason: 'Confirm the cancelled domain and traffic DNS are absent, then finish cleanup without changing infrastructure.',
      metadata: { operation: 'gcpDomainForget', domain, gcpProjectId: context.gcpProjectId, region: context.region } });
  }
  const secretDependencies = (ids: string[]) => serviceActions.filter((action) => action.type !== 'noop' && ids.includes(action.id.replace(/^secret-container:/, '')) && action.id.startsWith('secret-container:')).map((action) => action.id);
  for (const action of secretActions) {
    const dependencies = secretDependencies([String(action.metadata?.secretId)]);
    if (dependencies.length && action.type !== 'noop') action.dependsOn = dependencies;
  }
  const databaseAction = serviceActions.find((action) => action.id === 'database:postgres');
  // Whatever the saved records say, a server that would really be created is never given an assumed version.
  if (databaseSpec && !placed && !databaseSpec.version && databaseAction?.type === 'create' && databaseAction.metadata?.engineAdopt !== true) return { blocked: [chooseCloudSqlVersion(environmentName)] };
  if (reviewedSetupLogin === 'create' && databaseAction) {
    databaseAction.reason += ' Create a private setup login on this dedicated instance so the app logins can run without server administration privileges.';
  }
  if (dedicatedAutomatedBackups && databaseAction?.metadata?.engineAdopt === true) {
    databaseAction.reason += ` This plan adopts ${instanceName} with its current settings. Run hv_plan again to review its automated backups.`;
  }
  if (dedicatedAutomatedBackups && databaseAction?.diff?.some(change => change.field === 'google_sql_database_instance.settings.0.backup_configuration.0.enabled')) {
    databaseAction.reason += ` Enable automated Cloud SQL backups on ${instanceName}. Google bills for backup storage.`;
  }
  if (protectedHost && !databaseSpec?.allowWorkerQueries && !workerWakeNames(environmentSpec!).length
    && databaseAction?.diff?.some(entry => /\.(data_api_access|database_flags)(\.|$)/.test(entry.field))
    && dependants.some(name => {
      const saved = ctx.repos.environments.findByProjectAndName(project.id, name)?.platformBindings.engine as EngineBinding | undefined;
      return saved?.databaseHost?.onDemand || Object.values(spec.environments[name]?.services ?? {}).some(s => s.onDemand);
    })) {
    return { blocked: ['A worker in a dependent environment needs the Data API and IAM authentication. Keep database.allowWorkerQueries enabled on its host.'] };
  }
  if (workerSettings?.changed) {
    const unrelated = databaseAction?.diff?.some(entry => !/^google_sql_database_instance\.settings\.0\.(data_api_access|database_flags)(\.|$)/.test(entry.field));
    if (!databaseAction || databaseAction.type !== 'update' || unrelated || serviceActions.some(action => action !== databaseAction && action.type !== 'noop')) {
      return { blocked: ['Review the database host worker settings on their own. Resolve other infrastructure differences before enabling the Data API.'] };
    }
    databaseAction.requiresConfirm = true;
    databaseAction.reason = `Enable the Cloud SQL Data API and IAM database authentication on ${instanceName} for workers in dependent environments. Google may restart the instance, briefly interrupting its applications.`;
  }
  const placedActions = placed?.actions ?? [];
  for (const action of placedActions) {
    const dependencies = typeof action.metadata?.secretId === 'string' ? secretDependencies([action.metadata.secretId]) : [];
    if (dependencies.length && action.type !== 'noop') action.dependsOn = [...new Set([...(action.dependsOn ?? []), ...dependencies])];
  }
  const onDemandWorkers = workerWakeNames(environmentSpec!);
  const wakeUser = context.runtimeServiceAccountEmail ? iamDatabaseUser(context.runtimeServiceAccountEmail) : undefined;
  const credentialActions = databaseSpec && !placed
    ? await planDatabaseCredential({
      token, context, environmentName, database, databaseSecretId, labels,
      observation: databaseCredential,
      appAccess: databaseSpec.appAccess ?? (setupLogin && !databaseCredential.ready ? 'database-only' : undefined),
      workerIamUser: onDemandWorkers.length ? wakeUser : undefined,
      dependsOn: [...(databaseAction && databaseAction.type !== 'noop' ? [databaseAction.id] : []), ...secretDependencies([databaseSecretId])],
      servicesUpdating: serviceActions.some((action) => action.id.startsWith('service:') && action.type !== 'noop'),
    })
    : [];
  if ('blocked' in credentialActions) return { blocked: [credentialActions.blocked] };
  // Even an incomplete restore may replace tables and invalidate earlier grants.
  const copiedAt = engineBinding.migration?.copiedAt ?? engineBinding.migration?.copyAttempt?.startedAt;
  const grantStale = engineBinding.workerWakeGrant !== wakeUser
    || Boolean(copiedAt && (!engineBinding.workerWakeGrantAt || engineBinding.workerWakeGrantAt < copiedAt));
  const workerAppAccess = databaseSpec?.appAccess ?? databaseCredential.appAccess;
  const wakeGrantActions: PlanAction[] = databaseSpec && !placed && wakeUser && onDemandWorkers.length && grantStale ? [{
    id: 'worker-wake-grant:postgres', type: 'update', verified: true,
    resource: { kind: 'database', name: 'postgres', provider: 'gcp' },
    reason: workerAppAccess ? `Let the on-demand worker login ${wakeUser} connect to ${database.databaseName} on ${instanceName} and read the app's tables to count pending work.`
      : `Hypervibe will let the on-demand worker waker read pending work: read-only access to the app's tables for ${wakeUser}.`,
    dependsOn: [databaseAction, ...credentialActions, ...serviceActions.filter((action) => onDemandWorkers.some((name) => action.id === `service:${name}`))]
      .filter((action): action is PlanAction => Boolean(action && action.type !== 'noop')).map((action) => action.id),
    metadata: { operation: ENGINE_WORKER_WAKE_GRANT_OPERATION, gcpProjectId: context.gcpProjectId, instanceName, databaseName: database.databaseName,
      secretId: databaseSecretId, iamUser: wakeUser, ...(workerAppAccess ? { appAccess: workerAppAccess, region: context.region, labels } : {}) },
  }] : [];
  if (regions && !regions.retainedBy(serviceActions)) return { blocked: regions.warnings };
  const cacheAction = serviceActions.find((action) => action.id === 'cache:redis');
  // No default version: a cache Google would really create needs one recorded. An existing cache is never asked.
  if (cacheSpec && !cacheSpec.version && actionCreates(cacheAction, 'google_redis_instance.cache')) return { blocked: [chooseMemorystoreVersion(environmentName)] };
  const s3CredentialActions: PlanAction[] = pendingS3Storage.map((storageName) => {
    const bucketAction = serviceActions.find((action) => action.id === `storage:${storageName}`);
    return {
      id: `storage-s3-key:${storageName}`, type: 'create', verified: true,
      resource: { kind: 'secret', name: `${storageName} S3 access key`, provider: 'gcp' },
      reason: `Hypervibe will create an S3-compatible access key for the app's runtime identity and store it in Secret Manager, so code written for S3 can use the ${storageName} bucket unchanged.`,
      dependsOn: [...(bucketAction && bucketAction.type !== 'noop' ? [bucketAction.id] : []), ...secretDependencies(S3_COMPATIBLE_SECRET_KEYS.map((key) => engineSecretId(environmentName, `${storageName}_${key}`)))],
      metadata: { operation: ENGINE_STORAGE_S3_KEY_OPERATION, gcpProjectId: context.gcpProjectId, storageName,
        runtimeServiceAccountEmail: context.runtimeServiceAccountEmail,
        secretIds: Object.fromEntries(S3_COMPATIBLE_SECRET_KEYS.map((key) => [key, engineSecretId(environmentName, `${storageName}_${key}`)])),
        labels: { ...labels, 'hv-storage': storageName } },
    };
  });
  const cacheCredentialActions: PlanAction[] = cacheSpec && !cacheReady ? [{
    id: 'cache-credential:redis', type: 'create', verified: true,
    resource: { kind: 'secret', name: ENGINE_CACHE_URL_KEY, provider: 'gcp' },
    reason: `Hypervibe will store the Redis connection URL in Secret Manager (${cacheSecretId}) so services can use it.`,
    dependsOn: [...(cacheAction && cacheAction.type !== 'noop' ? [cacheAction.id] : []), ...secretDependencies([cacheSecretId])],
    metadata: { operation: ENGINE_CACHE_CREDENTIAL_OPERATION, gcpProjectId: context.gcpProjectId, region: context.region,
      instanceName: cacheInstanceName, secretId: cacheSecretId, labels: { ...labels, 'hv-cache-instance': cacheInstanceName } },
  }] : [];
  // The complete engine segment creates containers before operational value writes.
  // Record the reviewed exclusion before changing any workloads, including when a later cloud action fails.
  const retireImports: PlanAction[] = importBinding === engineBinding || options.teardown ? [] : [{
    id: 'database-alias-imports:retain', type: 'update', resource: { kind: 'secret', name: 'database alias imports', provider: 'gcp' }, verified: true,
    reason: `Stop using previous imports for database aliases (${importBinding.retainedDatabaseAliasImports!.join(', ')}). Keep their existing secret containers.`,
    metadata: { operation: 'gcpRetainDatabaseAliasImports', gcpProjectId: context.gcpProjectId, keys: importBinding.retainedDatabaseAliasImports },
  }];
  const forgetFrontend: PlanAction[] = !selectedFrontend && engineBinding.httpsFrontend ? [{
    id: 'google-https-forget:' + engineBinding.httpsFrontend.hostname, type: 'update', verified: true, requiresConfirm: true,
    resource: { kind: 'domain', provider: 'gcp', name: engineBinding.httpsFrontend.hostname },
    dependsOn: serviceActions.filter(action => ['google-https:', 'google-http-redirect:', 'google-armor-preview:'].some(prefix => action.id === prefix + engineBinding.httpsFrontend!.hostname)).map(action => action.id),
    reason: 'Confirm Google has removed the complete HTTPS frontend and release its local ownership receipt.',
    metadata: { operation: 'gcpHttpsForget', gcpProjectId: context.gcpProjectId },
  }] : [];
  const ordinary = [...forgetFrontend, ...retireImports, ...imageRepositoryActions, ...domainBefore, ...serviceActions, ...secretActions, ...credentialActions, ...placedActions, ...wakeGrantActions, ...cacheCredentialActions, ...s3CredentialActions, ...domainAfter, ...forgottenDomains];
  // A database placed elsewhere is not an instance of this environment's to find gone: its own removal step, which the
  // cleanup waits for like every other change, is the proof.
  let actions = options.teardown ? gcpTeardownActions(ordinary, context, environmentName, placed ? { ...engineBinding, database: undefined } : engineBinding) : ordinary;
  if (host && engineBinding.database && options.teardown) actions = actions.filter(action => action.id !== 'cleanup:leftovers');
  describeFixedWorkerCountChanges(serviceActions, environmentSpec!, 'google_cloud_run_v2_worker_pool.scaling.0.manual_instance_count');
  describeCronSchedulePauseChanges(serviceActions, environmentSpec!, 'google_cloud_scheduler_job.paused');
  describeStorageAutoTieringChanges(serviceActions, environmentSpec!, 'gcp');
  const boundServiceRecords = (context.environment.platformBindings as { services?: Record<string, { workerPoolName?: string }> }).services ?? {};
  const workerCutoverWarnings = Object.entries(environmentSpec!.services)
    .filter(([name, service]) => isQueueOnDemandWorker(service) && Boolean(boundServiceRecords[name]?.workerPoolName))
    .map(([name]) => `Worker ${name} is moving from a Cloud Run worker pool to a private scale-to-zero Cloud Run service. Deploy an image with POST /_hypervibe/drain and retry-safe job claiming before or right after applying; the 5-minute fallback schedule starts paused until the first release.`);
  const hostTransitionWarnings = host?.legacySqlWakerRetained
    ? ['The hosted database still keeps its legacy SQL-waker login and access grant so you can roll back to onDemand.pendingWorkQuery while verifying the new worker; teardown removes them when the environment is retired.']
    : [];
  const notices = new PlanNoticeCollector();
  const incidentOffers = !options.teardown ? incidentEmailSuggestions(spec, environmentName) : [];
  for (const offer of incidentOffers) notices.add(suppressNotice(offer));
  const releaseNote = notices.add(gcpReleaseStepNotice())!;
  const noServicesNote = !anyService ? notices.add(noServicesDeclaredNotice()) : undefined;
  let databaseNote: string | undefined;
  if (databaseShape && databaseAction && databaseAction.type !== 'noop' && !(dedicatedAutomatedBackups && databaseAction.metadata?.engineAdopt)) {
    if (boundDatabase && (databaseSpec?.size === undefined || databaseSpec.deletionProtection === undefined)) {
      databaseNote = notices.add(technicalNotice(EXISTING_CLOUD_SQL_SETTINGS_WARNING));
    } else {
      databaseNote = databaseShape.displayCostSummary
        ? notices.add(costNotice(databaseShape.summary, databaseShape.displayCostSummary))
        : databaseShape.summary;
    }
  }
  const redisNextNote = cacheSpec && !cacheReady && anyService ? notices.add(gcpNextPrerequisiteNotice('redis')) : undefined;
  const databaseNextNote = databaseSpec && !databaseCredentialReady && anyService ? notices.add(gcpNextPrerequisiteNotice('database')) : undefined;
  const warnings = [
    ...(!options.teardown ? residencyWarnings(spec, environmentName, context.environment) : []),
    ...incidentOffers,
    ...(regions?.warnings ?? []), ...secretScope.warnings,
    releaseNote,
    ...(missingKeys.length ? [missingOutsideKeysMessage(environmentName, missingKeys, environmentSpec?.recaptcha, environmentSpec?.turnstile, cloudKeylessContext)] : []),
    ...(noServicesNote ? [noServicesNote] : []),
    ...(databaseNote ? [databaseNote] : []),
    ...(redisNextNote ? [redisNextNote] : []),
    ...(databaseNextNote ? [databaseNextNote] : []),
    ...(placed?.warnings ?? []),
    ...workerCutoverWarnings,
    ...hostTransitionWarnings,
    ...continuousWorkerWarnings(environmentSpec!),
  ];
  if (!options.teardown && (monitorsEnvironment(environmentSpec) || gcpObserverNeedsRevocation(project.id, environmentName, context.environment.platformBindings))) {
    const coverage = runtimeMonitoringCoverageNotice(spec, environmentName, actions);
    if (coverage) warnings.push(notices.add(coverage)!);
    const pending = ordinary.filter(action => action.type !== 'noop');
    if (pending.some(action => action.metadata?.operation !== 'gcpDomainReady')) {
      warnings.push(notices.add(suppressNotice(gcpInfrastructureNotes.monitoring))!);
    } else {
      const monitoring = await planGcpRuntimeObserver(ctx, params);
      if (monitoring && 'blocked' in monitoring) return monitoring;
      // Waiting for an issued certificate can take hours and does not change any monitoring target.
      if (monitoring) actions = [...ordinary.filter(action => action.type === 'noop'), monitoring];
    }
  }
  if (options.teardown) {
    warnings.splice(0, warnings.length,
      `Removes Google Cloud environment ${environmentName} (project ${context.gcpProjectId}, ${context.region}). This cannot be undone.`,
      ...googleBackupTeardownWarnings(context.environment),
      ...(placed ? placed.warnings : engineBinding.database ? ['The database is deleted with its backups; export it first if you need the data.'] : []),
      `The project's own setup (enabled services, permissions, image repository and build storage) stays, for ${project.name}'s other environments. Once no environments (or shared database server) remain in ${context.gcpProjectId}, remove a Hypervibe-created project with ${removeProjectCall({ provider: 'cloudrun', projectName: project.name, gcpProjectId: context.gcpProjectId })}.`);
  }
  const observedGenerations = await serviceGenerations(token, context, environmentName);
  if ('blocked' in observedGenerations) return { blocked: [observedGenerations.blocked] };
  return withDomainReadiness(await recordPlan(actions, warnings, {
    planId, state: context.state, gcpProjectId: context.gcpProjectId, region: context.region,
    ...(options.teardown ? { teardown: true, teardownResourceIds: plannedTeardownIds } : {}),
    ...(aliasKeys.size || retainedAliasIds.size ? { databaseAliasImports: importBinding.retainedDatabaseAliasImports ?? [] } : {}),
    ...(Object.keys(runtimeGrants).length ? { runtimeGrants } : {}),
    ...(googleHttps.observed && { frontend: { phase: googleHttps.observed.phase, fingerprint: googleHttps.observed.fingerprint } }),
    ...(scopeWorkloads ? { scopeWorkloads } : {}),
    ...(secretScope.dedicatedRuntimeAccounts && { dedicatedRuntimeAccounts: secretScope.dedicatedRuntimeAccounts }),
    ...(workerSettings?.changed && { workerSettingsFingerprint: workerSettings.fingerprint }),
    ...(reviewedSetupLogin ? { setupLogin: reviewedSetupLogin } : {}),
    ...(retireSetupLogin ? { retiredSetupLoginInstance: instanceName } : {}),
    observedGenerations: observedGenerations.generations, ...(databaseSpec && !placed ? { database: { instanceName } } : {}),
    ...(placed ? { sharedDatabase: placed.reviewed } : {}),
    ...(imageRepository ? { imageRepository } : {}),
    ...(cacheSpec ? { cache: { instanceName: cacheInstanceName } } : {}),
    domainClaims, cancelledDomainProofs,
  }, options.teardown ? undefined : notices.notices()), customDomains, primary);
}

/** Plan action that changes a workload's identity or secret references. */
function scopeWorkloadActionId(workload: string): string {
  return workload === RELEASE_WORKLOAD ? 'release-job:migrations' : `service:${workload}`;
}

/** Identity and referenced secrets of every workload in the planned configuration. */
export function plannedScopeWorkloads(input: Pick<GcpCloudRunEngineInput, 'services' | 'releaseJob'>): Record<string, GcpAppliedWorkload> {
  const entry = (service: GcpCloudRunEngineInput['services'][number]): GcpAppliedWorkload => ({
    identity: service.runtimeServiceAccountEmail,
    secretIds: [...new Set(Object.values(service.secretEnv ?? {}).map(reference => reference.secretId))].sort(),
  });
  return {
    ...Object.fromEntries(input.services.map(service => [service.logicalName, entry(service)])),
    ...(input.releaseJob ? { [RELEASE_WORKLOAD]: entry(input.releaseJob) } : {}),
  };
}

/** At plan time only a workload the refreshed plan leaves unchanged is known to be in the planned state. */
export function scopeRecordsAtPlan(workloads: Record<string, GcpAppliedWorkload>, actions: PlanAction[]): Record<string, GcpAppliedWorkload> {
  return Object.fromEntries(Object.entries(workloads)
    .filter(([name]) => actions.some(action => action.id === scopeWorkloadActionId(name) && action.type === 'noop')));
}

/** After an apply only a workload whose every address succeeded is known to run as reviewed; a deleted one loses its record. */
export function scopeRecordsAfterApply(workloads: Record<string, GcpAppliedWorkload>, members: PlanAction[], outcomes: Record<string, string>): Record<string, GcpAppliedWorkload | undefined> {
  const succeeded = (member: PlanAction) => {
    const addresses = engineSegmentOf(member)?.addresses ?? [];
    return addresses.length > 0 && addresses.every(address => outcomes[address] === 'succeeded');
  };
  const changes: Record<string, GcpAppliedWorkload | undefined> = {};
  for (const [name, workload] of Object.entries(workloads)) {
    const member = members.find(entry => entry.id === scopeWorkloadActionId(name) && entry.type !== 'destroy');
    if (member && succeeded(member)) changes[name] = workload;
  }
  for (const member of members.filter(entry => entry.type === 'destroy' && entry.id.startsWith('service:'))) {
    if (succeeded(member)) changes[member.resource.name] = undefined;
  }
  return changes;
}

// ---------------------------------------------------------------- Apply

/** Recheck the originating Google claim before an independently authenticated DNS apply. */
export async function verifyGcpDnsSource(ctx: CommandContext, project: Project, spec: ProjectSpec,
  source: Record<string, unknown>): Promise<{ ready: boolean; reason?: string }> {
  const fail = (reason: string) => ({ ready: false, reason });
  if (typeof source.environmentName !== 'string' || typeof source.domain !== 'string') return fail('The saved Google DNS source is incomplete.');
  const environmentSpec = spec.environments[source.environmentName];
  if (!environmentSpec) return fail('The custom-domain environment changed after review.');
  const route = environmentDomains(environmentSpec).find(item => item.domain === source.domain);
  if (source.remove !== !route) return fail('The custom-domain intent changed after review.');
  const context = await resolveEngineContext(ctx, project, spec, source.environmentName);
  if ('blocked' in context) return fail(context.blocked);
  if (source.gcpProjectId !== context.gcpProjectId || source.region !== context.region) return fail('The Google project or region changed after review.');
  const domainContext = { adapter: context.adapter, gcpProjectId: context.gcpProjectId, region: context.region,
    ...(route?.service && { serviceName: serviceResourceName(context, source.environmentName, route.service) }) };
  if (!source.remove && (!route?.service || source.serviceName !== domainContext.serviceName)) return fail('The custom-domain service changed after review.');
  const replacement = forwardedDirectRoute(environmentSpec, context.environment);
  const forwarded = replacement && 'review' in replacement && replacement.review?.hostname === source.domain ? replacement.review.recordId : undefined;
  if (replacement && 'blocked' in replacement) return fail(replacement.blocked!);
  if (!source.remove && source.forwarded !== forwarded) return fail('The serving DNS ownership changed after review. Run hv_plan again.');
  const observed = await observeDomainMapping(domainContext, source.domain);
  if (observed.state === 'unknown') return fail(observed.reason);
  const fingerprint = observed.state === 'present' ? observed.sourceFingerprint : 'absent';
  if (fingerprint !== source.sourceFingerprint) return fail('The Google domain mapping changed after DNS planning. Run hv_plan again.');
  if (source.retainedAlias) {
    const { existingGoogleAlias, domainHttpsReady } = await import('./infrastructure-engine-domain.js');
    const healthy = await domainHttpsReady(source.domain, route?.service ? environmentSpec.services[route.service]!.healthCheckPath ?? '/' : '/');
    const retained = await existingGoogleAlias(source.domain, route?.dns, observed, healthy);
    if (!retained?.alias || !isDeepStrictEqual(retained.alias, source.retainedAlias)) return fail('The adopted Google alias or its public HTTPS proof changed after DNS planning.');
  }
  if (observed.state === 'present') {
    const saved = (context.environment.platformBindings.engine as EngineBinding | undefined)?.domainClaims?.[source.domain];
    const owner = gcpDomainDnsOwner(context.environment, source.domain, environmentSpec.domain, saved && (saved.owner ?? 'gcp-domain'));
    return verifyGcpDomainEngineOwnership(context, source.domain, observed, owner !== 'gcp-domain');
  }
  return { ready: true };
}


/** Bound Cloud Run workloads: services record serviceId, scheduled jobs jobName, workers workerPoolName. */
export function boundWorkloads(environment: Environment): Array<{ name: string; kind: WorkloadKind; resource: string }> {
  const bound = (environment.platformBindings as { services?: Record<string, WorkloadAddress> }).services ?? {};
  return Object.entries(bound).flatMap(([name, binding]) => {
    const target = hostingWorkloadTarget(binding, 'recovery');
    return target ? [{ name, ...target }] : [];
  });
}

/**
 * Cloud Run generation of every bound service. A saved plan carries the
 * values it read at plan time (including the running image), so applying it
 * after any other write, such as a release, could roll that write back.
 */
async function serviceGenerations(token: string, context: EngineContext, environmentName: string): Promise<{ generations: Record<string, string> } | { blocked: string }> {
  void environmentName;
  const generations: Record<string, string> = {};
  for (const workload of boundWorkloads(context.environment)) {
    const observed = await cloudRunGet(token, context.gcpProjectId, context.region, workload.resource, workload.kind);
    if (observed.state === 'unknown') return { blocked: observed.reason };
    generations[workload.name] = observed.state === 'present' ? String(observed.value.generation ?? '') : 'absent';
  }
  return { generations };
}

export async function applyInfrastructureEngine(ctx: CommandContext, params: EngineApplyParams,
  loaded = new ConvergeExecutor().loadPlan(params.planId)): Promise<EngineApplyOutcome> {
  if ('error' in loaded) return { kind: 'blocked', reason: loaded.error };
  const { document, run } = loaded;
  const name = document.environmentName;
  const declared = params.spec.environments[name];
  if (document.scope === 'domain-registration') {
    return applyRegistrarStage(ctx, new ConvergeExecutor(), loaded, params.project, declared, params.specRevision, params.confirmActions);
  }
  const environment = ctx.repos.environments.findByProjectAndName(params.project.id, name);
  const cloud = environment && run.id === params.planId && run.projectId === params.project.id && run.environmentId === environment.id
    ? cloudEngineForPlan(document, params.spec, environment) : undefined;
  if (!cloud) return { kind: 'blocked', reason: 'The saved plan does not identify one matching cloud target for this operation. Run hv_plan again.' };
  const review = document.engine as { projectManagement?: unknown; teardown?: boolean; serverRemoval?: boolean };
  if (document.scope === 'project-engine-state') {
    return (await import('./project-management-state.js')).applyProjectManagement(ctx, params, name, review.projectManagement, cloud.projectManagement);
  }
  if (review.teardown === true) {
    const blocker = teardownSpecBlocker({ ...params, environmentName: name });
    if (blocker) return { kind: 'blocked', reason: blocker };
  }
  if (review.serverRemoval !== true && cloud.observeDomain && cloudDomainRemovalPending(environment, declared, review.teardown === true)) {
    return { kind: 'blocked', reason: 'A custom hostname still routes to this environment. Review its DNS removal before changing the hosting resources.' };
  }
  const outcome = await cloud.apply(ctx, { ...params, document });
  return outcome.kind === 'blocked' ? { ...outcome, provider: cloud.id } : outcome;
}

/** The environment state path survives retries. Pin its cloud target before dispatching its first approved write. */
function claimGcpApplyTarget(ctx: CommandContext, context: EngineContext, selectedProjectId?: string): string | undefined {
  const repo = ctx.repos.environments;
  const current = repo.findById(context.environment.id);
  if (!current) return 'The reviewed environment no longer exists. Run hv_plan again.';
  const bindings = current.platformBindings;
  const conflict = gcpEnvironmentBindingConflict(bindings, context.gcpProjectId, context.region)
    ?? gcpUnboundStateConflict(current, selectedProjectId);
  if (conflict) return conflict;
  const target = { provider: 'cloudrun', projectId: context.gcpProjectId, environmentId: context.region, region: context.region };
  if (Object.entries(target).every(([key, value]) => bindings[key] === value)) return;
  if (!repo.replacePlatformBindingsIfUnchanged(current, { ...bindings, ...target })) {
    return 'The environment bindings changed before apply. Run hv_plan again.';
  }
  repo.syncRepoBindingsForId(current.id);
}

/** Applies a reviewed Google Cloud plan. */
export async function applyGcpInfrastructureEngine(ctx: CommandContext, params: ReviewedEngineApply): Promise<EngineApplyOutcome> {
  const executor = new ConvergeExecutor();
  const document = params.document as PlanRunDocument & { engine: { planId: string; state: EngineStateIdentity; gcpProjectId: string; region: string; observedGenerations?: Record<string, string>; database?: { instanceName: string }; cache?: { instanceName: string };
    teardown?: boolean; teardownResourceIds?: string[]; workerSettingsFingerprint?: string; databaseHost?: HostReceipt; setupLogin?: 'create' | 'present'; retiredSetupLoginInstance?: string; databaseAliasImports?: string[];
    runtimeGrants?: Record<string, ReviewedRuntimeSecretGrant>;
    runtimeAccount?: string;
    frontend?: Pick<FrontendObservation, 'phase' | 'fingerprint'>;
    scopeWorkloads?: Record<string, GcpAppliedWorkload>;
    dedicatedRuntimeAccounts?: Record<string, string>;
    imageRepository?: { planId: string; state: EngineStateIdentity };
    sharedDatabase?: unknown; serverRemoval?: boolean;
    domainClaims?: EngineBinding['domainClaims']; cancelledDomainProofs?: Record<string, { zoneFingerprint: string; connectionId: string }> } };
  const environmentName = document.environmentName;
  if (document.engine.serverRemoval === true) return (await import('./gcp-shared-database-removal.js')).applyGcpSharedDatabaseRemoval(ctx, params);
  const context = await resolveEngineContext(ctx, params.project, params.spec, environmentName);
  if ('blocked' in context) return { kind: 'blocked', reason: context.blocked };
  const reviewed = document.engine;
  const browserBlocker = browserAccessBlocker(context.environment, context.gcpProjectId, context.region,
    reviewed.teardown ? undefined : params.spec.environments[environmentName]);
  if (browserBlocker) return { kind: 'blocked', reason: browserBlocker };
  if (reviewed.teardown && (monitorsEnvironment(params.spec.environments[environmentName]) || gcpObserverNeedsRevocation(params.project.id, environmentName, context.environment.platformBindings))) {
    return { kind: 'blocked', reason: 'Remove Google monitoring alarms and any legacy observer access with hv_plan and hv_apply before applying this environment teardown.' };
  }
  const reviewedDatabase = gcpDatabaseLocation(reviewed.gcpProjectId, reviewed);
  if (reviewed.state.environmentId !== context.environment.id || reviewed.gcpProjectId !== context.gcpProjectId || reviewed.region !== context.region) {
    return { kind: 'blocked', reason: 'The reviewed plan targets a different environment, GCP project or region. Re-run hv_plan.' };
  }
  // Older previews omitted the project on the last step, after the forwarding rules would already be gone.
  if (document.actions.some(action => action.metadata?.operation === 'gcpHttpsForget' && action.metadata.gcpProjectId !== context.gcpProjectId)) {
    return { kind: 'blocked', reason: 'Run hv_plan again to verify the Google project before removing the HTTPS frontend.' };
  }
  if (!reviewed.teardown && reviewed.runtimeAccount !== (context.schedulerServiceAccountEmail ? context.runtimeServiceAccountEmail : undefined)) {
    return { kind: 'blocked', reason: 'The environment’s runtime account changed after review. Re-run hv_plan.' };
  }
  if (!reviewed.teardown && document.actions.some(action => action.type !== 'noop')) {
    const saved = context.environment.platformBindings.engine as EngineBinding | undefined;
    const aliases = databaseEnvAliasKeys(params.spec.environments[environmentName]!);
    const retained = retainDatabaseAliasImports(saved ?? {}, aliases).retainedDatabaseAliasImports ?? [];
    if ((aliases.size || retained.length || reviewed.databaseAliasImports) && JSON.stringify(reviewed.databaseAliasImports) !== JSON.stringify(retained)) {
      return { kind: 'blocked', reason: 'Run hv_plan again to review the current target database aliases and their secret references before applying.' };
    }
  }
  const engine = await openTofuEngine();
  if ('blocked' in engine) return { kind: 'blocked', reason: engine.blocked };
  const teardownIds = new Set(reviewed.teardownResourceIds);
  if (reviewed.teardown) {
    // A pre-upgrade deletion may have already removed these IDs from both the bindings and OpenTofu state.
    const earlier = ctx.repos.runs.unfinishedGoogleTeardowns(params.project.id, context.environment.id, context.gcpProjectId, context.region);
    const legacy = earlier.map(run => run.plan as unknown as typeof document);
    if (!reviewed.teardownResourceIds) legacy.push(document);
    for (const previous of legacy) {
      const planId = previous.engine?.planId;
      const segment = previous.actions.map(engineSegmentOf).find(item => item?.addresses.some(address =>
        /^(google_cloud_scheduler_job|google_workflows_workflow|google_pubsub_subscription|google_cloud_tasks_queue)\./.test(address)));
      if (!planId || !segment) continue;
      const retained = await engine.inspectReviewedPlan({ backend: gcpEngineBackend, state: context.state, auth: context.auth, planId, segment,
        project: shown => teardownResourceIds(shown, context.gcpProjectId, context.region) });
      if (!retained.ok) return { kind: 'blocked', reason: `Hypervibe needs the saved Google teardown plan ${planId} to identify its schedules, workflows and subscriptions. Retry from the computer holding that plan. ${retained.error}` };
      for (const id of retained.value) teardownIds.add(id);
    }
  }
  const token = await context.adapter.engineAccessToken();

  if (reviewed.dedicatedRuntimeAccounts) {
    const access = await gcpSecretScopeGate(ctx, params.project, params.spec, environmentName, {
      gcpProjectId: context.gcpProjectId, runtimeServiceAccountEmail: context.runtimeServiceAccountEmail, accessToken: async () => token,
    });
    if (access.blocked || !isDeepStrictEqual(access.dedicatedRuntimeAccounts, reviewed.dedicatedRuntimeAccounts)) {
      return { kind: 'blocked', reason: access.blocked ?? 'The dedicated runtime accounts changed after review. Run hv_plan again.' };
    }
  }

  const removingHost = Boolean(reviewed.teardown || !params.spec.environments[environmentName]?.database);
  const host = await resolveDatabaseHost(ctx, params.project, params.spec, context, removingHost);
  if (host && 'blocked' in host) return { kind: 'blocked', reason: host.blocked! };
  if (!isDeepStrictEqual(host?.receipt, reviewed.databaseHost) || !isDeepStrictEqual(document.lockEnvironmentIds ?? [], host ? [host.receipt.identity.id] : [])) {
    return { kind: 'blocked', reason: 'The owner or consumer of the reviewed database changed. Run hv_plan again.' };
  }
  const hostTokens = { hostToken: host?.ownerToken ?? '', consumerToken: token };
  const stageAction = document.actions.find(action => ['gcpDatabaseHostAccess', 'gcpDatabaseHostLogins', 'gcpDatabaseHostForget'].includes(String(action.metadata?.operation)));
  if (host && !stageAction && !removingHost && document.actions.some(a => a.type !== 'noop')) {
    try { await verifyDatabaseHostAccess(host.accessTarget, hostTokens); }
    catch { return { kind: 'blocked', reason: 'The reviewed connection permissions to the database host could not be verified. Run hv_plan again.' }; }
  }
  const ownerThreat = () => {
    const dependencies = hostDependants(ctx, params.project, params.spec, context.environment);
    return dependencies.length > 0 && (reviewed.teardown || document.actions.some(a => a.id === 'database:postgres' && ['replace', 'destroy'].includes(a.type)))
      ? `Release the databases of ${dependencies.join(', ')} before removing this host.` : undefined;
  };
  const threatened = ownerThreat();
  if (threatened) return { kind: 'blocked', reason: threatened };
  if (document.actions.some(action => action.type !== 'noop' && action.metadata?.operation === ENGINE_STORAGE_S3_KEY_OPERATION)) {
    const access = await checkHmacCreateAccess(token, context.gcpProjectId);
    if (access.state !== 'granted') return { kind: 'blocked', reason: access.state === 'missing' ? storageS3AccessMessage(access.message, environmentName) : access.message };
  }
  const claimTarget = () => claimGcpApplyTarget(ctx, context, context.preparationProjectId);
  const applyToTarget = (change: () => Promise<ActionResult> | ActionResult): Promise<ActionResult> | ActionResult => {
    const conflict = claimTarget();
    return conflict ? { success: false, status: 'blocked', message: conflict } : change();
  };
  const recheckHost = async (): Promise<string | undefined> => {
    if (!host) return;
    const current = ctx.repos.environments.findById(context.environment.id);
    if (!current) return 'The database consumer no longer exists.';
    const seen = await resolveDatabaseHost(ctx, params.project, params.spec, { ...context, environment: current }, removingHost);
    if (!seen || 'blocked' in seen || !isDeepStrictEqual(seen.receipt, host.receipt)) return 'The owner, consumer or database permissions changed during apply. Run hv_plan again.';
    if (!removingHost && !await freshHostConsumer({ ...context, environment: current }, sharedDatabaseTarget(context, params.project, token).cloud)) {
      return 'The consumer now owns a database or its native scope could not be verified. Run hv_plan again.';
    }
  };
  const matchesDedicatedDatabase = (meta: { databaseName: string; instanceName: string; region?: string; labels?: Record<string, string> }): boolean => {
    const binding = ctx.repos.environments.findById(context.environment.id)?.platformBindings.engine as EngineBinding | undefined;
    const source = binding && gcpDatabaseRecoverySource({ projectId: params.project.id, cloudProject: context.gcpProjectId,
      region: context.region, environmentId: context.environment.id }, binding);
    return !reviewed.sharedDatabase && !reviewed.teardown && source?.owner.tag === 'hv-environment'
      && source.instanceName === meta.instanceName && source.databaseName === meta.databaseName && meta.region === context.region
      && meta.labels?.['managed-by'] === 'hypervibe' && meta.labels['hv-environment'] === labelValue(context.environment.id);
  };
  const result = await executor.execute({
    planRunId: params.planId,
    currentSpecRevision: params.specRevision,
    confirmActions: params.confirmActions,
    handler: async (action) => {
      const operation = action.metadata?.operation;
      const metadata = action.metadata as { gcpProjectId?: string } | undefined;
      if (metadata?.gcpProjectId !== context.gcpProjectId) return { success: false, status: 'blocked', message: 'Secret target changed; re-run hv_plan.' };
      if (host && (stageAction || sharedDatabase.handles(action))) {
        const changed = await recheckHost();
        if (changed) return { success: false, status: 'blocked', message: changed };
      }
      if (stageAction) {
        if (!host || stageAction !== action && stageAction.id !== action.id || document.actions.length !== 1) return { success: false, status: 'blocked', message: 'Review the database host operation separately.' };
        return applyToTarget(async () => {
          const current = ctx.repos.environments.findById(context.environment.id)!;
          const binding = current.platformBindings.engine as EngineBinding | undefined;
          if (removingHost && binding?.database) return { success: false, status: 'blocked', message: 'Release the hosted database before removing its setup or access.' };
          if (operation === 'gcpDatabaseHostForget') {
            if (action.id !== 'database-host:forget' || !removingHost || !binding?.databaseHost || await hostPrerequisite(host, token, true, false) !== undefined) {
              return { success: false, status: 'blocked', message: "The host still has the consumer's logins or permissions, or their removal could not be verified." };
            }
            const { databaseHost: _host, ...rest } = binding;
            ctx.repos.environments.updatePlatformBindings(current.id, { engine: rest });
            return { success: true, message: 'The database host is detached.' };
          }
          const prerequisite = await hostPrerequisite(host, token, removingHost, Boolean(binding?.database?.hostEnvironment));
          // A fresh IAM preview has a new plan id. Compare the operation and observed scope;
          // the controller applies only the originally approved, fingerprinted saved plan below.
          if (!prerequisite || 'blocked' in prerequisite || prerequisite.metadata?.operation !== operation
            || prerequisite.type !== action.type || !isDeepStrictEqual(prerequisite.resource, action.resource)
            || prerequisite.metadata?.fingerprint !== action.metadata?.fingerprint) {
            return { success: false, status: 'blocked', message: 'The next database host operation changed since review. Run hv_plan again.' };
          }
          if (!binding?.databaseHost && !await claimDatabaseHostReceipt(ctx, current.id, host.receipt, hostTokens)) {
            return { success: false, status: 'blocked', message: 'A Google project removal or changed binding prevents this database attachment. Review both projects before continuing.' };
          }
          if (operation === 'gcpDatabaseHostAccess') return applyDatabaseHostAccess(host.accessTarget, hostTokens, action, params.confirmActions, removingHost);
          if (action.id === hostLoginActionId) return applyHostLogins(host.loginTarget, host.ownerToken, host.engine, action, params.confirmActions, removingHost);
          return { success: false, status: 'blocked', message: 'The database host action changed. Run hv_plan again.' };
        });
      }
      if (operation === 'gcpRuntimeObserverSetup') return applyToTarget(() => applyGcpRuntimeObserver(ctx,
        { project: params.project, spec: params.spec, environmentName }, action, params.confirmActions));
      if (operation === 'gcpRetainDatabaseAliasImports') return applyToTarget(() =>
        applyDatabaseAliasImports(ctx, context.environment.id, params.spec.environments[environmentName]!, action.metadata?.keys));
      if (operation === 'gcpHttpsForget') {
        const current = ctx.repos.environments.findById(context.environment.id);
        const saved = current?.platformBindings.engine as EngineBinding | undefined;
        if (!current || !saved?.httpsFrontend || params.spec.environments[environmentName]?.googleHttpsLoadBalancer
          || action.id !== 'google-https-forget:' + saved.httpsFrontend.hostname || action.resource.name !== saved.httpsFrontend.hostname
          || !await googleHttpsAbsent({ ...context, environment: current }, saved.httpsFrontend, engine)) {
          return { success: false, status: 'blocked', message: 'The original DNS, Google resources and private engine state must confirm complete retirement.' };
        }
        await verifyFrontendRelease(ctx, { ...params, environmentName }, { ...context, environment: current }, saved.httpsFrontend, false);
        const { httpsFrontend: _removed, ...rest } = saved;
        if (!ctx.repos.environments.replacePlatformBindingsIfUnchanged(current, { ...current.platformBindings, engine: rest })) return { success: false, status: 'blocked', message: 'The retained Google frontend changed during verification.' };
        return { success: true, message: 'Google confirmed the HTTPS frontend has been removed.' };
      }
      if (operation === 'gcpDomainForget') {
        const domain = typeof action.metadata?.domain === 'string' ? action.metadata.domain : '';
        const selected = reviewed.domainClaims?.[domain];
        const expected = reviewed.cancelledDomainProofs?.[domain];
        const current = ctx.repos.environments.findById(context.environment.id) ?? context.environment;
        const owner = selected?.owner ?? 'gcp-domain';
        const proofName = dnsZoneScopeForDomain(domain);
        const retainedProof = environmentDomains(params.spec.environments[environmentName]!).some(item => dnsZoneScopeForDomain(item.domain) === proofName)
          && onlyGoogleProofRemains(ctx, current, owner, proofName);
        if (!selected || !expected || hasOwnedDnsRecords(current, owner) && !retainedProof) return { success: false, status: 'blocked', message: 'The cancelled domain still needs exact DNS cleanup evidence.' };
        const observed = await observeDomainMapping({ adapter: context.adapter, gcpProjectId: context.gcpProjectId, region: context.region }, domain);
        if (observed.state !== 'absent') return { success: false, status: 'blocked', message: 'The cancelled mapping is present or unknown. Its ownership is retained.' };
        const absence = await verifyDnsTrafficAbsent({ ctx, project: params.project, domain, ...selected, expected });
        if (!absence.ready) return { success: false, status: 'blocked', message: absence.reason };
        const saved = (current.platformBindings as { engine?: EngineBinding }).engine ?? {};
        const claims = { ...saved.domainClaims }; delete claims[domain];
        return applyToTarget(() => {
          ctx.repos.environments.updatePlatformBindings(current.id, { engine: { ...saved, domains: (saved.domains ?? []).filter(value => value !== domain), domainClaims: claims } });
          return { success: true, message: 'Verified the cancelled domain is absent and finished its cleanup.' };
        });
      }
      if (operation === GCP_STORAGE_EMPTY_OPERATION) {
        // Files go first, so everything that could stop the rest of the teardown is checked before any is deleted.
        if ((action.metadata as { environmentLabel?: string }).environmentLabel !== labelValue(context.environment.id)) {
          return { success: false, status: 'blocked', message: 'The bucket belongs to a different environment than this plan; re-run hv_plan.' };
        }
        const current = await serviceGenerations(token, context, environmentName);
        if ('blocked' in current) return { success: false, status: 'blocked', message: current.blocked };
        if (JSON.stringify(current.generations) !== JSON.stringify(reviewed.observedGenerations ?? {})) {
          return { success: false, status: 'blocked', message: 'A service changed since this plan (for example, a release). Nothing was deleted; re-run hv_plan.' };
        }
        return applyToTarget(() => emptyGcpBucket(token, action));
      }
      if (operation === GCP_TEARDOWN_CLEANUP_OPERATION) return finishGcpTeardown(ctx, token, context, params, environmentName, action, teardownIds);
      if (operation === ENGINE_SECRET_OPERATION) return applyToTarget(() => ensureSecret(token, action));
      if (operation === 'gcpSecretManagerDelete') return { success: false, status: 'blocked', message: 'Secret containers are managed by OpenTofu. Run hv_plan again.' };
      if (typeof operation === 'string' && DOMAIN_OPERATIONS.has(operation)) {
        const route = environmentDomains(params.spec.environments[environmentName]!).find(item => item.domain === action.metadata?.domain);
        if ((operation === DOMAIN_VERIFY_OPERATION || operation === DOMAIN_READY_OPERATION) && !route?.service) {
          return { success: false, status: 'blocked', message: 'The reviewed hostname or its public service changed. Run hv_plan again.' };
        }
        const execute = () => executeDomainAction({ adapter: context.adapter, gcpProjectId: context.gcpProjectId, region: context.region,
          ...(route?.service && { serviceName: serviceResourceName(context, environmentName, route.service) }) }, action);
        const result = await (operation === DOMAIN_VERIFY_OPERATION ? applyToTarget(execute) : execute());
        if (operation === DOMAIN_DNS_REMOVE_OPERATION && result.success) {
          const current = ctx.repos.environments.findById(context.environment.id) ?? context.environment;
          const binding = (current.platformBindings as { engine?: EngineBinding }).engine ?? {};
          const domain = (action.metadata as { domain: string }).domain;
          ctx.repos.environments.updatePlatformBindings(current.id, {
            engine: { ...binding, kind: 'opentofu', domains: (binding.domains ?? []).filter((entry) => entry !== domain) },
          });
        }
        return result;
      }
      if (operation === ENGINE_CACHE_CREDENTIAL_OPERATION) return applyToTarget(() => ensureCacheCredential(token, action));
      if (operation === ENGINE_STORAGE_S3_KEY_OPERATION) return applyToTarget(() => ensureStorageS3Key(token, action));
      if (operation === ENGINE_DATABASE_CREDENTIAL_OPERATION) {
        const meta = action.metadata as unknown as DatabaseCredentialMetadata;
        if (!reviewedDatabase || meta.instanceName !== reviewedDatabase.instanceName) {
          return { success: false, status: 'blocked', message: 'Database target changed; re-run hv_plan.' };
        }
        const env = params.spec.environments[environmentName]!;
        if (!reviewed.sharedDatabase && env.database?.appAccess && meta.appAccess !== env.database.appAccess) {
          // Upgrading permissions may first finish a rotation reviewed with the previous access policy.
          const observed = meta.mode === 'revoke' && meta.secretId === engineSecretId(environmentName, ENGINE_DATABASE_URL_KEY)
            ? await observeDatabaseCredential(token, context.gcpProjectId, meta.secretId, meta.instanceName, labelValue(context.environment.id)) : undefined;
          if (!observed || 'blocked' in observed || !observed.ready || !observed.retirePending || observed.retirePending !== meta.login || observed.appAccess) {
            return { success: false, status: 'blocked', message: 'The credential action does not match the requested database permissions. Run hv_plan again.' };
          }
        }
        if (meta.appAccess || meta.mode === 'restrict') {
          const worker = workerWakeNames(env).length ? iamDatabaseUser(context.runtimeServiceAccountEmail) : undefined;
          const restrictionApproved = meta.mode !== 'restrict' || (env.database?.appAccess === 'database-only'
            && action.requiresConfirm === true && params.confirmActions.includes('database-access:postgres'));
          if (!restrictionApproved || meta.appAccess !== 'database-only' || !matchesDedicatedDatabase(meta)
            || meta.databaseName !== reviewedDatabase.databaseName || meta.workerIamUser !== worker
            || meta.secretId !== engineSecretId(environmentName, ENGINE_DATABASE_URL_KEY)) {
            return { success: false, status: 'blocked', message: 'The database, environment, worker login or permission approval differs from the reviewed action. Run hv_plan again.' };
          }
          if (meta.mode === 'initialize') {
            if (!reviewed.setupLogin || !meta.setupLogin) return { success: false, status: 'blocked', message: 'The setup login was not reviewed for this database. Run hv_plan again.' };
            const owned = await engine.inspectState({ backend: gcpEngineBackend, state: context.state, auth: context.auth,
              configuration: gcpEngineBackend.buildAuthenticationProbe({ projectId: context.gcpProjectId }),
              project: state => databaseSetupLoginInState(state, { projectId: context.gcpProjectId, instanceName: meta.instanceName }) });
            if (!owned.ok || !owned.present || !owned.value) return { success: false, status: 'blocked', message: 'The engine state does not confirm this environment owns the database setup login. Run hv_plan again.' };
          }
        }
        const connection = context.adapter.engineConnection();
        return applyToTarget(() => executeDatabaseCredential(token, JSON.parse(connection.credentials) as Record<string, unknown>, action, connection.operatorToken));
      }
      if (operation === ENGINE_WORKER_WAKE_GRANT_OPERATION) {
        const meta = action.metadata as unknown as WorkerWakeGrantMetadata;
        const env = params.spec.environments[environmentName]!;
        if (!reviewedDatabase || meta.instanceName !== reviewedDatabase.instanceName || meta.databaseName !== reviewedDatabase.databaseName
          || meta.secretId !== engineSecretId(environmentName, ENGINE_DATABASE_URL_KEY) || !workerWakeNames(env).length
          || meta.iamUser !== iamDatabaseUser(context.runtimeServiceAccountEmail)) {
          return { success: false, status: 'blocked', message: 'Database target changed; re-run hv_plan.' };
        }
        if ((meta.appAccess || env.database?.appAccess) && (meta.appAccess !== 'database-only' || !matchesDedicatedDatabase(meta))) {
          return { success: false, status: 'blocked', message: 'The database access differs from the reviewed worker login grant. Run hv_plan again.' };
        }
        const connection = context.adapter.engineConnection();
        const granted = await applyToTarget(() => grantWorkerWakeRead(token, JSON.parse(connection.credentials) as Record<string, unknown>, action, connection.operatorToken));
        if (granted.success) {
          const current = ctx.repos.environments.findById(context.environment.id) ?? context.environment;
          const binding = (current.platformBindings as { engine?: EngineBinding }).engine ?? {};
          ctx.repos.environments.updatePlatformBindings(current.id, { engine: { ...binding, kind: 'opentofu', workerWakeGrant: (action.metadata as { iamUser: string }).iamUser, workerWakeGrantAt: new Date().toISOString() } });
        }
        return granted;
      }
      if (sharedDatabase.handles(action)) return applyToTarget(async () => {
        // Read each time: the step records secret details on the same binding as it goes.
        const bindingNow = () => (ctx.repos.environments.findById(context.environment.id) ?? context.environment).platformBindings as { engine?: EngineBinding };
        const target = sharedDatabaseTarget(context, params.project, token);
        if (host && action.type !== 'destroy' && !bindingNow().engine?.databaseHost && !await claimDatabaseHostReceipt(ctx, context.environment.id, host.receipt, hostTokens)) {
          return { success: false, status: 'blocked', message: 'A Google project removal or changed binding prevents this database attachment. Review both projects before continuing.' };
        }
        return await sharedDatabase.apply({
          ...target, ...(host && { host: host.attachment, cloud: host.cloud(target.cloud) }), binding: bindingNow().engine, action, reviewed: reviewed.sharedDatabase,
          others: ctx.repos.environments.findByProjectId(params.project.id).filter((other) => other.id !== context.environment.id)
            .map((other) => ({ environment: other.name, binding: (other.platformBindings as { engine?: EngineBinding }).engine })),
          record: (database) => ctx.repos.environments.updatePlatformBindings(context.environment.id, { engine: { ...bindingNow().engine, kind: 'opentofu', database: database ?? undefined } }) });
      });
      return { success: false, status: 'blocked', message: `No engine-stage authority exists for ${action.id}.` };
    },
    segmentHandler: async (segment, members) => {
      const addresses = [...new Set(members.flatMap((member) => engineSegmentOf(member)?.addresses ?? []))];
      const stop = (reason: string) => ({ outcomes: Object.fromEntries(addresses.map(address => [address, 'not_started' as const])), diagnostics: [reason] });
      if (reviewed.imageRepository && segment.id === `opentofu:${reviewed.imageRepository.planId}`) {
        if (JSON.stringify(reviewed.imageRepository.state) !== JSON.stringify(imageRepositoryState(params.project.id, context.region, context.preparationProjectId))) {
          return stop('The reviewed image repository targets a different Google Cloud project or region. Re-run hv_plan.');
        }
        const conflict = claimTarget();
        if (conflict) return stop(conflict);
        const outcome = await engine.apply({ backend: gcpEngineBackend, auth: context.auth, state: reviewed.imageRepository.state,
          planId: reviewed.imageRepository.planId, segment: { ...segment, addresses }, approvedAddresses: addresses });
        return { ...outcome, diagnostics: outcome.diagnostics.map((line) => redactEngineOutput(line, context.auth.redact)) };
      }
      const workerSettings = reviewed.workerSettingsFingerprint && members.some(member => member.id === 'database:postgres')
        ? await hostWorkerSettings(params.project, context, params.spec.environments[environmentName]!) : undefined;
      if (reviewed.workerSettingsFingerprint && (!workerSettings || workerSettings.fingerprint !== reviewed.workerSettingsFingerprint
        || !params.spec.environments[environmentName]?.database?.allowWorkerQueries || !params.confirmActions.includes('database:postgres'))) {
        return stop('The owner database or its flags changed after review. Review the owner plan again before enabling worker queries.');
      }
      if (members.some(member => member.id === 'database:postgres' && ['replace', 'destroy'].includes(member.type))) {
        const binding = ctx.repos.environments.findById(context.environment.id)?.platformBindings.engine as EngineBinding | undefined;
        const instance = reviewedDatabase?.instanceName ?? gcpDatabaseLocation(context.gcpProjectId, binding)?.instanceName;
        if (instance) {
          const hostBlocker = await hostDeletionBlocker(token, context.gcpProjectId, instance);
          if (hostBlocker) return stop(hostBlocker);
        }
      }
      if (host) {
        const changed = await recheckHost();
        if (changed) return stop(changed);
        if (!removingHost) {
          try { await verifyDatabaseHostAccess(host.accessTarget, hostTokens); }
          catch { return stop('The Cloud SQL permissions changed. Review the database host connection again.'); }
        }
      }
      const ownerBlocked = ownerThreat();
      if (ownerBlocked) return stop(ownerBlocked);
      const current = await serviceGenerations(token, context, environmentName);
      if ('blocked' in current || JSON.stringify(current.generations) !== JSON.stringify(reviewed.observedGenerations ?? {})) {
        return {
          outcomes: Object.fromEntries(addresses.map((address) => [address, 'not_started' as const])),
          diagnostics: ['blocked' in current ? current.blocked : 'A service changed since this plan (for example, a release). Nothing was applied; re-run hv_plan so the new state is kept.'],
        };
      }
      for (const member of members.filter(action => action.id.startsWith('domain:'))) {
        const domain = member.resource.name;
        const observed = await observeDomainMapping({ adapter: context.adapter, gcpProjectId: context.gcpProjectId, region: context.region }, domain);
        if (observed.state === 'unknown') return stop(observed.reason);
        if (member.type === 'create' && observed.state !== 'absent') return stop('A domain mapping appeared after review. No creation or adoption is authorized.');
        if (observed.state === 'present') {
          const ownership = await verifyGcpDomainEngineOwnership(context, domain, observed,
            (reviewed.domainClaims?.[domain]?.owner ?? 'gcp-domain') !== 'gcp-domain');
          if (!ownership.ready) return stop(ownership.reason ?? 'The exact mapping is not owned by this engine state.');
        }
        if (member.type === 'destroy') {
          const selected = reviewed.domainClaims?.[domain] ?? getDnsBindingSelection(context.environment, gcpDomainDnsOwner(context.environment, domain, params.spec.environments[environmentName]?.domain));
          const expected = reviewed.cancelledDomainProofs?.[domain];
          if (!selected || !expected) return stop('Domain removal needs reviewed native and public DNS absence. Run hv_plan again.');
          const absence = await verifyDnsTrafficAbsent({ ctx, project: params.project, domain, ...selected, expected });
          if (!absence.ready) return stop(absence.reason);
        }
      }
      const grantMembers = members.filter(entry => entry.id.startsWith('secret-runtime-access:'));
      const reviewGrant = runtimeSecretGrantReviewer(token, context.gcpProjectId, context.environment.id);
      const binding = (ctx.repos.environments.findById(context.environment.id)?.platformBindings.engine as EngineBinding | undefined) ?? {};
      for (const member of grantMembers) {
        const grant = reviewed.runtimeGrants?.[member.id];
        const email = grant?.accountId ? `${grant.accountId}@${context.gcpProjectId}.iam.gserviceaccount.com` : context.runtimeServiceAccountEmail;
        if (!grant || grant.secretId !== member.resource.name || member.id !== 'secret-runtime-access:' + runtimeGrantKey(grant.secretId, grant.accountId)
          || (grant.accountId && (!reviewed.dedicatedRuntimeAccounts?.[email] || (grant.before && grant.before !== 'serviceAccount:' + email)))
          || (grant.after && grant.after !== 'serviceAccount:' + email)) {
          return stop('The runtime identity differs from the reviewed secret access plan. Run hv_plan again.');
        }
        if (grant.before && !sameGrantOrigin(binding, grant)) return stop(originalSecretRequired(grant.secretId));
        const checked = await reviewGrant(grant);
        if ('blocked' in checked) return stop(checked.blocked);
        if (checked.name !== grant.name || checked.createTime !== grant.createTime) return stop('The secret was replaced after access was reviewed. Run hv_plan again.');
      }
      for (const member of members.filter((entry) => entry.id.startsWith('secret-container:'))) {
        const observed = await observeSecret(token, context.gcpProjectId, member.resource.name);
        const key = member.metadata?.replacedKey;
        if (typeof key === 'string') {
          const original = await reviewGrant({ secretId: member.resource.name });
          if ('blocked' in original) return stop(original.blocked);
          if (member.type !== 'destroy' || !member.requiresConfirm || !binding.secrets?.includes(member.resource.name)
            || !federatedReplacement(params.spec, environmentName, key) || member.resource.name !== engineSecretId(environmentName, key)
            || original.name !== member.metadata?.replacedName || original.createTime !== member.metadata?.replacedCreateTime
            || observed.state !== 'present' || observed.value.latestVersion !== member.metadata?.replacedVersion) {
            return stop('The Google key changed after review. Run hv_plan again before switching to workload identity.');
          }
        }
        const changed = observed.state === 'unknown'
          || (observed.state === 'present' && (member.type === 'create' || observed.value.labels['managed-by'] !== 'hypervibe' || observed.value.labels['hv-environment'] !== labelValue(context.environment.id)))
          || (observed.state === 'absent' && member.type !== 'create' && member.type !== 'destroy');
        if (changed) return stop(`Secret container ${member.resource.name} changed identity or ownership after planning. Run hv_plan again.`);
      }
      const conflict = claimTarget();
      if (conflict) return stop(conflict);
      const envSpec = params.spec.environments[environmentName]!;
      const desired = envSpec.googleHttpsLoadBalancer;
      const frontendMembers = members.filter(member => ['google-https:', 'google-http-redirect:', 'google-armor-preview:']
        .some(prefix => member.id.startsWith(prefix)));
      const restrict = desired?.loadBalancerOnly && members.some(member => member.id === 'service:' + desired.service);
      if (frontendMembers.length || restrict) {
        const current = ctx.repos.environments.findById(context.environment.id) ?? context.environment;
        const saved = (current.platformBindings.engine as EngineBinding | undefined) ?? {};
        const hostname = desired?.hostname ?? saved.httpsFrontend?.hostname;
        if (!hostname || frontendMembers.some(member => {
          const redirect = member.id.startsWith('google-http-redirect:');
          const armor = member.id.startsWith('google-armor-preview:');
          const expected = (armor ? 'google-armor-preview:' : redirect ? 'google-http-redirect:' : 'google-https:') + hostname;
          const selected = armor ? desired?.cloudArmorPreview === true : redirect ? desired?.redirectHttp === true : Boolean(desired);
          return member.id !== expected || member.requiresConfirm !== true || (member.type === 'destroy') === selected;
        })) return stop('The saved Google HTTPS frontend and current intent differ.');
        const preparation = ctx.repos.projects.findById(params.project.id) ?? params.project;
        if (!isCloudPreparedForHttps(preparation, envSpec.hosting.gcpProjectId)) return stop('The Google frontend permissions changed. Review its project access again.');
        const currentContext = { ...context, environment: current };
        if (desired) {
          const budget = frontendBudgetProblem(ctx, params.project, params.spec);
          if (budget) return stop(budget);
          const staged = loadBalancerOrigin(envSpec, current);
          const web = envSpec.services[desired.service];
          const prepareOnly = web?.public === false;
          const hosts = frontendHosts(current.id, hostname, desired.externalHostnames);
          if (hosts.some((h, i) => (prepareOnly || i > 0) && retainsNativeDomain(current, saved, h.domain))) {
            return stop('An existing Cloud Run hostname conflicts with the reviewed Google route.');
          }
          if (prepareOnly && (reviewed.frontend?.phase !== 'authorize' || frontendMembers.some(member => {
            const addresses = engineSegmentOf(member)?.addresses;
            return !addresses?.length || !addresses.every(a => hosts.some(h => h.address === a));
          }))) return stop('Only certificate verification can be prepared for a private service.');
          const observation = await observeGoogleHttps(currentContext, desired, web?.healthCheckPath ?? '/', engine, undefined, staged, prepareOnly);
          if (reviewed.frontend?.phase !== observation.phase || reviewed.frontend.fingerprint !== observation.fingerprint) return stop('The Google certificate or listener changed after review. Prepare a fresh plan.');
          if (!prepareOnly) await verifyFrontendPrerequisites(desired, observation, staged);
          const proofName = observation.records.find(r => r.purpose === 'verification')?.name ?? saved.httpsFrontend?.proofName;
          ctx.repos.environments.updatePlatformBindings(current.id, { engine: { ...saved, httpsFrontend: {
            hostname, service: desired.service, ...(desired.externalHostnames && { externalHostnames: desired.externalHostnames }),
            zone: dnsZoneIdentity(desired.dns), connectionScope: desired.dns.connectionScope, proofName,
            dnsPublication: saved.httpsFrontend?.dnsPublication ?? (prepareOnly || (observation.phase === 'authorize' && !proofName) ? 'unstarted' : 'attempted'),
            redirectHttpAttempted: saved.httpsFrontend?.redirectHttpAttempted || frontendMembers.some(member => member.id.startsWith('google-http-redirect:') && member.type !== 'destroy'),
          } } });
        } else if (saved.httpsFrontend) {
          await verifyFrontendRelease(ctx, { ...params, environmentName }, currentContext, saved.httpsFrontend, false);
        }
      }
      const attemptingDomains = members.filter(member => member.id.startsWith('domain:') && member.type !== 'destroy').map(member => member.resource.name);
      if (attemptingDomains.length) {
        const environment = ctx.repos.environments.findById(context.environment.id) ?? context.environment;
        const saved = (environment.platformBindings as { engine?: EngineBinding }).engine ?? {};
        ctx.repos.environments.updatePlatformBindings(environment.id, { engine: { ...saved, kind: 'opentofu',
          domains: [...new Set([...(saved.domains ?? []), ...attemptingDomains])],
          domainClaims: { ...saved.domainClaims, ...reviewed.domainClaims } } });
      }
      // Record the attempted database identity first, so an interrupted create is found, not duplicated.
      if (reviewed.cache?.instanceName && members.some((member) => member.id === 'cache:redis' && member.type !== 'destroy')) {
        const current = ctx.repos.environments.findById(context.environment.id) ?? context.environment;
        const engineBinding = (current.platformBindings as { engine?: EngineBinding }).engine ?? {};
        ctx.repos.environments.updatePlatformBindings(current.id, { engine: { ...engineBinding, kind: 'opentofu', cache: { instanceName: reviewed.cache.instanceName } } });
      }
      if (reviewedDatabase && members.some((member) => member.id === 'database:postgres' && member.type !== 'destroy')) {
        const current = ctx.repos.environments.findById(context.environment.id) ?? context.environment;
        const engineBinding = (current.platformBindings as { engine?: EngineBinding }).engine ?? {};
        ctx.repos.environments.updatePlatformBindings(current.id, {
          engine: { ...engineBinding, kind: 'opentofu', database: gcpOwnInstanceRecord(engineBinding, reviewedDatabase.instanceName) },
        });
      }
      const secretMembers = members.filter((member) => member.id.startsWith('secret-container:') && member.type !== 'destroy');
      if (secretMembers.length) {
        const current = ctx.repos.environments.findById(context.environment.id) ?? context.environment;
        const binding = (current.platformBindings as { engine?: EngineBinding }).engine ?? {};
        const secretMetadata = { ...binding.secretMetadata };
        // A provider-confirmed absent container has no surviving versions to describe.
        for (const member of secretMembers) if (member.type === 'create') delete secretMetadata[member.resource.name];
        ctx.repos.environments.updatePlatformBindings(current.id, { engine: { ...binding, secretMetadata,
          secrets: [...new Set([...(binding.secrets ?? []), ...secretMembers.map((member) => member.resource.name)])].sort() } });
      }
      if (reviewed.teardown && teardownIds.size) {
        const current = ctx.repos.environments.findById(context.environment.id)!;
        const binding = current.platformBindings.engine as EngineBinding | undefined;
        ctx.repos.environments.updatePlatformBindings(current.id, { engine: { ...binding,
          teardownResourceIds: [...new Set([...(binding?.teardownResourceIds ?? []), ...teardownIds])] } });
      }
      // Applying a saved plan can refresh retained state for unchanged resources too.
      await preserveLegacyReleaseIdentities(ctx, context, params.spec.environments[environmentName]!.services, engine);
      let changes: ReturnType<typeof releaseWorkloadChanges> = new Map();
      const recordWorkloads = members.some(member => member.id.startsWith('service:') || member.id === 'release-job:migrations');
      const initializesLogin = document.actions.some(entry => entry.metadata?.operation === ENGINE_DATABASE_CREDENTIAL_OPERATION
        && entry.metadata.mode === 'initialize' && entry.metadata.setupLogin === true);
      const reviewSetup = reviewed.setupLogin && (addresses.includes(GCP_DATABASE_SETUP_ADDRESS) || initializesLogin);
      const retireSetup = addresses.includes(GCP_DATABASE_SETUP_ADDRESS) && !reviewSetup;
      const outcome = await engine.apply({
        backend: gcpEngineBackend, auth: context.auth, state: context.state, planId: reviewed.planId,
        segment: { ...segment, addresses }, approvedAddresses: addresses,
        ...(reviewSetup || retireSetup || recordWorkloads || workerSettings ? {
          verifySavedPlan: (shown: unknown) => {
            if (workerSettings && (!reviewedDatabase || !reviewHostWorkerSettings(shown, {
              projectId: context.gcpProjectId, region: context.region,
              instanceName: reviewedDatabase.instanceName, environmentId: context.environment.id
            }, workerSettings.desired))) return false;
            if (recordWorkloads) changes = releaseWorkloadChanges(shown);
            if (retireSetup) return Boolean(reviewed.retiredSetupLoginInstance && members.some(member => member.id === 'database:postgres' && member.type === 'destroy')
              && retainedDatabaseSetupLogin(shown, { projectId: context.gcpProjectId, instanceName: reviewed.retiredSetupLoginInstance }));
            if (!reviewSetup) return true;
            if (!reviewedDatabase) return false;
            const scope = { projectId: context.gcpProjectId, instanceName: reviewedDatabase.instanceName, region: context.region, environmentId: context.environment.id };
            return reviewDedicatedSetupLogin(shown, scope) === reviewed.setupLogin
              && (!initializesLogin || Boolean(reviewDedicatedSetupInstance(shown, scope)));
          },
        } : {}),
      });
      await recordServiceBindings(ctx, context, environmentName, members, outcome.outcomes, token, engine, changes, reviewedDatabase?.instanceName, reviewed.runtimeGrants);
      if (reviewed.scopeWorkloads) recordAppliedWorkloads(params.project.id, context.environment.id, scopeRecordsAfterApply(reviewed.scopeWorkloads, members, outcome.outcomes));
      return { ...outcome, diagnostics: outcome.diagnostics.map((line) => redactEngineOutput(line, context.auth.redact)) };
    },
  });
  // Say plainly, in the apply result itself, when a limited secret is still readable by other services.
  const current = ctx.repos.environments.findById(context.environment.id) ?? context.environment;
  const warnings = await gcpSecretScopeNotes(ctx, params.project, params.spec, environmentName, { gcpProjectId: context.gcpProjectId,
    runtimeServiceAccountEmail: context.runtimeServiceAccountEmail,
    accessToken: async () => token,
    runtimeSecretGrantOrigins: (current.platformBindings as { engine?: EngineBinding }).engine?.runtimeSecretGrantOrigins });
  const env = params.spec.environments[environmentName];
  const selected = env?.googleHttpsLoadBalancer;
  const web = selected && env.services[selected.service];
  let readback: DomainReadiness[] | undefined;
  // Publishing the new ownership receipt can take a full review cycle. Read back the proof now.
  if (result.success && selected && web?.public === false && reviewed.frontend?.phase === 'authorize'
    && result.receipts.some(r => r.actionId === 'google-https:' + selected.hostname && r.status === 'succeeded')) {
    try {
      const observed = await observeGoogleHttps({ ...context, environment: current }, selected, web.healthCheckPath ?? '/', engine,
        undefined, loadBalancerOrigin(env, current), true);
      readback = frontendReadiness(selected, true, observed);
      if (readback.some(r => !r.verificationRecord)) warnings.push('Google has not returned a verification record yet.');
    } catch {
      // The mutation succeeded. Do not invite a second apply or disclose an unverified provider response.
      readback = frontendReadiness(selected, true);
      warnings.push('Google authorization was created but its DNS record could not be verified.');
    }
  }
  if (document.warnings?.includes(gcpInfrastructureNotes.monitoring)) warnings.push(gcpInfrastructureNotes.monitoring);
  return { kind: 'executed', envName: environmentName, result, ...(warnings.length ? { warnings } : {}),
    ...(readback && { customDomains: readback }) };
}

function sameGrantOrigin(binding: EngineBinding, grant: ReviewedRuntimeSecretGrant): boolean {
  const saved = binding.runtimeSecretGrantOrigins?.[runtimeGrantKey(grant.secretId, grant.accountId)];
  return saved?.name === grant.name && saved?.createTime === grant.createTime;
}
function originalSecretRequired(id: string): string {
  return `The local record does not identify the original secret for the existing grant on ${id}. Its access must be preserved.`;
}

/** Preserve a legacy pin before a refresh can overwrite the only evidence of the original workload. */
async function preserveLegacyReleaseIdentities(ctx: CommandContext, context: EngineContext, specs: EnvironmentSpec['services'], tofu: Pick<OpenTofuEngine, 'inspectState'>) {
  const environment = ctx.repos.environments.findById(context.environment.id) ?? context.environment;
  const services = { ...(environment.platformBindings.services ?? {}) } as Record<string, Partial<GcpReleaseIdentity> & Record<string, unknown>>;
  const engine = environment.platformBindings.engine as EngineBinding | undefined;
  const legacy = boundWorkloads(environment).filter(w => specs[w.name] && services[w.name]?.resourceUid === undefined && !services[w.name]?.releaseIdentityUnknown);
  const job = engine?.releaseJobIdentity?.resourceUid === undefined && !engine?.releaseJobIdentity?.releaseIdentityUnknown ? engine?.releaseJob : undefined;
  if (!legacy.length && !job) return;
  const before = await retainedReleaseIdentities(tofu, context).catch(() => undefined);
  const original = (kind: WorkloadKind, name: string, resource: string, releaseJob = false) => {
    const row = before?.get(releaseAddress(kind, name, releaseJob));
    return row?.id === `projects/${context.gcpProjectId}/locations/${context.region}/${kind}/${resource}` ? row.identity : undefined;
  };
  for (const w of legacy) {
    const prior = original(w.kind, w.name, w.resource);
    const worker = !prior && w.kind === 'services' && specs[w.name]?.workloadKind === 'worker' && !isQueueOnDemandWorker(specs[w.name]) ? original('workerPools', w.name, w.resource) : undefined;
    const label = services[w.name]?.environmentLabel;
    const candidate = prior ?? worker;
    const identity = candidate && (label === undefined || candidate.environmentLabel === label) ? candidate : unknownReleaseIdentity;
    services[w.name] = worker && identity === worker ? { workerPoolName: w.resource, ...worker } : { ...services[w.name], ...identity };
  }
  const jobIdentity = job ? original('jobs', 'release', job, true) : undefined;
  const previousJobLabel = engine?.releaseJobIdentity?.environmentLabel;
  ctx.repos.environments.updatePlatformBindings(environment.id, {
    ...(legacy.length ? { services } : {}),
    ...(job ? { engine: { ...engine, releaseJobIdentity: jobIdentity && (previousJobLabel === undefined || previousJobLabel === jobIdentity.environmentLabel) ? jobIdentity : unknownReleaseIdentity } } : {}),
  });
}

async function recordServiceBindings(
  ctx: CommandContext,
  context: EngineContext,
  environmentName: string,
  members: PlanAction[],
  outcomes: Record<string, string>,
  token: string,
  tofu: Pick<OpenTofuEngine, 'inspectState'>,
  changes: ReturnType<typeof releaseWorkloadChanges>,
  databaseInstanceName?: string,
  runtimeGrants?: Record<string, ReviewedRuntimeSecretGrant>
): Promise<void> {
  const current = ctx.repos.environments.findById(context.environment.id) ?? context.environment;
  const services = { ...((current.platformBindings as { services?: Record<string, Record<string, unknown>> }).services ?? {}) };
  let engine: EngineBinding = { ...((current.platformBindings as { engine?: EngineBinding }).engine ?? {}), kind: 'opentofu' };
  const retained = [...changes.values()].includes('created') ? await retainedReleaseIdentities(tofu, context).catch(() => undefined) : undefined;
  const identityFor = (member: PlanAction, address: string, kind: WorkloadKind, resource: string, previous?: Partial<GcpReleaseIdentity>) => {
    const saved = (member.type === 'create' || member.type === 'replace') && changes.get(address) === 'created' && outcomes[address] === 'succeeded' ? retained?.get(address) : undefined;
    const identity = saved?.id === `projects/${context.gcpProjectId}/locations/${context.region}/${kind}/${resource}` ? saved.identity : previous;
    // Retain the environment that owns this UID even while its optional billing label is absent.
    return identity?.resourceUid ? { resourceUid: identity.resourceUid, environmentLabel: identity.environmentLabel ?? context.environment.id.toLowerCase() } : unknownReleaseIdentity;
  };
  for (const member of members) {
    const addresses = engineSegmentOf(member)?.addresses ?? [];
    const allSucceeded = addresses.every((address) => outcomes[address] === 'succeeded');
    if (member.id === 'release-job:migrations') {
      const resource = serviceResourceName(context, environmentName, 'release-command');
      const address = releaseAddress('jobs', 'release', true);
      if (!addresses.includes(address)) continue;
      if (member.type === 'destroy') {
        if (allSucceeded && changes.get(address) === 'deleted') engine = { ...engine, releaseJob: undefined, releaseJobIdentity: undefined };
      } else if (outcomes[address] === 'succeeded') {
        engine = { ...engine, releaseJob: resource, releaseJobIdentity: identityFor(member, address, 'jobs', resource, engine.releaseJob === resource ? engine.releaseJobIdentity : undefined) };
      }
      continue;
    }
    if (member.id.startsWith('service:')) {
      const name = member.resource.name;
      if (member.type === 'destroy') {
        const existing = services[name];
        const kind = existing?.jobName ? 'jobs' : existing?.workerPoolName ? 'workerPools' : 'services';
        const address = releaseAddress(kind, name);
        if (allSucceeded && addresses.includes(address) && changes.get(address) === 'deleted') delete services[name];
        continue;
      }
      const resource = serviceResourceName(context, environmentName, name);
      const previous = services[name] as (Partial<GcpReleaseIdentity> & Record<string, unknown>) | undefined;
      const jobAddress = releaseAddress('jobs', name);
      if (addresses.includes(jobAddress) && changes.get(jobAddress) !== 'deleted') {
        if (outcomes[jobAddress] === 'succeeded') {
          services[name] = { jobName: resource, ...identityFor(member, jobAddress, 'jobs', resource, previous?.jobName === resource ? previous : undefined) };
        }
        continue;
      }
      const workerAddress = releaseAddress('workerPools', name);
      if (addresses.includes(workerAddress) && changes.get(workerAddress) !== 'deleted') {
        if (outcomes[workerAddress] === 'succeeded') {
          services[name] = {
            workerPoolName: resource,
            // Preserve a prior queue-worker serviceId while companion cleanup is still incomplete so retry planning owns it.
            ...(previous?.serviceId && !allSucceeded ? { serviceId: previous.serviceId } : {}),
            ...identityFor(member, workerAddress, 'workerPools', resource, previous?.workerPoolName === resource ? previous : undefined),
          };
        }
        continue;
      }
      // A change to only a workload's companions (for example a worker's waker) keeps its binding.
      const serviceAddress = releaseAddress('services', name);
      if (!addresses.includes(serviceAddress) || outcomes[serviceAddress] !== 'succeeded') continue;
      // A failed read of the address must not stop the record of what the engine created (live 2026-11-20: the network
      // dropped here, nothing was recorded, and later plans refused to remove what the apply had created).
      const identity = identityFor(member, serviceAddress, 'services', resource, previous?.serviceId === resource ? previous : undefined);
      const observed = await cloudRunGet(token, context.gcpProjectId, context.region, resource).catch(() => undefined);
      const url = observed?.state === 'present' && observed.value.uid === identity.resourceUid && typeof observed.value.uri === 'string' ? observed.value.uri
        : previous?.serviceId === resource && typeof previous.url === 'string' ? previous.url : undefined;
      services[name] = { serviceId: resource, ...(url ? { url } : {}), ...identity };
      continue;
    }
    if (!allSucceeded) continue;
    if (member.id.startsWith('secret-runtime-access:')) {
      const grant = runtimeGrants![member.id]!;
      // The container owns this identity until deletion succeeds, even if access was already removed.
      if (member.type === 'destroy' && members.some(entry =>
        entry.id === 'secret-container:' + grant.secretId && entry.type === 'destroy' && entry.metadata?.replacedKey)) continue;
      const origins = { ...engine.runtimeSecretGrantOrigins };
      const key = runtimeGrantKey(grant.secretId, grant.accountId);
      if (member.type === 'destroy') delete origins[key];
      else origins[key] = { name: grant.name, createTime: grant.createTime };
      engine.runtimeSecretGrantOrigins = origins;
      continue;
    }
    if (member.id.startsWith('secret-container:')) {
      const remaining = (engine.secrets ?? []).filter((id) => id !== member.resource.name);
      const secretMetadata = { ...engine.secretMetadata };
      if (member.type === 'destroy') delete secretMetadata[member.resource.name];
      if (member.type === 'destroy' && typeof member.metadata?.replacedKey === 'string') {
        if (engine.importedSecrets) engine.importedSecrets = engine.importedSecrets.filter(key => key !== member.metadata?.replacedKey);
        engine.runtimeSecretGrantOrigins = Object.fromEntries(Object.entries(engine.runtimeSecretGrantOrigins ?? {})
          .filter(([key]) => key.split(':')[0] !== member.resource.name));
      }
      engine = { ...engine, secretMetadata, secrets: member.type === 'destroy' ? remaining : [...remaining, member.resource.name].sort() };
      continue;
    }
    if (member.id.startsWith('queue:')) {
      const remaining = (engine.queues ?? []).filter((entry) => entry !== member.resource.name);
      engine = { ...engine, queues: member.type === 'destroy' ? remaining : [...remaining, member.resource.name].sort() };
      continue;
    }
    if (member.id.startsWith('storage:')) {
      const remaining = (engine.storage ?? []).filter((entry) => entry !== member.resource.name);
      engine = { ...engine, storage: member.type === 'destroy' ? remaining : [...remaining, member.resource.name].sort() };
      continue;
    }
    if (member.id.startsWith('domain:')) {
      const domain = member.resource.name;
      const remaining = (engine.domains ?? []).filter((entry) => entry !== domain);
      // Planning removes and verifies owned DNS before releasing a hosting claim.
      engine = { ...engine, domains: member.type === 'destroy' ? remaining : [...remaining, domain].sort() };
      if (member.type === 'destroy') {
        const claims = { ...engine.domainClaims }; delete claims[domain];
        engine.domainClaims = claims;
      }
      continue;
    }
    if (member.id === 'cache:redis') {
      if (member.type === 'destroy') engine = { ...engine, cache: undefined };
      continue;
    }
    if (member.id === 'database:postgres') {
      engine = member.type === 'destroy' ? { ...engine, database: gcpRecordWithoutOwnInstance(engine) } : { ...engine, database: gcpOwnInstanceRecord(engine, databaseInstanceName!) };
      continue;
    }
  }
  ctx.repos.environments.updatePlatformBindings(current.id, {
    engine: JSON.parse(JSON.stringify(engine)) as EngineBinding,
    services,
  });
}

// ---------------------------------------------------------------- Release (image only)

/**
 * Releases application code to engine-managed services. Builds an immutable
 * image and changes only the running image, guarded by the service etag so a
 * concurrent infrastructure apply cannot be overwritten. Never creates
 * infrastructure: a missing service stops the release.
 */
export async function releaseEngineServices(ctx: CommandContext, input: Omit<EngineReleaseParams, 'reviewedCommit'>, migrationCommit?: string): Promise<{ results: EngineReleaseResult[]; applyRunId: string; source?: ReleaseSource['summary'] } | { blocked: string }> {
  const reviewed = productionSource.getStore();
  const protectedTarget = requiresPublishedSource(input.spec.environments[input.environmentName]?.production);
  const admittedCommit = reviewed && (reviewed.environment === input.environmentName || protectedTarget) ? reviewed.commit : undefined;
  if (admittedCommit && migrationCommit && admittedCommit !== migrationCommit) {
    return { blocked: 'The published source changed after the migration release was reviewed. Preview the migration again.' };
  }
  const reviewedCommit = admittedCommit ?? migrationCommit;
  const params = reviewedCommit ? { ...input, reviewedCommit } : input;
  const engine = cloudEngineFor(params.spec, params.environmentName);
  if (!engine) return { blocked: 'Environment is not managed by the OpenTofu engine.' };
  const source = releaseRepository({ projectRemote: params.project.gitRemoteUrl, specRemote: params.spec.gitRemoteUrl });
  if (source.blocked) return { blocked: source.blocked };
  return engine.release(ctx, params) as Promise<{ results: EngineReleaseResult[]; applyRunId: string; source?: ReleaseSource['summary'] } | { blocked: string }>;
}

/** Releases code to Cloud Run services, worker pools and jobs. */
export async function releaseGcpEngineServices(ctx: CommandContext, params: EngineReleaseParams): Promise<{ results: EngineReleaseResult[]; applyRunId: string; source?: ReleaseSource['summary'] } | { blocked: string }> {
  const { spec, environmentName } = params;
  const environmentSpec = spec.environments[environmentName];
  const context = await resolveEngineContext(ctx, params.project, spec, environmentName);
  if ('blocked' in context) return { blocked: context.blocked };
  const engineBinding = () => (ctx.repos.environments.findById(context.environment.id)!.platformBindings.engine ?? {}) as EngineBinding;
  const route = environmentSpec?.googleHttpsLoadBalancer;
  if (route?.loadBalancerOnly && googleHealthOrigin(route, context.environment, route.service) === null) {
    return { blocked: 'Verify the Google HTTPS route before running the release command.' };
  }
  const previous = engineBinding().cutoverRelease;
  const saved = params.cutoverReleaseId && previous?.id === params.cutoverReleaseId ? previous : undefined;
  const serviceNames = params.services?.length ? params.services : Object.keys(environmentSpec!.services);
  const selected = params.cutoverReleaseId ? [...serviceNames].sort() : serviceNames;
  const source: ReleaseSource | { blocked: string } = saved && selected.every(name => /@sha256:[0-9a-f]{64}$/.test(saved.images[name] ?? ''))
    ? { summary: saved.source }
    : await resolveReleaseSource({ ...params, reviewedCommit: saved?.source.commitSha ?? params.reviewedCommit, revision: params.revision ?? environmentSpec?.deploy?.branch ?? 'main' });
  if ('blocked' in source) return source;
  const workloads = new Map(boundWorkloads(context.environment).map(workload => {
    // Historical worker bindings can name a service. Only private worker-pool state can repair one; queue-triggered on-demand workers intentionally run as Cloud Run services.
    const serviceSpec = environmentSpec!.services[workload.name];
    const repair = workload.kind === 'services' && serviceSpec?.workloadKind === 'worker' && !isQueueOnDemandWorker(serviceSpec);
    return [workload.name, { ...workload, kind: repair ? 'workerPools' as const : workload.kind, repair }];
  }));
  const missing = selected.filter((name) => !environmentSpec!.services[name] || !workloads.get(name));
  if (missing.length) return { blocked: `Create the infrastructure first: ${missing.join(', ')} has no engine-managed service. Run hv_plan scope="infrastructure" and hv_apply.` };

  // A release is a recorded plan run executed under the same per-environment
  // lock as infrastructure applies, so the two can never interleave.
  const releaseCommand = releaseCommandFor(environmentSpec!);
  const releaseJob = (context.environment.platformBindings as { engine?: EngineBinding }).engine?.releaseJob;
  if (releaseCommand && !releaseJob) return { blocked: 'The release-command job does not exist yet. Run hv_plan scope="infrastructure" and hv_apply first.' };
  const resume = params.resumeRunId;
  const web = selected.find(name => (environmentSpec?.services[name]?.workloadKind ?? 'web') === 'web');
  if (resume && (params.cutoverReleaseId || !releaseCommand || selected.length !== 1 || !web
    || workloads.get(web)?.kind !== 'services' || buildTokenKey(spec, environmentName))) {
    return { blocked: 'Resume requires one Google Cloud web service with its original release command and no private build token.' };
  }
  // Verify every destination before a paid build or a migration changes another workload.
  // Keep the observed etag through the image update so a concurrent replacement cannot receive it.
  const token = await context.adapter.engineAccessToken();
  const reviewed = new Map<string, Record<string, any>>();
  const bindings = (context.environment.platformBindings.services ?? {}) as Record<string, Partial<GcpReleaseIdentity> & Record<string, unknown>>;
  const targets = selected.map(name => {
    const workload = workloads.get(name)!;
    return { ...workload, identity: bindings[name] as GcpReleaseIdentity | undefined, releaseJob: false };
  });
  if (releaseCommand && releaseJob) targets.push({ name: 'release', kind: 'jobs', resource: releaseJob, repair: false, releaseJob: true,
    identity: (context.environment.platformBindings.engine as EngineBinding).releaseJobIdentity });
  let retained: Awaited<ReturnType<typeof retainedReleaseIdentities>>;
  const needsRetainedIdentity = targets.some(target => !target.identity?.releaseIdentityUnknown && (target.identity?.resourceUid === undefined || target.repair));
  if (needsRetainedIdentity && (context.auth.projectState || statSync(engineStatePaths(context.state).statePath, { throwIfNoEntry: false }))) {
    const engine = await openTofuEngine();
    if (!('blocked' in engine)) retained = await retainedReleaseIdentities(engine, context);
  }
  const repaired: Record<string, Record<string, unknown>> = {};
  let recoveredJob: GcpReleaseIdentity | undefined;
  for (const target of targets) {
    const { name, kind, resource } = target;
    if (!/^[a-z][a-z0-9-]{0,62}$/.test(resource)) return { blocked: 'The bound Cloud Run workload name is invalid.' };
    const expected = `projects/${context.gcpProjectId}/locations/${context.region}/${kind}/${resource}`;
    const saved = retained?.get(releaseAddress(kind, name, target.releaseJob));
    if (target.identity?.releaseIdentityUnknown) return { blocked: `The binding for ${resource} no longer identifies its original Cloud Run UID. Release requires a previously verified binding for that UID.` };
    const needsRecovery = target.repair || target.identity?.resourceUid === undefined;
    const knownOwner = target.identity?.environmentLabel;
    const originalUid = target.identity?.resourceUid;
    const sameOwner = saved?.identity.environmentLabel === knownOwner || knownOwner === undefined
      || (saved?.identity.environmentLabel === undefined && originalUid && originalUid === saved?.identity.resourceUid);
    let recovered = needsRecovery && saved?.id === expected && sameOwner ? saved.identity : undefined;
    if (recovered && knownOwner && !recovered.environmentLabel) recovered = { ...recovered, environmentLabel: knownOwner };
    if (target.repair && (!recovered || (originalUid && originalUid !== recovered.resourceUid))) {
      return { blocked: `The retained worker pool identity does not match the binding for ${resource}. Check its original infrastructure state.` };
    }
    const identity = recovered ?? target.identity;
    if (!identity?.resourceUid) return { blocked: `The binding for ${resource} lacks its original Cloud Run resource ID. Run this release with access to the original infrastructure state, then commit its refreshed bindings.` };
    const observed = await cloudRunGet(token, context.gcpProjectId, context.region, resource, kind);
    if (observed.state !== 'present') return { blocked: observed.state === 'unknown' ? observed.reason : `Cloud Run could not find the bound workload ${resource}.` };
    const value = observed.value;
    const billingOwner = value?.labels?.['hv-environment'];
    const expectedOwner = knownOwner ?? (originalUid ? undefined : recovered?.environmentLabel) ?? context.environment.id.toLowerCase();
    if (!value || value.name !== expected ||
      typeof value.uid !== 'string' || !value.uid || typeof value.etag !== 'string' || !value.etag ||
      value.uid !== identity.resourceUid || (billingOwner !== undefined && billingOwner !== expectedOwner) || value.labels?.['managed-by'] !== 'hypervibe' ||
      value.labels?.['hv-service'] !== gcpWorkloadLabel(name)) {
      return { blocked: `Cloud Run could not verify the identity and ownership of the bound workload ${resource}.` };
    }
    if (billingOwner !== undefined && identity.environmentLabel === undefined) recovered = { resourceUid: identity.resourceUid, environmentLabel: expectedOwner };
    if (recovered) {
      if (target.releaseJob) recoveredJob = recovered;
      else repaired[name] = target.repair ? { workerPoolName: resource, ...recovered } : { ...bindings[name], ...recovered };
    }
    reviewed.set(`${kind}/${resource}`, value);
  }
  const primaryService = web ?? selected[0]!;
  const fingerprint = canonicalJsonSha256({ project: context.gcpProjectId, region: context.region, commit: source.summary.commitSha,
    releaseCommand, releaseJob: releaseCommand ? releaseJob : undefined, runtime: spec.runtime, services: selected.map(name => {
      const service = environmentSpec!.services[name]!;
      const { kind, resource } = workloads.get(name)!;
      return { workload: { name, kind, resource }, workloadKind: service.workloadKind ?? 'web', startCommand: service.startCommand?.trim(),
        healthPath: service.healthCheckPath ?? '/', strictHealth: strictHealthCheck(service) };
    }) });
  const changedRelease = 'The target release changed since this cutover started. Restore the reviewed release settings to resume the cutover.';
  if (saved && saved.fingerprint !== fingerprint) return { blocked: changedRelease };
  const cutover = params.cutoverReleaseId ? { id: params.cutoverReleaseId, fingerprint, source: source.summary } : undefined;
  // Changes to images and command results run inside the environment apply lock.
  const recordImage = cutover ? (name: string, image: string) => {
    const binding = engineBinding();
    const prior = binding.cutoverRelease?.id === cutover.id ? binding.cutoverRelease : undefined;
    ctx.repos.environments.updatePlatformBindings(context.environment.id, { engine: { ...binding,
      cutoverRelease: { ...prior, ...cutover, images: { ...prior?.images, [name]: image } } } });
  } : undefined;
  const actions: PlanAction[] = [
    ...(releaseCommand ? [{
      id: 'release-command:migrations', type: 'update' as const, verified: true,
      resource: { kind: 'service' as const, name: primaryService, provider: 'gcp' },
      reason: resume ? `Verify the existing release command for apply ${resume}. No job will be started.`
        : `Run the release command (${releaseCommand}) with the new code before any service switches.`,
      metadata: { operation: ENGINE_RELEASE_OPERATION, gcpProjectId: context.gcpProjectId, resource: releaseJob, workloadKind: 'release-command' },
    }] : []),
    ...selected.map((name): PlanAction => ({
    id: `release:${name}`,
    type: 'update',
    resource: { kind: 'service', name, provider: 'gcp' },
    verified: true,
    reason: resume ? `Verify and release the existing image for ${source.summary.commitSha} to ${name} without rebuilding.`
      : `Build ${source.summary.revision} (${source.summary.commitSha}) and release it to ${name}; only the running image changes.`,
    metadata: { operation: ENGINE_RELEASE_OPERATION, gcpProjectId: context.gcpProjectId, resource: workloads.get(name)!.resource, workloadKind: workloads.get(name)!.kind,
      rollbackResource: `projects/${context.gcpProjectId}/locations/${context.region}/${workloads.get(name)!.kind}/${workloads.get(name)!.resource}` },
    ...(releaseCommand ? { dependsOn: ['release-command:migrations'] } : {}),
  }))];
  const document = {
    kind: 'hv_plan', scope: ENGINE_PLAN_SCOPE, environmentName, specRevision: params.specRevision,
    observedFingerprint: null, actions, unmanaged: [], warnings: [],
    engine: { planId: `release-${crypto.randomUUID()}`, release: true, sourceCommit: source.summary.commitSha },
  } as PlanRunDocument;
  const runRepo = new RunRepository();
  const planRun = runRepo.create({ projectId: params.project.id, environmentId: context.environment.id, type: 'plan', plan: document as unknown as Record<string, unknown> });
  runRepo.updateStatus(planRun.id, 'succeeded');

  const results: EngineReleaseResult[] = [];
  const builtImages = new Map<string, { imageUri: string; logsUrl?: string }>();
  let repairNeeded = Object.keys(repaired).length > 0 || !!recoveredJob;
  let verifiedRun: PendingJobRun | undefined;
  const buildImage = (name: string) => buildServiceImage(context, params.project, spec, environmentName, name, source, builtImages, recordImage);
  const execution = await new ConvergeExecutor().execute({
    planRunId: planRun.id,
    currentSpecRevision: params.specRevision,
    handler: async (action) => {
      if (repairNeeded) {
        if (!recordRecoveredReleaseIdentities(ctx.repos.environments, context.environment, repaired, recoveredJob)) {
          return { success: false, status: 'blocked', message: 'The bound workloads changed while preparing this release. Review the current bindings and retry.' };
        }
        repairNeeded = false;
      }
      const name = action.resource.name;
      const binding = engineBinding();
      const checkpoint = cutover && binding.cutoverRelease?.id === cutover.id ? binding.cutoverRelease : undefined;
      if (cutover) {
        if (checkpoint && checkpoint.fingerprint !== fingerprint) return { success: false, status: 'blocked', message: changedRelease };
        if (!checkpoint && binding.cutoverRelease?.id !== previous?.id) {
          return { success: false, status: 'blocked', message: 'The target release changed while waiting to start. Review the current cutover.' };
        }
        for (const [service, imageUri] of Object.entries(checkpoint?.images ?? {})) builtImages.set(service, { imageUri });
        if (binding.releaseRun?.cutoverReleaseId && binding.releaseRun.cutoverReleaseId !== cutover.id) {
          const preceding = await reconcileCutoverReleaseCommand(context);
          if ('pending' in preceding) return { success: false, status: 'pending', message: preceding.pending };
        }
      }
      if (action.metadata?.workloadKind === 'release-command') {
        const pending = engineBinding().releaseRun;
        if (pending && (pending.cutoverReleaseId !== params.cutoverReleaseId
          || (cutover && pending.image !== checkpoint?.images[name]))) return {
          success: false, status: 'blocked', message: 'The target has a pending release command for another release. Resume that release before starting this one.',
        };
        let outcome: JobRunResult;
        if (resume) {
          const jobName = String(action.metadata.resource);
          const current = reviewed.get('jobs/' + jobName);
          const startedAt = pending && source.summary.commitSha
            && interruptedReleaseStart(runRepo, resume, context.environment, pending, document, source.summary.commitSha);
          if (!pending?.accepted || !pending.execution || !releaseCommand || !source.archive || !source.summary.commitSha
            || !current || !startedAt) {
            return { success: false, status: 'blocked', message: 'The interrupted release no longer matches the selected code, service and pending job. No new build or job was started.' };
          }
          if (!matchesJobExecution(current.name, current.latestCreatedExecution?.name, pending.execution)) {
            return { success: false, status: 'blocked', message: 'The latest execution on the bound job does not match the original release command. No service was switched.' };
          }
          const webService = reviewed.get('services/' + workloads.get(name)?.resource);
          const updated = Date.parse(webService?.updateTime);
          const container = webService && workloadContainers('services', webService)[0];
          if (!container || (!(updated <= startedAt) && (container.image !== pending.image
            || !commandMatches(container, environmentSpec?.services[name]?.startCommand)))) {
            return { success: false, status: 'blocked', message: 'The web service may have changed since the original release. Its running version was preserved.' };
          }
          await context.adapter.verifyReleaseImage(releaseService(params.project, spec, environmentName, name),
            context.environment, pending.image, { archive: source.archive, commitSha: source.summary.commitSha,
              bucket: buildSourceBucketName(context.gcpProjectId), sourceDirectory: source.sourceDirectory,
              startedAt, beforeCommand: Date.parse(pending.startedAt) });
          if (!await verifiedReleaseExecution(await context.adapter.engineAccessToken(), context, jobName, releaseCommand, pending, current)) {
            return { success: false, status: 'blocked', message: 'Google did not confirm the original job, execution and successful task for this image. No service was switched.' };
          }
          verifiedRun = pending;
          outcome = { status: 'released', execution: pending.execution, message: 'The original release command already succeeded for this image.' };
        } else {
          outcome = checkpoint?.command ?? await runReleaseCommand(context, String(action.metadata.resource),
            await buildImage(name), reviewed.get(`jobs/${action.metadata.resource}`)!, pending, cutover?.id, cutover ? releaseCommand : undefined);
        }
        return {
          success: outcome.status === 'released',
          message: outcome.message,
          ...(outcome.status !== 'released' ? { error: outcome.message } : {}),
          ...(outcome.status === 'unknown' ? { status: 'pending' as const } : {}),
          ...(outcome.execution ? { data: { execution: outcome.execution } } : {}),
        };
      }
      const workload = workloads.get(name)!;
      if (resume && (!verifiedRun || !isDeepStrictEqual(binding.releaseRun, verifiedRun))) {
        return { success: false, status: 'blocked', message: 'The release command changed. No service was switched.' };
      }
      const result = await releaseOne(context, workload, environmentSpec!,
        verifiedRun ? { success: true, imageUri: verifiedRun.image } : await buildImage(name), !!cutover || !!verifiedRun,
        reviewed.get(`${workload.kind}/${workload.resource}`)!);
      if (verifiedRun && result.status === 'released') {
        const active = await cloudRunGet(token, context.gcpProjectId, context.region, workload.resource, 'services');
        const container = active.state === 'present' && workloadContainers('services', active.value)[0];
        if (!result.health || active.state !== 'present' || active.value.uid !== result.resourceUid || active.value.uri !== result.url
          || active.value.name !== reviewed.get('services/' + workload.resource)?.name || !container || container.image !== verifiedRun.image
          || !commandMatches(container, environmentSpec?.services[name]?.startCommand)
          || active.value.latestCreatedRevision !== active.value.latestReadyRevision || !allTrafficOnReadyRevision(active.value)) {
          result.status = 'unknown';
          result.message = 'The web service has not been verified healthy with all traffic on the selected revision.';
        } else {
          saveReleaseJob(context.environment.id, verifiedRun, undefined);
        }
      }
      results.push(result);
      const data = { ...(result.resourceUid ? { resourceUid: result.resourceUid } : {}), ...(result.imageUri ? { imageUri: result.imageUri } : {}), ...(result.url ? { url: result.url } : {}), ...(result.health ? { health: result.health } : {}) };
      if (result.status === 'released') return { success: true, message: result.message, data };
      if (result.status === 'unknown') return { success: false, status: 'pending', message: result.message, data };
      return { success: false, message: result.message, error: result.message, data };
    },
  });
  if (!execution.applyRunId) return { blocked: execution.error ?? 'The release could not start.' };
  const blocked = execution.receipts.find(receipt => receipt.status === 'blocked');
  if (blocked) return { blocked: blocked.message ?? 'The target release is blocked. Review the saved apply result before continuing.' };
  // Services skipped after an earlier failure were not released; never let
  // callers mistake an absent result for success.
  for (const name of selected) {
    if (!results.some((result) => result.service === name)) {
      results.push({ service: name, status: 'failed', message: `${name} was not released because an earlier release step did not finish. ${execution.error ?? ''}`.trim() });
    }
  }
  if (releaseCommand) {
    const receipt = execution.receipts.find((entry) => entry.actionId === 'release-command:migrations');
    const executionName = receipt?.data?.execution;
    results.unshift({
      kind: 'release-command', service: 'release command',
      status: receipt?.status === 'succeeded' ? 'released' : receipt?.status === 'failed' && receipt.message ? 'failed' : 'unknown',
      message: receipt?.message ?? 'Hypervibe could not verify the release command outcome.',
      ...(typeof executionName === 'string' ? { logs: { command: 'hv_logs', arguments: { project: params.project.name, env: environmentName, source: 'release-command', execution: executionName } } } : {}),
    });
  }
  return { results, applyRunId: execution.applyRunId, source: source.summary };
}

/** Under the apply lock, add recovered IDs without replacing another caller's release or job checkpoint. */
function recordRecoveredReleaseIdentities(
  environments: EnvironmentRepository, original: Environment, repaired: Record<string, Record<string, unknown>>, recoveredJob?: GcpReleaseIdentity,
): boolean {
  const current = environments.findById(original.id);
  if (!current) return false;
  const currentServices = (current.platformBindings.services ?? {}) as Record<string, unknown>;
  const originalServices = (original.platformBindings.services ?? {}) as Record<string, unknown>;
  for (const [name, recovered] of Object.entries(repaired)) {
    if (!isDeepStrictEqual(currentServices[name], originalServices[name]) && !isDeepStrictEqual(currentServices[name], recovered)) return false;
  }
  const currentEngine = current.platformBindings.engine as EngineBinding | undefined;
  const originalEngine = original.platformBindings.engine as EngineBinding | undefined;
  if (recoveredJob && (currentEngine?.releaseJob !== originalEngine?.releaseJob ||
    (!isDeepStrictEqual(currentEngine?.releaseJobIdentity, originalEngine?.releaseJobIdentity) &&
      !isDeepStrictEqual(currentEngine?.releaseJobIdentity, recoveredJob)))) return false;
  const updated = { ...current.platformBindings,
    ...(Object.keys(repaired).length && { services: { ...currentServices, ...repaired } }),
    ...(recoveredJob && { engine: { ...currentEngine, releaseJobIdentity: recoveredJob } }),
  };
  if (isDeepStrictEqual(current.platformBindings, updated)) return true;
  if (!environments.replacePlatformBindingsIfUnchanged(current, updated)) return false;
  environments.syncRepoBindingsForId(current.id);
  return true;
}

interface ReleaseSource {
  archive?: Buffer;
  sourceDirectory?: string;
  summary: { kind: 'local-commit' | 'git-remote'; revision: string; commitSha?: string; uncommittedChangesExcluded?: boolean };
}

/**
 * Prefers the user's local repository: the reviewed commit (or current HEAD) is archived and
 * uploaded, so private repositories and unpushed commits deploy without any
 * git credentials. Without a checkout, a verified repository connection fetches
 * the exact commit archive; the cloud build never receives repository credentials.
 */
async function resolveReleaseSource(params: Pick<EngineReleaseParams, 'project' | 'spec' | 'revision' | 'sourceDirectory' | 'reviewedCommit'>): Promise<ReleaseSource | { blocked: string }> {
  if (params.sourceDirectory) {
    try {
      const git = async (args: string[]) => String((await execFileAsync('git', ['-C', params.sourceDirectory!, ...args])).stdout);
      const commitSha = params.reviewedCommit ?? (await git(['rev-parse', 'HEAD'])).trim();
      if (/^[0-9a-f]{40}$/.test(commitSha)) {
        const archive = (await execFileAsync('git', ['-C', params.sourceDirectory, 'archive', '--format=tar.gz', commitSha], { encoding: 'buffer', maxBuffer: 512 * 1024 * 1024 })).stdout as Buffer;
        const dirty = (await git(['status', '--porcelain', '--untracked-files=no'])).trim().length > 0;
        return { archive, summary: { kind: 'local-commit', revision: commitSha, commitSha, ...(dirty ? { uncommittedChangesExcluded: true } : {}) } };
      }
    } catch {
      // Not a usable git checkout; fall back to the remote.
    }
  }
  const revision = params.reviewedCommit ?? params.revision ?? 'main';
  const remote = await repositorySourceArchive({ projectRemote: params.project.gitRemoteUrl, specRemote: params.spec.gitRemoteUrl, revision });
  if ('blocked' in remote) return remote;
  return { archive: remote.archive, sourceDirectory: remote.sourceDirectory,
    summary: { kind: 'git-remote', revision, commitSha: remote.commitSha } };
}

// Check the interrupted apply under the environment lock. A binding alone is portable
// and cannot authorize a different project, commit or set of release targets.
function interruptedReleaseStart(runs: RunRepository, id: string, environment: Environment, pending: PendingJobRun,
  current: PlanRunDocument, commit: string): number | undefined {
  const prior = runs.findById(id);
  const started = Date.parse(pending.startedAt);
  if (!prior || prior.environmentId !== environment.id || prior.projectId !== environment.projectId || prior.type !== 'apply'
    || !['pending', 'failed'].includes(prior.status) || !prior.startedAt || !prior.completedAt
    || !Number.isFinite(started) || started < prior.startedAt.getTime() || started > prior.completedAt.getTime()
    || prior.receipts.some(r => r.step.startsWith('release:') && r.status === 'success')
    || prior.receipts.some(r => r.step === 'release-command:migrations' && r.result?.execution !== undefined
      && r.result.execution !== pending.execution)) return;
  const planId = 'planRunId' in prior.plan && prior.plan.planRunId;
  const plan = typeof planId === 'string' && runs.findById(planId);
  if (!plan || plan.type !== 'plan' || plan.environmentId !== environment.id || plan.projectId !== environment.projectId) return;
  const saved = planRunDocumentSchema.safeParse(plan.plan);
  if (!saved.success) return;
  const original = saved.data;
  const engine = original.engine;
  const matches = original.scope === ENGINE_PLAN_SCOPE && original.environmentName === environment.name
    && original.specRevision === current.specRevision && !!engine && typeof engine === 'object'
    && 'release' in engine && engine.release === true && 'sourceCommit' in engine && engine.sourceCommit === commit
    && original.actions.length === current.actions.length && original.actions.every((action, i) =>
      action.id === current.actions[i]?.id && isDeepStrictEqual(action.resource, current.actions[i]?.resource)
      && isDeepStrictEqual(action.metadata, current.actions[i]?.metadata));
  return matches ? prior.startedAt.getTime() : undefined;
}

function releaseService(project: Project, spec: ProjectSpec, environmentName: string, name: string): Service {
  const serviceSpec = spec.environments[environmentName]!.services[name]!;
  const now = new Date();
  return {
    id: `engine-release:${name}`, projectId: project.id, name, envVarSpec: {}, createdAt: now, updatedAt: now,
    buildConfig: {
      workloadKind: serviceSpec.workloadKind,
      ...(serviceSpec.startCommand ? { startCommand: serviceSpec.startCommand } : {}),
      ...(spec.runtime ? { runtime: spec.runtime as ProjectRuntime } : {}),
    },
  };
}

/** Builds (or reuses) the digest-pinned image for one service from the release source. */
async function buildServiceImage(
  context: EngineContext, project: Project, spec: ProjectSpec, environmentName: string, name: string,
  source: ReleaseSource, builtImages: Map<string, { imageUri: string; logsUrl?: string }>, recordImage?: (name: string, image: string) => void
): Promise<{ success: true; imageUri: string; logsUrl?: string } | { success: false; error: string; logsUrl?: string }> {
  const cached = builtImages.get(name);
  if (cached) return { success: true, ...cached };
  if (!source.archive) return { success: false, error: 'The saved cutover image changed. Resume the cutover to check the current build.' };
  const service = releaseService(project, spec, environmentName, name);
  let packageTokenVersion: string | undefined;
  const tokenKey = buildTokenKey(spec, environmentName);
  if (tokenKey) {
    const secretId = engineSecretId(environmentName, tokenKey);
    const observed = await observeSecret(await context.adapter.engineAccessToken(), context.gcpProjectId, secretId);
    if (observed.state === 'unknown') return { success: false, error: observed.reason };
    if (observed.state === 'present' && observed.value.hasEnabledVersion && observed.value.latestVersion) {
      packageTokenVersion = `projects/${context.gcpProjectId}/secrets/${secretId}/versions/${observed.value.latestVersion}`;
    }
  }
  const build = await context.adapter.buildReleaseImageFromArchive(service, context.environment, {
    archive: source.archive, commitSha: source.summary.commitSha!, bucket: buildSourceBucketName(context.gcpProjectId),
    ...(source.sourceDirectory ? { sourceDirectory: source.sourceDirectory } : {}),
    ...(packageTokenVersion ? { packageTokenVersion } : {}),
  });
  if (!build.success || !build.imageUri || !/@sha256:[0-9a-f]{64}$/.test(build.imageUri)) {
    return { success: false, error: build.error ?? 'The build did not produce a digest-pinned image.', ...(build.logsUrl ? { logsUrl: build.logsUrl } : {}) };
  }
  const built = { imageUri: build.imageUri, ...(build.logsUrl ? { logsUrl: build.logsUrl } : {}) };
  recordImage?.(name, built.imageUri);
  builtImages.set(name, built);
  return { success: true, ...built };
}

/**
 * Runs the reviewed release command in its job with the new image and waits for
 * the execution. Services switch only after it succeeds.
 */
async function runReleaseCommand(
  context: EngineContext, name: string, build: Awaited<ReturnType<typeof buildServiceImage>>,
  reviewed: Record<string, any>, pending?: PendingJobRun, cutoverReleaseId?: string, expectedCommand?: string,
): Promise<JobRunResult> {
  if (!build.success) return { status: 'failed', message: build.error };
  const token = await context.adapter.engineAccessToken();
  const updated = await releaseJobImage(token, context, name, build.imageUri, !!cutoverReleaseId, expectedCommand, reviewed);
  if (updated.status !== 'released') return updated;
  const job = { gcpProjectId: context.gcpProjectId, region: context.region, name };
  const options = { verifiedJobEtag: typeof updated.etag === 'string' && updated.etag.trim() ? updated.etag : null };
  return trackReleaseJob(context, job, build.imageUri, pending, cutoverReleaseId, options);
}

/** Persist each run transition only while the same attempt is current. Completion clears
 * the pending execution and records a successful cutover command in the same write. */
function trackReleaseJob(
  context: EngineContext, job: NonNullable<PendingJobRun['cutoverJob']>, image: string,
  pending: PendingJobRun | undefined, cutoverReleaseId: string | undefined,
  options: { verifiedJobEtag?: string | null; observeOnly?: boolean; deadlineMs?: number },
): Promise<JobRunResult> {
  let expected = pending;
  return runCloudRunJobOnce(() => context.adapter.engineAccessToken(), job, job.name, image, pending, (next, command) => {
    expected = saveReleaseJob(context.environment.id, expected, next, cutoverReleaseId, job, command);
  }, options);
}

function saveReleaseJob(environmentId: string, expected: PendingJobRun | undefined, next: PendingJobRun | undefined,
  cutoverReleaseId?: string, job?: PendingJobRun['cutoverJob'], command?: JobRunResult) {
  const environments = new EnvironmentRepository();
  const current = environments.findById(environmentId);
  const binding = current?.platformBindings.engine as EngineBinding | undefined;
  if (!current || !isDeepStrictEqual(binding?.releaseRun, expected)
    || (cutoverReleaseId && binding?.cutoverRelease?.id !== cutoverReleaseId)) throw new Error('The release command changed.');
  const releaseRun = next && { ...next, ...(cutoverReleaseId && { cutoverReleaseId, cutoverJob: job }) };
  const engine = { ...binding, releaseRun };
  if (command && cutoverReleaseId && binding?.cutoverRelease) engine.cutoverRelease = { ...binding.cutoverRelease, command };
  if (!environments.replacePlatformBindingsIfUnchanged(current, { ...current.platformBindings, engine })) throw new Error('The release command changed.');
  environments.syncRepoBindingsForId(current.id);
  return releaseRun;
}

/** An interrupted migration job may still write the database. A new copy or
 * release may proceed only after checking the original job in its saved scope. */
export async function reconcileCutoverReleaseCommand(context: EngineContext): Promise<{ done: true } | { pending: string }> {
  const environments = new EnvironmentRepository();
  const original = environments.findById(context.environment.id);
  if (!original) return { pending: 'The environment of the preceding cutover command could not be read.' };
  const binding = original.platformBindings.engine as EngineBinding | undefined;
  const prior = binding?.releaseRun;
  if (!prior?.cutoverReleaseId) return { done: true };
  const job = prior.cutoverJob;
  if (!job?.gcpProjectId || !job.region || !job.name || binding?.cutoverRelease?.id !== prior.cutoverReleaseId
    || !Object.values(binding.cutoverRelease.images).includes(prior.image)) {
    return { pending: 'The original target and image of the preceding cutover command could not be verified.' };
  }
  try {
    const outcome = await trackReleaseJob(context, job, prior.image, prior, prior.cutoverReleaseId, { observeOnly: true, deadlineMs: 0 });
    return outcome.status === 'unknown'
      ? { pending: 'The preceding cutover command has not been verified as finished. Resume to check its original Cloud Run execution.' }
      : { done: true };
  } catch {
    return { pending: 'The preceding cutover command changed or could not be read. Resume to verify the current execution.' };
  }
}

async function releaseOne(
  context: EngineContext, workload: { name: string; resource: string; kind: WorkloadKind },
  env: EnvironmentSpec, build: Awaited<ReturnType<typeof buildServiceImage>>, cutover: boolean, reviewed: Record<string, any>,
): Promise<EngineReleaseResult> {
  const { name, kind, resource } = workload;
  const serviceSpec = env.services[name]!;
  if (!build.success) return { service: name, status: 'failed', message: build.error, ...(build.logsUrl ? { buildLogsUrl: build.logsUrl } : {}) };
  const released = await releaseGcpImage(context, name, env, resource, kind, build.imageUri,
    { start: { startCommand: serviceSpec.startCommand }, cutover, reviewed });
  return { ...released, ...(build.logsUrl ? { buildLogsUrl: build.logsUrl } : {}) };
}

async function releaseGcpImage(context: EngineContext, name: string, env: EnvironmentSpec,
  resource: string, kind: WorkloadKind, imageUri: string,
  options: { start?: { startCommand: string | undefined }; cutover?: boolean; reviewed?: Record<string, any> }): Promise<EngineReleaseResult> {
  const serviceSpec = env.services[name]!;
  const googleOrigin = googleHealthOrigin(env.googleHttpsLoadBalancer, context.environment, name);
  if (googleOrigin === null) return { service: name, status: 'failed', message: 'Verify the saved Google HTTPS route before releasing this service.' };
  // Scheduled jobs keep their command. Rollback also preserves the serving service or worker command.
  const releaseOptions = kind === 'jobs' && serviceSpec.cronPaused === true
    ? { keepSchedulePaused: true }
    : kind === 'services' && isQueueOnDemandWorker(serviceSpec)
      ? { resumeFallbackSchedule: true }
      : undefined;
  const released = await releaseImage(await context.adapter.engineAccessToken(), context, resource, imageUri, kind,
    kind === 'jobs' ? undefined : options.start, options.cutover, options.reviewed, releaseOptions);
  const result: EngineReleaseResult = { service: name, imageUri, ...released };
  if (released.status === 'released' && kind === 'services' && serviceSpec.workloadKind !== 'worker') {
    const { path, strict, oidc } = cloudRunHealthProbe(serviceSpec);
    const origin = googleOrigin ?? released.url;
    if (!origin) {
      if (!strict) return result;
      return { ...result, status: 'unknown', message: 'Cloud Run did not provide a service URL to verify the declared health check.' };
    }
    let headers;
    if (oidc) {
      try {
        headers = await cloudRunHealthHeaders(context.adapter, origin);
      } catch {
        return { ...result, status: 'failed', health: { status: 0, path },
          message: `The new release is ready, but Google authentication failed for the private health check at ${path}.` };
      }
    }
    try {
      const response = await fetchWithRetry(new URL(path, origin), {
        redirect: 'manual',
        headers,
        signal: AbortSignal.timeout(30_000),
      });
      result.health = { status: response.status, path };
      if (healthCheckFailed(response.status, strict)) {
        result.status = 'failed';
        result.message = `The new release is serving, but ${path} returned HTTP ${response.status}.`;
      } else if (serviceSpec.gcpIap && response.status >= 300 && response.status < 400) {
        result.message = `${released.message} ${CLOUD_RUN_REDIRECT}`;
      }
    } catch {
      result.health = { status: 0, path };
      result.status = 'unknown';
      result.message = `The new release is ready, but ${path} could not be reached to verify health.`;
    }
  }
  return result;
}

export async function prepareGcpRollback(ctx: CommandContext, params: EngineRollbackParams): Promise<PreparedRollback | { blocked: string }> {
  const { project, spec, environmentName, candidate } = params;
  const context = await resolveEngineContext(ctx, project, spec, environmentName);
  if ('blocked' in context) return context;
  const bound = new Map(boundWorkloads(context.environment).map(w => [w.name, w]));
  const nativeId = (kind: WorkloadKind, resource: string) => `projects/${context.gcpProjectId}/locations/${context.region}/${kind}/${resource}`;
  const token = await context.adapter.engineAccessToken();
  const reviewed = new Map<string, Record<string, any>>();
  for (const w of candidate.workloads) {
    const target = bound.get(w.name);
    if (!target || w.resource !== nativeId(target.kind, target.resource)) return { blocked: `The original Cloud Run identity for ${w.name} could not be verified from this release.` };
    const before = await cloudRunGet(token, context.gcpProjectId, context.region, target.resource, target.kind);
    if (before.state !== 'present' || before.value.name !== w.resource || !before.value.uid || !before.value.etag
      || (w.resourceUid ? before.value.uid !== w.resourceUid : !existedBeforeRelease(before.value.createTime, candidate.runStartedAt))) {
      return { blocked: `Cloud Run could not confirm the original ${w.name} workload.` };
    }
    reviewed.set(w.name, before.value);
  }
  return { release: async w => {
    const { resource, kind } = bound.get(w.name)!;
    const result = await releaseGcpImage(context, w.name, spec.environments[environmentName]!, resource, kind, w.image, { reviewed: reviewed.get(w.name)! });
    if (result.status !== 'released' || kind !== 'services') return result;
    const active = await cloudRunGet(token, context.gcpProjectId, context.region, resource, kind);
    if (active.state !== 'present' || active.value.name !== w.resource || active.value.uid !== reviewed.get(w.name)!.uid
      || active.value.template?.containers?.[0]?.image !== w.image || !allTrafficOnReadyRevision(active.value)) {
      return { ...result, status: 'unknown', message: 'Cloud Run could not confirm the restored revision receives all application traffic.' };
    }
    return result;
  } };
}

// ---------------------------------------------------------------- Status

export interface EngineWorkerStatus {
  service: string;
  mode: ReturnType<typeof configuredWorkerMode>;
  instances?: number;
  waker?: { lastRunAt?: string; state?: string; pendingWork?: number; readError?: WakerReadFailure };
  queue?: { wakeQueue: string; fallbackSchedule: 'ENABLED' | 'PAUSED' | 'ABSENT' | 'UNKNOWN' };
}

export interface EngineCronScheduleStatus {
  service: string;
  mode: ReturnType<typeof configuredCronMode>;
  schedule?: ObservedCronScheduleState;
}

/**
 * Read-only status of an engine environment's background workers and scheduled
 * jobs. An on-demand worker whose waker cannot read pending work keeps running
 * (the waker fails open), so that is reported as a warning with its cost.
 */
export async function engineWorkerStatus(ctx: CommandContext, project: Project, spec: ProjectSpec, environmentName: string): Promise<{ workers: EngineWorkerStatus[]; schedules?: EngineCronScheduleStatus[]; warnings: string[] } | { blocked: string }> {
  const environmentSpec = spec.environments[environmentName];
  if (!environmentSpec) return { blocked: `The spec has no environment "${environmentName}".` };
  const context = await resolveEngineContext(ctx, project, spec, environmentName);
  if ('blocked' in context) return { blocked: context.blocked };
  const token = await context.adapter.engineAccessToken();
  const bound = parseHostingBindings(context.environment).services ?? {};
  const workers: EngineWorkerStatus[] = [];
  const schedules: EngineCronScheduleStatus[] = [];
  const warnings: string[] = await gcpSecretScopeNotes(ctx, project, spec, environmentName, { gcpProjectId: context.gcpProjectId,
    runtimeServiceAccountEmail: context.runtimeServiceAccountEmail,
    accessToken: async () => token,
    runtimeSecretGrantOrigins: (context.environment.platformBindings as { engine?: EngineBinding }).engine?.runtimeSecretGrantOrigins });
  for (const [name, service] of Object.entries(environmentSpec.services)) {
    if (service.workloadKind === 'cron') {
      const target = hostingWorkloadTarget(bound[name]);
      const resource = target?.kind === 'jobs' ? target.resource : undefined;
      if (!resource) {
        schedules.push({ service: name, mode: configuredCronMode(service) });
        continue;
      }
      const observed = await readJobScheduleState(token, context, resource);
      let imageState: CronJobImageObservation | undefined;
      if (observed === 'PAUSED' && service.cronPaused !== true) {
        try {
          const liveJob = await cloudRunGet(token, context.gcpProjectId, context.region, resource, 'jobs');
          imageState = liveJob.state === 'present'
            ? classifyGcpJobImage(workloadContainers('jobs', liveJob.value)[0]?.image as string | undefined)
            : liveJob.state;
        } catch {
          imageState = 'unknown';
        }
      }
      const assessment = assessCronScheduleStatus({ serviceName: name, cronPaused: service.cronPaused, observed, imageState });
      schedules.push({ service: name, mode: assessment.mode, schedule: assessment.schedule });
      if (assessment.warning) warnings.push(assessment.warning);
      continue;
    }
    if (service.workloadKind !== 'worker') continue;
    const status: EngineWorkerStatus = { service: name, mode: configuredWorkerMode(service) };
    const target = hostingWorkloadTarget(bound[name]);
    if (isQueueOnDemandWorker(service)) {
      const resource = target?.kind === 'services' ? target.resource : undefined;
      if (resource) {
        const fallbackSchedule = await readFallbackScheduleState(token, context, resource);
        status.queue = { wakeQueue: workerWakeQueueName(resource), fallbackSchedule };
        if (fallbackSchedule === 'PAUSED') {
          warnings.push(`Worker ${name}'s 5-minute fallback schedule is paused. Run hv_deploy to release the worker image and switch it on.`);
        } else if (fallbackSchedule === 'ABSENT' || fallbackSchedule === 'UNKNOWN') {
          warnings.push(`Worker ${name}'s 5-minute fallback schedule is ${fallbackSchedule.toLowerCase()}; missed wakes may wait.`);
        }
      }
      workers.push(status);
      continue;
    }
    const resource = target?.kind === 'workerPools' ? target.resource : undefined;
    const saved = bound[name];
    if (resource && saved) {
      const pool = await cloudRunGet(token, context.gcpProjectId, context.region, resource, 'workerPools');
      const fullName = `projects/${context.gcpProjectId}/locations/${context.region}/workerPools/${resource}`;
      if (pool.state === 'present' && workerPoolEvidence(saved, pool.value, fullName, name).current) {
        const scaling = pool.value.scaling;
        if (Number.isSafeInteger(scaling?.manualInstanceCount) && scaling.manualInstanceCount >= 0) status.instances = scaling.manualInstanceCount;
      } else warnings.push(`Cloud Run could not verify the current worker pool and instance count for ${name}.`);
      if (service.onDemand) {
        const response = await latestWakerExecution(token, context, resource);
        const latest = response.ok ? ((await response.json()) as { executions?: Array<{ state?: string; startTime?: string; result?: string }> }).executions?.[0] : undefined;
        if (latest) {
          let parsed: { pendingWork?: number | string; readError?: string } = {};
          try { const value = JSON.parse(latest.result ?? 'null'); if (value && typeof value === 'object') parsed = value; } catch { /* an older waker returns only a count */ }
          const pendingWork = parsed.pendingWork === undefined ? undefined : Number(parsed.pendingWork);
          // The waker reports the provider's raw message; only a fixed local category leaves this function.
          const readFailure = parsed.readError || pendingWork === -1 ? classifyWakerReadError(parsed.readError) : undefined;
          status.waker = { ...(latest.startTime ? { lastRunAt: latest.startTime } : {}), ...(latest.state ? { state: latest.state } : {}),
            ...(pendingWork !== undefined && pendingWork >= 0 ? { pendingWork } : {}), ...(readFailure ? { readError: readFailure } : {}) };
          if (readFailure) {
            warnings.push(`Worker ${name} is running all the time: its waker cannot read pending work (${readFailure}). Run hv_plan scope="infrastructure" to repair its access.`);
          } else if (latest.state === 'FAILED') {
            warnings.push(`Worker ${name}'s waker failed its last run, so it cannot start or stop the worker. Check hv_logs.`);
          }
          if (latest.startTime && Date.now() - Date.parse(latest.startTime) > 10 * 60 * 1000) {
            warnings.push(`Worker ${name}'s waker has not run since ${latest.startTime}; new work may wait.`);
          }
        } else if (!response.ok) {
          warnings.push(`Worker ${name}'s waker could not be read (HTTP ${response.status}).`);
        }
      }
    }
    workers.push(status);
  }
  return { workers, ...(schedules.length ? { schedules } : {}), warnings };
}
