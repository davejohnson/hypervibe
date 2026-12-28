import { RejectedCloudCredential } from '../domain/errors/rejected-cloud-credential.js';
import { continuousWorkerWarnings } from './environment-costs.js';
import { applyDatabaseAliasImports, databaseAliasImportReview, databaseAliasProblems, retainedAliasConflict, reviewedDatabaseAliasesMatch } from './engine-database-alias-imports.js';
import { awsDomainResource } from '../domain/services/aws-domain-resource.js';
import { observeAwsDomainRoutes, awsDomainRoutes, awsDomainIntent, reviewAwsAliasTraffic, updateAwsDomainBindings, type AwsDomainBindings, type AwsDomainReview } from './aws-engine-domain.js';
import { cloudDomainRemovalPending, planCloudDomainRemoval } from './cloud-domain.js';
import { addAwsCustomDomain } from '../adapters/providers/aws/tofu/aws-custom-domain.config.js';
import { isDeepStrictEqual } from 'node:util';
import { HvError } from './results.js';
import { ProjectSpecRepository } from '../adapters/db/repositories/spec.repository.js';
import { workloadNameProblems } from '../domain/services/resource-names.js';
import { projectAwsDatabaseQuerySecret } from '../adapters/providers/aws/aws-database-query-secret.js';
import { runtimeMonitoringCoverageNotice } from '../domain/plan/runtime-monitoring-coverage.js';
import { newWorkloadImageNote } from '../domain/plan/new-workload-image-note.js';
import { monitorsEnvironment } from '../domain/spec/runtime-observation.js';
import { clearEngineCiBinding, recordEngineCiBindings } from './engine-ci-bindings.js';
import { recordEngineWorkloadBindings } from './engine-workload-bindings.js';
import { observeAwsExpressIdentity, observeAwsServiceIdentity } from '../adapters/providers/aws/aws-manual-release-target.js';
import { projectAwsWorkloadBindings } from '../adapters/providers/aws/aws-diagnostics.client.js';
import { commonEngineProblems, environmentDomains, routeEnvironment } from '../domain/services/infrastructure-engine-selection.js';
import { reviewRegions } from '../domain/services/scaling-availability.service.js';
import { residencyWarnings } from './data-residency.js';
import { isQueueOnDemandWorker, workerWakeEnvNames } from '../domain/spec/worker-mode.js';
import { secretServiceScopeProblems } from '../domain/services/secret-service-scope.js';
import { federatedAwsOutboundAudiences, federatedRuntimeEnvVarsForService } from '../domain/services/workload-identity-federation.js';
import { afterWorkloads, managedRuntimeKeys, preflightKeyRetirements, retireRuntimeKey, describeFixedWorkerCountChanges, describeStorageAutoTieringChanges, forgetTornDownEnvironment, teardownSpecBlocker, lastEnvironmentRemovalHint, openTofuEngine, planEngineSecrets, recordEnginePlan, removeProjectCall, retainedFileBackupWarning } from './engine-shared.js';
import crypto from 'crypto';
import { awsProjectOperatorAuthentication, awsProjectStateBucket } from './aws-project-operator.js';
import { projectStateBindingSchema } from '../domain/spec/project-engine-state.js';
import { recordProjectStateLineage } from './project-management-state.js';
import { withProjectState } from '../adapters/providers/project-engine-state.js';
import fs from 'fs';
import { engineStatePaths } from '../adapters/engine/opentofu/workspace.js';
import { execFileSync } from 'child_process';
import { AwsEngineCredentialsSchema, type AwsEngineCredentials } from '../adapters/providers/aws/aws-engine.adapter.js';
import {
  deleteFinalSnapshot, deleteRuntimeParameter, describeDatabaseCluster, dropAuroraEnvironmentDatabase, emptyBucket, ensureDatabaseLogin, ensureGeneratedParameter, newestAuroraVersion, parameterExists, parameterGeneration,
  putParameter, readParameter, removeLeftovers, s3Endpoint, tlsRequiredByDefault, type AwsAccess, type AwsEnvironmentDatabase,
  clusterSnapshotState,
} from '../adapters/providers/aws/aws-engine.client.js';
import { awsAccessCurrent } from '../adapters/providers/aws/aws-setup.client.js';
import { awsEngineAuthentication, awsEngineBackend } from '../adapters/providers/aws/tofu/aws-engine.backend.js';
import {
  awsKey, awsRegistryUrl, awsSharedClusterArn, buildAwsBuildConfiguration, buildAwsSharedConfiguration, type AwsEngineInput, type AwsSharedInput,
} from '../adapters/providers/aws/tofu/aws-engine.config.js';
import { awsSecretScopes } from '../adapters/providers/aws/aws-secret-scope.js';
import { lacksAwsImageRecord, readAwsImageRecord } from './aws-image-record.js';
import type { EngineWorkloadBinding } from '../domain/ports/workload-diagnostics.port.js';
import { awsImageTag, awsLatestTaskImages, awsRequiredDockerfile, usesAwsWebCommand } from '../adapters/providers/aws/aws-release.client.js';
import { localRepositoryFor } from './local-repository.js';
import { ConnectionRepository } from '../adapters/db/repositories/connection.repository.js';
import { redactEngineOutput } from '../adapters/engine/opentofu/runner.js';
import { actionCreates } from '../adapters/engine/opentofu/plan-mapping.js';
import { getSecretStore } from '../adapters/secrets/secret-store.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import type { Project } from '../domain/entities/project.entity.js';
import type { EngineApplyOutcome, ReviewedEngineApply } from './cloud-engines.js';
import { ConvergeExecutor, type PlanRunDocument } from '../domain/plan/converge.executor.js';
import type { PlanAction } from '../domain/plan/plan.types.js';
import { engineSegmentOf, type EngineAuthentication, type EngineStateIdentity } from '../domain/ports/infrastructure-engine.port.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';
import { awsDatabaseServerSettings, boundDatabasePlacement, dedicatedAuroraDefaults, effectiveDatabasePlacement, newServerVersionProblem, sharedDatabaseServerDefaults, unrecordedAwsAzureMajor, unrecordedVersionNote } from '../domain/spec/database-defaults.js';
import { hasDedicatedAwsCluster, reviewSharedDatabasePlacements } from './new-database-settings.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import { parseGitHubRepoFromRemote } from '../lib/git-remote.js';
import type { CommandContext } from './context.js';
import { ENGINE_DATABASE_URL_KEY, engineSecretKeys, type InfrastructurePlanResult } from './infrastructure-engine.js';
import { withRuntimeInspection, engineOutsideKeys, isBuildTokenKey, optionalOutsideKeys, presentBuildTokenKey, type EngineSecretStore } from './engine-secrets.js';
import { engineCiIntent } from '../domain/spec/engine-ci.js';

/**
 * The OpenTofu lifecycle for AWS environments: spec → configuration, Hypervibe-owned
 * secrets in Parameter Store, the database login through the Data API, and the same
 * reviewed-plan/approval executor as GCP. See docs/opentofu-engine-aws.md.
 */
export const AWS_PARAMETER_OPERATION = 'awsParameterEnsure';
export const AWS_DATABASE_LOGIN_OPERATION = 'awsDatabaseLoginEnsure';
export const AWS_BUCKET_EMPTY_OPERATION = 'awsBucketEmpty';
export const AWS_TEARDOWN_CLEANUP_OPERATION = 'awsTeardownCleanup';
export const AWS_SNAPSHOT_DELETE_OPERATION = 'awsSnapshotDelete';
export const AWS_IMAGE_BUILD_OPERATION = 'awsImageBuild';
export const AWS_DATABASE_DROP_OPERATION = 'awsDatabaseDrop';

function describeAwsAliasChange(actions: PlanAction[], review: AwsDomainReview) {
  const { actionId } = awsDomainResource(review.intent.domain, review.intent.additional, 'distribution');
  const route = actions.find(action => action.id === actionId && action.type !== 'noop');
  if (!route) return;
  if (route.type !== 'destroy') route.reason += ' CloudFront charges for requests and data delivered to visitors.';
  if (review.aliasTraffic?.destinations.length) {
    const effect = route.type === 'destroy' ? 'release its route to ' : 'immediately redirect requests already reaching CloudFront to ';
    route.reason += ` Current DNS for ${review.intent.domain} points to ${review.aliasTraffic.destinations.join(', ')}. This CloudFront alias change can ${effect}${review.intent.origin}. DNS changes require a separate review.`;
  }
}

export interface AwsEngineBinding extends AwsDomainBindings {
  database?: import('../domain/services/engine-database-access.service.js').AwsDatabaseBinding;
  kind?: 'opentofu';
  /** Image built by the release path; services are created once it exists. */
  imageUri?: string;
  /** Image without an inherited entrypoint, used only by web services with an explicit command. */
  webImageUri?: string;
  /** Latest immutable web image attempted on an enrolled service, until it passes its public check. */
  pendingReleaseImage?: string;
  /** True when the ordinary image came from the Dockerfile in its exact source commit. */
  imageHasDockerfile?: boolean;
  /** The app's database login exists and DATABASE_URL is in Parameter Store. */
  databaseLoginAt?: string;
  /** Set before the first approved database operation so retries keep the same server. */
  databasePlacement?: 'app' | 'dedicated';
  /** Reserved before creating the tenant. Older completed installs have its name in database.name. */
  databaseName?: string;
  /** Older releases identified app-shared clusters with this flag. */
  sharedDatabase?: boolean;
  /** Waker login secrets Hypervibe has written (workers can be added after the app login exists). */
  wakerLogins?: string[];
  services?: Record<string, { url?: string; resource: string }>;
  /** Set once a teardown removed the environment; its database's final snapshot, while it exists. */
  tornDownAt?: string;
  finalSnapshot?: { identifier: string; region: string };
  /** 2: long names end in a distinguishing mark. Absent on environments made before that. */
  naming?: 2;
}

export interface AwsEngineContext {
  /** Set when the workloads exist, this computer has no record of their image and AWS could not supply one. */
  imageRecordUnknown?: string;
  connection: Pick<AwsEngineCredentials, 'accountId' | 'region'>;
  auth: EngineAuthentication;
  environment: Environment;
  state: EngineStateIdentity;
  /** The registry and build project, applied before the environment so its first image is built in the same apply. */
  buildState: EngineStateIdentity;
  /** Cluster state is independent of the workloads. The original project-wide state key stays stable. */
  shared: { placement: 'app' | 'dedicated'; prefix: string; state: EngineStateIdentity; clusterIdentifier: string; clusterArn: string };
  /** This environment's database and logins on the shared cluster. */
  database: AwsEnvironmentDatabase;
  prefix: string;
  /** Names are cut plainly, as this environment was created with. */
  legacyNames: boolean;
  parameterPath: string;
  credentials: { accessKeyId: string; secretAccessKey: string; sessionToken: string };
}

export function awsBinding(environment: Environment): AwsEngineBinding {
  return ((environment.platformBindings as { aws?: AwsEngineBinding }).aws) ?? {};
}

/**
 * The name every resource of one environment starts with. One that had to be cut ends in a mark of the whole name,
 * so two environments with long names never share resources.
 */
export function awsPrefix(project: string, environmentName: string, legacy = false): string {
  const full = `hv-${project}-${environmentName}`;
  const slug = full.toLowerCase().replace(/[^a-z0-9-]/g, '-');
  if (legacy || slug.length <= 28) return slug.slice(0, 28).replace(/-+$/, '');
  return `${slug.slice(0, 21).replace(/-+$/, '')}-${crypto.createHash('sha256').update(full).digest('hex').slice(0, 6)}`;
}

/**
 * Environments made before long names got a distinguishing mark keep their plain cut names: renaming would replace their resources.
 * Any trace counts as made: a saved binding, identities recorded after an apply, or state left by an apply that failed before saving anything.
 * A new environment records `naming: 2` before its first apply changes anything.
 */
export function awsLegacyNames(environment: Pick<Environment, 'platformBindings'>, stateExists: boolean): boolean {
  const bindings = environment.platformBindings as { provider?: string; aws?: AwsEngineBinding };
  if (bindings.aws?.naming === 2) return false;
  return stateExists || bindings.provider === 'aws' || Object.keys(bindings.aws ?? {}).length > 0;
}

function awsStateExists(projectId: string, environmentId: string): boolean {
  return [environmentId, `${environmentId}-build`].some((id) =>
    fs.existsSync(engineStatePaths({ provider: 'aws', projectId, environmentId: id, partition: 'environment' }).statePath));
}

const awsAccess = (context: Pick<AwsEngineContext, 'connection' | 'credentials'>): AwsAccess => ({ region: context.connection.region, credentials: context.credentials });

export function resolveAwsEngineTarget(ctx: CommandContext, project: Project, environmentName: string, spec?: ProjectSpec, options: { teardown?: boolean } = {}):
  (Pick<AwsEngineContext, 'connection' | 'environment'> & { access: { credentials: AwsEngineCredentials; onCredentialRejected: () => boolean } | { bucket: string; repository: string } }) | { blocked: string; placement?: true } {
  const remote = parseGitHubRepoFromRemote(project.gitRemoteUrl ?? undefined);
  const repository = remote?.toLowerCase();
  const stored = new ConnectionRepository().findBestVerifiedMatch('aws', remote ?? project.name);
  const local = stored && AwsEngineCredentialsSchema.safeParse(getSecretStore().decryptObject(stored.credentialsEncrypted));
  if (local && !local.success) return { blocked: 'The AWS connection is invalid. Reconnect AWS access for this project.' };
  const environment = ctx.repos.environments.findByProjectAndName(project.id, environmentName)
    ?? ctx.repos.environments.create({ projectId: project.id, name: environmentName });
  const desired = spec?.environments[environmentName];
  const bindings = environment.platformBindings;
  const native = awsBinding(environment);
  const savedRegion = bindings.provider === 'aws' ? bindings.environmentId : undefined;
  const regionHint = desired?.hosting.region ?? savedRegion ?? native.database?.region ?? native.finalSnapshot?.region;
  const parse = (value: unknown) => projectStateBindingSchema.parse(value);
  let shared = bindings.projectState === undefined ? undefined : parse(bindings.projectState);
  // A second environment can join the same account and region before it has its own binding.
  if (!shared && desired?.hosting.managementState === 'project') {
    const siblings = ctx.repos.environments.findByProjectId(project.id).filter(e => e.platformBindings.projectState !== undefined)
      .map(e => parse(e.platformBindings.projectState)).filter(b => b.stage === 'active' && b.repository === repository && b.store.provider === 'aws' &&
        (!local || b.store.account === local.data.accountId) && (!regionHint || b.store.region === regionHint));
    if (new Set(siblings.map(b => b.store.provider === 'aws' && b.store.bucket)).size > 1) return { blocked: 'Specify the region of the AWS project state to use for this environment.' };
    shared = siblings[0];
  }
  const store = shared?.store;
  if (shared && (store?.provider !== 'aws' || shared.repository !== repository || shared.project !== project.id ||
    bindings.projectState !== undefined && shared.environment !== environment.id || local && store.account !== local.data.accountId)) {
    return { blocked: 'The project state differs from this repository or AWS account.', placement: true };
  }
  const accountId = store?.provider === 'aws' ? store.account : local?.data.accountId;
  const region = regionHint ?? (store?.provider === 'aws' ? store.region : local?.data.region);
  if (!accountId) return { blocked: 'This project has no AWS access yet. Run hv_connections provider="aws" action="connect" (one sign-in).' };
  const conflict = (blocked: string) => ({ blocked, placement: true as const });
  if (typeof region !== 'string' || !AwsEngineCredentialsSchema.shape.region.safeParse(region).success) return conflict('The AWS target region is missing or invalid.');
  if (store?.provider === 'aws' && (store.region !== region || store.bucket !== awsProjectStateBucket(repository!, project.name, accountId, region))) {
    return conflict('The repository named a different AWS project state store or region.');
  }
  if ((bindings.provider && bindings.provider !== 'aws') ||
      (bindings.provider === 'aws' && (bindings.projectId !== accountId || !savedRegion || savedRegion !== region)) ||
      (native.database && (native.database.accountId !== accountId || native.database.region !== region ||
        !native.database.clusterArn?.startsWith(`arn:aws:rds:${region}:${accountId}:cluster:`))) ||
      (native.finalSnapshot && native.finalSnapshot.region !== region)) {
    return conflict('The reviewed AWS account or region conflicts with the saved environment scope. Migrate the environment to change its placement.');
  }
  if (native.imageUri && !native.imageUri.startsWith(`${accountId}.dkr.ecr.${region}.amazonaws.com/`)) {
    return conflict('The saved AWS image belongs to a different account or region. Review the existing placement before continuing.');
  }
  if (desired && !options.teardown) {
    const residency = reviewRegions(desired, region).blocked;
    if (residency.length) return conflict(residency.join(' '));
  }
  if (spec && desired?.database && effectiveDatabasePlacement(desired, native) === 'app') {
    for (const name of awsAppDatabaseEnvironments(ctx, project, spec)) {
      const sibling = ctx.repos.environments.findByProjectAndName(project.id, name);
      const existing = sibling ? awsBinding(sibling).database : undefined;
      const boundRegion = sibling?.platformBindings.provider === 'aws' ? sibling.platformBindings.environmentId : undefined;
      const siblingRegion: unknown = spec.environments[name]?.hosting.region ?? existing?.region ?? boundRegion ?? local?.data.region ?? region;
      if (siblingRegion !== region || sibling?.platformBindings.provider === 'aws' && sibling.platformBindings.projectId !== accountId || existing && (existing.accountId !== accountId || existing.region !== region)) {
        return conflict(`Environments using the app's Aurora cluster share its placement. ${name} and ${environmentName} must use the same account and region.`);
      }
    }
  }
  const access = store?.provider === 'aws' ? { bucket: store.bucket, repository: repository! } : { credentials: { ...local!.data, region }, onCredentialRejected: ctx.repos.connections.onCredentialRejected(stored!) };
  return { connection: { accountId, region }, access, environment };
}

const legacyTenantName = (name: string) => `app_${awsKey(name)}`.slice(0, 40).replace(/_+$/, '');

function awsTenantName(ctx: CommandContext, environment: Environment, placement: 'app' | 'dedicated'): string | { blocked: string } {
  const binding = awsBinding(environment);
  const retained = binding.database?.name ?? binding.databaseName ??
    (binding.databaseLoginAt || binding.sharedDatabase ? legacyTenantName(environment.name) : undefined);
  const candidate = legacyTenantName(environment.name);
  const taken = new Set<string>();
  if (placement === 'app') {
    for (const sibling of ctx.repos.environments.findByProjectId(environment.projectId)) {
      const peer = awsBinding(sibling);
      if (sibling.id !== environment.id && !peer.tornDownAt && boundDatabasePlacement('aws', peer) === 'app') {
        taken.add(peer.database?.name ?? peer.databaseName ?? legacyTenantName(sibling.name));
      }
    }
  }
  // Simple slugs map uniquely. Escaping, folding case or truncating a new label could select an older tenant.
  const name = retained ?? (/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(environment.name) && environment.name.length <= 36 && !taken.has(candidate)
    ? candidate : 'tenant_' + environment.id.toLowerCase().replace(/-/g, ''));
  if (taken.has(name)) return { blocked: 'Two environment bindings identify the same Aurora database. Verify which environment owns the data before changing either tenant.' };
  return name;
}

export async function resolveAwsEngineContext(ctx: CommandContext, project: Project, environmentName: string, spec?: ProjectSpec, signal?: AbortSignal,
  options: { recoverImageRecord?: boolean; teardown?: boolean } = {}): Promise<AwsEngineContext | { blocked: string; placement?: true; credentialRejected?: true }> {
  const target = resolveAwsEngineTarget(ctx, project, environmentName, spec, { teardown: options.teardown });
  if ('blocked' in target) return target;
  const { connection, environment } = target;
  let auth: EngineAuthentication;
  try {
    if ('bucket' in target.access) {
      const operator = await awsProjectOperatorAuthentication(connection.accountId, connection.region, target.access.bucket, project.name, target.access.repository, signal);
      if ('blocked' in operator) return operator;
      auth = operator;
    } else auth = await awsEngineAuthentication(target.access.credentials, undefined, signal, target.access.onCredentialRejected);
  } catch (error) {
    if (error instanceof RejectedCloudCredential) return { blocked: error.message, credentialRejected: true };
    return { blocked: `Hypervibe could not use its AWS deploy role: ${error instanceof Error ? error.name : String(error)}.` };
  }
  const legacyNames = awsLegacyNames(environment, awsStateExists(project.id, environment.id));
  const prefix = awsPrefix(project.name, environmentName, legacyNames);
  const desired = spec?.environments[environmentName];
  const native = awsBinding(environment);
  const placement = desired ? effectiveDatabasePlacement(desired, native) : boundDatabasePlacement('aws', native) ?? 'app';
  const sharedPrefix = placement === 'dedicated' ? 'hv-db-' + environment.id.replace(/-/g, '').toLowerCase().slice(0, 24) : `hv-${project.name}`.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 21).replace(/-+$/, '') + '-shared';
  const clusterArn = awsSharedClusterArn({ ...connection, prefix: sharedPrefix });
  if (native.database && !hasDedicatedAwsCluster(environment.platformBindings) && native.database.clusterArn !== clusterArn) {
    return { blocked: 'The saved database belongs to a different Aurora cluster. Restore the settings for the recorded cluster before continuing.', placement: true };
  }
  const databaseName = awsTenantName(ctx, environment, placement);
  if (typeof databaseName !== 'string') return databaseName;
  const credentials = { accessKeyId: auth.env.AWS_ACCESS_KEY_ID!, secretAccessKey: auth.env.AWS_SECRET_ACCESS_KEY!, sessionToken: auth.env.AWS_SESSION_TOKEN! };
  // A release keeps its image record on the computer that made it. Any other computer rebuilds the record from AWS here.
  let recorded = environment;
  let imageRecordUnknown: string | undefined;
  if (options.recoverImageRecord !== false && desired && lacksAwsImageRecord(environment)) {
    const read = await readAwsImageRecord({ ...connection, prefix, credentials }, desired, (environment.platformBindings.services ?? {}) as Record<string, EngineWorkloadBinding>);
    if (read && 'unknown' in read) imageRecordUnknown = read.unknown;
    else if (read) recorded = ctx.repos.environments.updatePlatformBindings(environment.id, { aws: { ...awsBinding(environment), ...read } }) ?? environment;
  }
  return {
    ...(imageRecordUnknown ? { imageRecordUnknown } : {}),
    connection, auth: withProjectState(auth, environment, parseGitHubRepoFromRemote(project.gitRemoteUrl), { provider: 'aws', account: connection.accountId, region: connection.region }, project.name, recordProjectStateLineage(ctx, environment.id)), environment: recorded, prefix, legacyNames,
    shared: {
      placement, prefix: sharedPrefix, clusterIdentifier: `${sharedPrefix}-postgres`,
      clusterArn,
      state: { provider: 'aws', projectId: project.id, environmentId: placement === 'app' ? 'shared-testing' : environment.id, partition: 'project-shared' },
    },
    database: { name: databaseName, owner: native.database?.owner ?? `${databaseName}_owner`, waker: `${databaseName}_waker` },
    parameterPath: `/hypervibe/${environment.id.toLowerCase()}/`,
    state: { provider: 'aws', projectId: project.id, environmentId: environment.id, partition: 'environment' },
    buildState: { provider: 'aws', projectId: project.id, environmentId: `${environment.id}-build`, partition: 'environment' },
    credentials,
  };
}

/** Desired state the AWS engine cannot manage yet; listed problems block planning instead of being ignored. */
export function awsEngineProblems(spec: ProjectSpec, environmentName: string, previous?: AwsEngineBinding,
  prefix = awsPrefix(spec.project, environmentName)): string[] {
  const environment = spec.environments[environmentName]!;
  const problems: string[] = [...commonEngineProblems(environment), ...secretServiceScopeProblems(spec, environmentName)];
  if (Object.values(environment.services).some(service => Object.keys(service.databaseEnvAliases ?? {}).length) && environment.database?.provider !== 'rds') {
    problems.push('AWS database aliases require the managed Aurora PostgreSQL database (provider "rds").');
  }
  if (!environment.database && previous && (previous.databasePlacement || previous.sharedDatabase || previous.databaseLoginAt || previous.database)) {
    const placement = boundDatabasePlacement('aws', previous) === 'app' ? 'shared' : 'dedicated';
    problems.push(`This environment still owns a database on its ${placement} Aurora cluster. Restore the database declaration to preserve it. To retire the environment, review hv_plan with scope="teardown" including its database removal action.`);
  }
  for (const key of Object.keys(awsSecretScopes(spec, environmentName) ?? {}).filter(isBuildTokenKey)) {
    problems.push(`Secret ${key} is a package token read by the image build, not by a running service, so it cannot be limited to named services. Remove "services" from it.`);
  }
  if (environment.cache) problems.push('Redis caches are not available on the AWS engine yet.');
  if (Object.keys(environment.queues ?? {}).length) problems.push('Queues are not available on the AWS engine yet.');
  for (const route of environmentDomains(environment)) {
    const domain = awsDomainIntent(routeEnvironment(environment, route.domain));
    if ('blocked' in domain) problems.push(domain.blocked);
  }
  problems.push(...workloadNameProblems(environment.services, (name, service) => {
    const key = awsKey(name);
    const native = awsResourceName(prefix, name);
    if ((service.workloadKind ?? 'web') === 'web' && service.public !== false) {
      return [`AWS web service definition for "${key}"`, `ECS service "${native}"`];
    }
    const targets = [`AWS task definition for "${key}"`, `ECS task family "${native}"`];
    const schedule = (suffix: string) => [`AWS schedule definition for "${key}${suffix.replaceAll('-', '_')}"`, `AWS schedule "${native}${suffix}"`];
    if (service.workloadKind === 'cron') return [...targets, ...schedule('')];
    if (isQueueOnDemandWorker(service)) return [...targets, ...schedule('-fallback')];
    targets.push(`ECS service "${native}"`);
    if (service.onDemand) targets.push(...schedule('-waker'));
    if (service.onDemand?.nextWorkAtQuery) targets.push(...schedule('-waker-next'));
    return targets;
  }));
  const wakeReserved = workerWakeEnvNames(environment);
  for (const [name, service] of Object.entries(environment.services)) {
    if (isQueueOnDemandWorker(service) && !service.startCommand) {
      problems.push(`Service ${name}: add startCommand so AWS can run the on-demand worker task and drain /_hypervibe/drain before scaling back to zero.`);
    }
    if (service.databaseEnvAliases) {
      const reserved = ['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', 'ECS_CONTAINER_METADATA_URI_V4', 'ECS_CONTAINER_METADATA_URI', 'ECS_AGENT_URI',
        'AWS_EXECUTION_ENV', 'AWS_REGION', 'AWS_DEFAULT_REGION', ...wakeReserved];
      if ((service.workloadKind ?? 'web') === 'web') reserved.push('PORT');
      if (Object.values(environment.storage ?? {}).some(storage => storage.injectInto.includes(name))) {
        reserved.push('OBJECT_STORAGE_PROVIDER', 'OBJECT_STORAGE_BUCKET', 'AWS_S3_BUCKET_NAME', 'AWS_ENDPOINT_URL', 'AWS_S3_URL_STYLE');
      }
      problems.push(...databaseAliasProblems(spec, environmentName, name, reserved));
    }
    if (environment.database && service.onDemand && !service.onDemand.nextWorkAtQuery) {
      problems.push(`Add onDemand.nextWorkAtQuery to ${name} so AWS can wake the worker when its next job is due. Use one SELECT returning the earliest time queued work becomes due.`);
    }
    if ((service.workloadKind ?? 'web') === 'web' && service.minInstances === 0) {
      problems.push(`Service ${name}: AWS ECS Fargate web services run at least 1 task (minInstances must be >= 1; AWS Fargate web services do not scale to zero).`);
    }
    if (service.concurrency !== undefined) {
      problems.push(`Service ${name}: AWS ECS Express scales on average CPU (60% target) rather than per-instance request concurrency. Remove concurrency and tune minInstances/maxInstances instead.`);
    }
    if ((((service.workloadKind ?? 'web') === 'web' && service.public === false) || service.workloadKind === 'worker') && service.maxInstances !== undefined) {
      problems.push(`Service ${name}: fixed AWS ECS Fargate services and workers do not support maxInstances. Use minInstances to set the continuous task count.`);
    }
  }
  for (const [name, storage] of Object.entries(environment.storage ?? {})) {
    if (storage.provider !== 's3') problems.push(`Storage ${name}: the AWS engine manages buckets only with provider "s3".`);
  }
  return problems;
}

/** The AWS name of a workload: its ECS service and task family. */
export function awsResourceName(prefix: string, service: string): string {
  return `${prefix}-${service}`.slice(0, 60);
}

export function buildAwsEngineInput(spec: ProjectSpec, environmentName: string, context: Pick<AwsEngineContext, 'connection' | 'prefix' | 'parameterPath' | 'environment' | 'shared' | 'database'>, extra: {
  secretKeys: string[];
  /** The image the plan builds first, when the environment has none yet. */
  image?: string;
  webImage?: string;
  /**
   * The image AWS reports in the latest revision of each existing task, by service name. A release from CI or
   * another computer moves it without updating this computer's record, and a plan built from the record would
   * put the task back on the older image.
   */
  runningImages?: Record<string, string>;
}): AwsEngineInput {
  const environmentSpec = spec.environments[environmentName]!;
  const running = extra.runningImages ?? {};
  const imageUri = extra.image ?? awsBinding(context.environment).imageUri;
  const webImageUri = extra.webImage ?? awsBinding(context.environment).webImageUri;
  const name = (service: string) => awsResourceName(context.prefix, service);
  const services = Object.entries(environmentSpec.services).sort(([a], [b]) => a.localeCompare(b));
  // Workloads need an image in this environment's registry, so they are created after the first build.
  const withImage = imageUri ? services : [];
  const bucketName = (storage: string) => `${context.prefix}-${storage}-${context.connection.accountId}`.slice(0, 63);
  // The shared S3 contract, minus keys: the runtime role is the credential (Fargate serves it to SDKs).
  const workloadEnv = (service: string) => {
    const buckets = Object.entries(environmentSpec.storage ?? {}).filter(([, storage]) => storage.injectInto.includes(service)).map(([name]) => name);
    if (buckets.length > 1) throw new Error(`Service ${service} can receive only one bucket's variables.`);
    const storage: Record<string, string> = buckets[0] ? {
      OBJECT_STORAGE_PROVIDER: 's3', OBJECT_STORAGE_BUCKET: bucketName(buckets[0]), AWS_S3_BUCKET_NAME: bucketName(buckets[0]),
      AWS_ENDPOINT_URL: s3Endpoint(context.connection.region), AWS_DEFAULT_REGION: context.connection.region, AWS_S3_URL_STYLE: 'virtual',
    } : {};
    for (const key of Object.keys(storage)) if (key in environmentSpec.envVars) throw new Error(`Environment variable ${key} conflicts with storage ${buckets[0]}.`);
    const federatedEnv = federatedRuntimeEnvVarsForService(spec, environmentName, service);
    for (const key of Object.keys(federatedEnv)) {
      if (key in environmentSpec.envVars || key in storage) {
        throw new Error(`Environment variable ${key} conflicts with federated credential settings for ${service}.`);
      }
    }
    const aliases = environmentSpec.services[service]!.databaseEnvAliases;
    const env = { ...Object.fromEntries(Object.entries(environmentSpec.envVars).filter(([key]) => !isBuildTokenKey(key))), ...storage, ...federatedEnv };
    return { env, ...(aliases && { databaseEnvAliases: aliases }) };
  };
  const point = environmentSpec.database?.restoreCopy;
  const saved = point && awsBinding(context.environment).database;
  if (point && (!saved || saved.clusterArn !== context.shared.clusterArn || saved.name !== context.database.name
    || saved.accountId !== context.connection.accountId || saved.region !== context.connection.region)) {
    throw new HvError('VALIDATION', 'Restoring a database requires its existing Aurora cluster and database binding in this AWS account and region.');
  }
  return {
    accountId: context.connection.accountId, region: context.connection.region, prefix: context.prefix,
    ...(monitorsEnvironment(environmentSpec) ? { nativeMonitoring: true } : {}),
    ...(engineCiIntent(spec, environmentName) ? { ci: engineCiIntent(spec, environmentName) } : {}),
    ...(environmentSpec.spendWarning ? { spendWarning: environmentSpec.spendWarning } : {}),
    environmentId: context.environment.id, parameterPath: context.parameterPath,
    ...(point && saved ? { recoveryCopy: { point, database: saved.name, source: saved.clusterArn, environmentTag: context.shared.state.environmentId } } : {}),
    ...(environmentSpec.database ? { database: { clusterArn: context.shared.clusterArn, name: context.database.name,
      ...(context.shared.placement === 'dedicated' && { dedicated: true }) } } : {}),
    storage: Object.entries(environmentSpec.storage ?? {}).sort(([a], [b]) => a.localeCompare(b)).map(([name, storage]) => ({
      name, bucket: bucketName(name), ...(storage.versioning ? { versioning: true } : {}), ...(storage.browserUploads ? { browserUploads: true } : {}),
      ...(storage.autoTiering ? { autoTiering: true } : {}),
    })),
    webCommands: services.some(([, service]) => usesAwsWebCommand(service)),
    services: withImage.filter(([, service]) => (service.workloadKind ?? 'web') === 'web').map(([logicalName, service]) => ({
      logicalName, resourceName: name(logicalName), initialImageUri: running[logicalName] ?? (service.startCommand && webImageUri ? webImageUri : imageUri!), public: service.public ?? true,
      ...(webImageUri && service.startCommand ? { command: ['sh', '-c', service.startCommand] } : {}),
      ...workloadEnv(logicalName), ...(service.healthCheckPath ? { healthCheckPath: service.healthCheckPath } : {}),
      ...(service.minInstances !== undefined ? { minInstances: service.minInstances } : {}),
      ...(service.maxInstances !== undefined ? { maxInstances: service.maxInstances } : {}),
    })),
    workers: withImage.filter(([, service]) => service.workloadKind === 'worker').map(([logicalName, service]) => {
      const queueOnDemand = isQueueOnDemandWorker(service);
      return {
        ...(service.workerPaused ? { paused: true } : {}),
        ...(service.minInstances !== undefined && !service.workerPaused && !service.onDemand && !queueOnDemand ? { minInstances: service.minInstances } : {}),
        logicalName, resourceName: name(logicalName), initialImageUri: running[logicalName] ?? imageUri!, ...workloadEnv(logicalName),
        ...(queueOnDemand ? { queueOnDemand: true, ...(service.startCommand ? { startCommand: service.startCommand } : {}) }
          : service.startCommand ? { command: ['sh', '-c', service.startCommand] } : {}),
        ...(service.onDemand ? { pendingWorkQuery: service.onDemand.pendingWorkQuery, ...(service.onDemand.nextWorkAtQuery ? { nextWorkAtQuery: service.onDemand.nextWorkAtQuery } : {}) } : {}),
      };
    }),
    ...(() => {
      const hasQueueWorker = withImage.some(([, service]) => isQueueOnDemandWorker(service));
      const dbSettings = environmentSpec.database
        ? (context.shared.placement === 'dedicated'
          ? { ...dedicatedAuroraDefaults, ...awsDatabaseServerSettings(environmentSpec) }
          : { ...sharedDatabaseServerDefaults.aws, ...spec.databaseServers?.aws })
        : undefined;
      const boundServices = (context.environment.platformBindings as { services?: Record<string, { workloadKind?: string; resourceType?: string }> } | undefined)?.services ?? {};
      const retainedQueueWorkers = Object.entries(boundServices)
        .filter(([logicalName, bound]) => bound.workloadKind === 'worker' && bound.resourceType === 'ecs-task'
          && (!environmentSpec.services[logicalName] || !isQueueOnDemandWorker(environmentSpec.services[logicalName]!)))
        .map(([logicalName]) => logicalName);
      return {
        ...(hasQueueWorker && dbSettings && dbSettings.minCapacity === 0 ? { auroraAutoPauses: true } : {}),
        ...(retainedQueueWorkers.length ? { retainedQueueWorkers } : {}),
      };
    })(),
    jobs: withImage.filter(([, service]) => service.workloadKind === 'cron').map(([logicalName, service]) => ({
      logicalName, resourceName: name(logicalName), initialImageUri: running[logicalName] ?? imageUri!, ...workloadEnv(logicalName),
      schedule: service.cronSchedule!, timeZone: service.timeZone ?? 'UTC', ...(service.startCommand ? { command: ['sh', '-c', service.startCommand] } : {}),
    })),
    secretKeys: extra.secretKeys.filter((key) => !isBuildTokenKey(key)),
    ...(awsSecretScopes(spec, environmentName) ? { secretScopes: awsSecretScopes(spec, environmentName) } : {}),
    ...(federatedAwsOutboundAudiences(spec, environmentName) ? { outboundWebIdentity: federatedAwsOutboundAudiences(spec, environmentName)! } : {}),
    ...(extra.secretKeys.find((key) => isBuildTokenKey(key) && engineOutsideKeys(spec, environmentName).includes(key)) ? { packageTokenKey: extra.secretKeys.find((key) => isBuildTokenKey(key) && engineOutsideKeys(spec, environmentName).includes(key))! } : {}),
  };
}

/** AWS Parameter Store as an environment's secret store. */
function awsKeyRetirement(ctx: CommandContext, context: AwsEngineContext, spec: ProjectSpec) {
  const access = awsAccess(context);
  const { accountId, region } = context.connection;
  const name = (key: string) => context.parameterPath + key;
  return {
    scope: { accountId }, owned: managedRuntimeKeys(ctx, context.environment, spec, { accountId, region, prefix: context.prefix }),
    destination: (key: string) => `arn:aws:ssm:${region}:${accountId}:parameter${name(key)}`,
    inspect: (key: string) => parameterGeneration(access, accountId, name(key)),
    remove: (key: string) => deleteRuntimeParameter(access, name(key)),
  };
}

export async function awsSecretStore(ctx: CommandContext, project: Project, environmentName: string, spec?: ProjectSpec): Promise<EngineSecretStore | { blocked: string }> {
  const context = await resolveAwsEngineContext(ctx, project, environmentName, spec);
  if ('blocked' in context) return context;
  const access = awsAccess(context);
  return withRuntimeInspection({
    name: 'AWS Parameter Store',
    observe: async (key) => parameterExists(access, `${context.parameterPath}${key}`),
    read: async (key) => readParameter(access, `${context.parameterPath}${key}`),
    write: async (key, value) => {
      try {
        await putParameter(access, `${context.parameterPath}${key}`, value);
        return undefined;
      } catch (error) {
        return `Parameter Store did not accept ${key} (${error instanceof Error ? error.name : 'error'}).`;
      }
    },
  }, key => `arn:aws:ssm:${context.connection.region}:${context.connection.accountId}:parameter${context.parameterPath}${key}`);
}

/** A saved tenant remains a member even if its database declaration was removed from Git. */
function awsAppDatabaseEnvironments(ctx: CommandContext, project: Project, spec: ProjectSpec): string[] {
  const records = new Map(ctx.repos.environments.findByProjectId(project.id).map(record => [record.name, awsBinding(record)]));
  const members = new Set<string>();
  for (const [name, binding] of records) {
    if (!binding.tornDownAt && boundDatabasePlacement('aws', binding) === 'app') members.add(name);
  }
  for (const [name, env] of Object.entries(spec.environments)) {
    if (env.hosting.provider === 'aws' && env.database && effectiveDatabasePlacement(env, records.get(name)) === 'app') members.add(name);
  }
  return [...members].sort();
}

/** Resolve one Aurora version and scaling policy for the server being planned. */
async function awsSharedInputFor(context: AwsEngineContext, spec: ProjectSpec, environments: string[]): Promise<AwsSharedInput | { blocked: string[] }> {
  const majors = [...new Set(environments.map((name) => spec.environments[name]?.database?.version ?? unrecordedAwsAzureMajor))];
  if (majors.length > 1) return { blocked: [`Environments on the app Aurora cluster must use the same Postgres version (${environments.join(', ')} use ${majors.join(' and ')}).${unrecordedVersionNote(environments.flatMap((name) => spec.environments[name]?.database ? [[name, spec.environments[name]!.database!.version] as [string, number | undefined]] : []))}`] };
  const major = majors[0]!;
  const engineVersion = await newestAuroraVersion(awsAccess(context), major).catch(() => undefined);
  if (!engineVersion) return { blocked: [`AWS does not offer Aurora PostgreSQL ${major} in ${context.connection.region}, or the versions could not be read.`] };
  // Only a confirmed default of 1 skips the explicit setting; unknown keeps it (TLS stays required either way).
  const tlsDefault = await tlsRequiredByDefault(awsAccess(context), engineVersion.split('.')[0]!).catch(() => undefined);
  const settings = context.shared.placement === 'dedicated'
    ? { ...dedicatedAuroraDefaults, ...awsDatabaseServerSettings(spec.environments[context.environment.name]!) } : spec.databaseServers?.aws;
  const resilience = context.shared.placement === 'dedicated'
    ? spec.environments[context.environment.name]?.database?.resilience
    : undefined;
  return { accountId: context.connection.accountId, region: context.connection.region, prefix: context.shared.prefix, environmentId: context.shared.state.environmentId,
    placement: context.shared.placement, database: {
      ...sharedDatabaseServerDefaults.aws, ...settings, engineVersion,
      ...(tlsDefault ? { tlsRequiredByDefault: true } : {}),
      ...(resilience?.availability ? { availability: resilience.availability } : {}),
    } };
}

/** The engine configuration for an environment as it stands: what plans compare against and teardown destroys. */
async function awsEngineConfigurationFor(context: AwsEngineContext, spec: ProjectSpec, environmentName: string, ownedSecretKeys: string[],
  scope: { ctx: CommandContext; project: Project; teardown?: boolean }, image?: string, webImage?: string, runningImages?: Record<string, string>) {
  const environmentSpec = spec.environments[environmentName]!;
  const binding = awsBinding(context.environment);
  // The login is created in the same apply, before anything starts, so workloads are wired to DATABASE_URL from the start.
  const secretKeys = [...ownedSecretKeys, ...(environmentSpec.database ? [ENGINE_DATABASE_URL_KEY] : [])];
  const input = buildAwsEngineInput(spec, environmentName, context, { secretKeys, image, webImage, runningImages });
  const routes = awsDomainRoutes(environmentSpec, binding, context.prefix);
  if ('blocked' in routes) return { blocked: [routes.blocked] };
  const observedRoutes = await observeAwsDomainRoutes(context, routes, scope.teardown);
  if ('blocked' in observedRoutes) return { blocked: [observedRoutes.blocked] };
  const domainReviews: AwsDomainReview[] = [];
  const forgetDomains: PlanAction[] = [];
  for (const route of routes) {
    const observed = observedRoutes.domains.get(route.intent.domain)!;
    const removing = route.retire || scope.teardown;
    const review: AwsDomainReview = { ...route, intent: observed.input, identity: observed.observation.identity };
    if (removing && observed.hasDistribution && !observed.delivery) return { blocked: ['Wait for the existing CloudFront deployment to finish before retiring ' + route.intent.domain + '.'] };
    if (removing ? observed.hasDistribution : observed.input.origin && !observed.hasDistribution) {
      const traffic = await reviewAwsAliasTraffic(scope.ctx, scope.project, route.dns, route.intent.domain, removing ? observed.delivery : undefined);
      if ('blocked' in traffic) return { blocked: [traffic.blocked] };
      review.aliasTraffic = traffic;
    }
    domainReviews.push(review);
    if (route.retire && !scope.teardown && !observed.hasCertificate && !observed.hasDistribution) {
      forgetDomains.push({ id: 'aws-domain-forget:' + route.intent.domain, type: 'update', verified: true, requiresConfirm: true,
        resource: { provider: 'aws', kind: 'domain', name: route.intent.domain },
        metadata: { operation: 'awsDomainForget', accountId: context.connection.accountId },
        reason: 'Release the saved AWS hostname binding after verifying that its certificate and CloudFront alias are absent.' });
    }
    if (!route.retire) (input.customDomains ??= []).push(observed.input);
  }
  if (input.spendWarning) {
    const { awsBudgetAccountScope } = await import('../adapters/providers/aws/aws-environment-spend.js');
    const budgetScope = await awsBudgetAccountScope(context.connection.accountId, context.credentials);
    // Removing an environment deletes its warning whatever the account's place in the organization, so a failed read must not hold the removal.
    if (budgetScope === 'unknown' && !scope.teardown) return { blocked: ['The AWS connection could not verify the budget account scope. Review AWS monthly warning access including Organizations read access.'] };
    input.payerBudget = budgetScope === 'payer';
  }
  input.retireSpendWarning = !input.spendWarning && new ProjectSpecRepository().hadSpendWarning(context.environment.projectId, environmentName, 'aws');
  const configuration = awsEngineBackend.buildConfiguration(input);
  for (const review of domainReviews.filter(route => route.retire)) {
    // Include reviewed deletion addresses without declaring the retired resources.
    const retiring = { files: {}, resources: {} };
    addAwsCustomDomain(retiring, review.intent);
    Object.assign(configuration.resources, retiring.resources);
  }
  const domainObservations = Object.fromEntries([...observedRoutes.domains].map(([domain, observed]) => [domain, observed.observation]));
  return { binding, input, domainReviews, forgetDomains, domainObservations, configuration, buildConfiguration: buildAwsBuildConfiguration(input) };
}

/**
 * Plans removing an AWS environment completely: OpenTofu destroys everything it
 * created, after Hypervibe empties the storage buckets (deleting their files is
 * confirmed separately). Then Hypervibe removes what it created outside OpenTofu:
 * the environment's Parameter Store settings, task revisions registered by
 * releases and the build log group. The database keeps a final snapshot.
 */
export async function planAwsTeardown(ctx: CommandContext, params: {
  project: Project; spec: ProjectSpec; specRevision: number; environmentName: string;
  /** Also delete the database's final snapshot, so nothing of the environment remains. */
  deleteFinalSnapshot?: boolean;
}): Promise<InfrastructurePlanResult | { blocked: string[] }> {
  const { project, spec, environmentName } = params;
  const blocker = teardownSpecBlocker(params);
  if (blocker) return { blocked: [blocker] };
  const dns = await planCloudDomainRemoval(ctx, params, true);
  if (dns) return dns;
  const existing = ctx.repos.environments.findByProjectAndName(project.id, environmentName);
  const tornDown = existing ? awsBinding(existing) : {};
  if (!spec.environments[environmentName]) {
    // Already torn down: only its final snapshot can remain.
    if (!tornDown.tornDownAt) return { blocked: [`${environmentName} is not an environment in the spec.`] };
    if (!tornDown.finalSnapshot) return { blocked: [`${environmentName} was torn down and has no final database snapshot to remove.`] };
    if (!params.deleteFinalSnapshot) return { blocked: [`${environmentName} was torn down; only its final database snapshot (${tornDown.finalSnapshot.identifier}) remains. Plan again with deleteFinalSnapshot=true to delete it.`] };
  }
  if (spec.environments[environmentName] && !spec.environments[environmentName]!.database &&
      (tornDown.databasePlacement || tornDown.database || tornDown.databaseLoginAt || tornDown.sharedDatabase)) {
    return { blocked: ['Restore the recorded Aurora database declaration before planning teardown so the plan includes its data and final snapshot policy.'] };
  }
  const context = await resolveAwsEngineContext(ctx, project, environmentName, spec, undefined, { teardown: true });
  if ('blocked' in context) return { blocked: [context.blocked] };
  const access = await awsAccessCurrent(context.credentials, context.connection.accountId, false, false, Boolean(spec.environments[environmentName] && environmentDomains(spec.environments[environmentName]!).length || tornDown.customDomain || tornDown.customDomains?.length));
  if (access === 'outdated') return { blocked: ['This version of Hypervibe needs a small update to its AWS access (one sign-in, then approve on the page): run hv_connections provider="aws" action="connect".'] };
  if (typeof access === 'object') return { blocked: [access.unknown] };
  const snapshotAction = (identifier: string, dependsOn: string[]): PlanAction => ({
    id: 'database-snapshot:final', type: 'destroy', verified: true, dataBearing: true, requiresConfirm: true,
    resource: { kind: 'database', name: identifier, provider: 'aws' },
    reason: `Hypervibe will permanently delete the final database snapshot ${identifier}; the database can no longer be restored.`,
    ...(dependsOn.length ? { dependsOn } : {}),
    metadata: { operation: AWS_SNAPSHOT_DELETE_OPERATION, accountId: context.connection.accountId, identifier },
  });
  const record = (actions: PlanAction[], warnings: string[], engine: Record<string, unknown>) => recordEnginePlan({
    projectId: project.id, environmentId: context.environment.id, environmentName, specRevision: params.specRevision, actions, warnings, confirm: 'all',
    engine: { state: context.state, teardown: true, aws: { accountId: context.connection.accountId, region: context.connection.region, prefix: context.prefix }, ...engine },
  });
  if (!spec.environments[environmentName]) {
    return record([snapshotAction(tornDown.finalSnapshot!.identifier, [])], ['Deleting the snapshot cannot be undone.'], { planId: `snapshot-${crypto.randomUUID()}` });
  }
  const imported = engineOutsideKeys(spec, environmentName, (context.environment.platformBindings as { engine?: { importedSecrets?: string[] } }).engine?.importedSecrets);
  const built = await awsEngineConfigurationFor(context, spec, environmentName, [...engineSecretKeys(spec, environmentName), ...imported], { ctx, project, teardown: true });
  if ('blocked' in built) return { blocked: built.blocked! };
  // A retained tenant counts even if it was removed from the current spec.
  const ownCluster = hasDedicatedAwsCluster(context.environment.platformBindings);
  const usesClusterPartition = Boolean(spec.environments[environmentName]!.database) && !ownCluster;
  const removeCluster = usesClusterPartition && (context.shared.placement === 'dedicated' ||
    awsAppDatabaseEnvironments(ctx, project, spec).every(name => name === environmentName));
  const clusterAction = context.shared.placement === 'dedicated' ? 'database:cluster' : 'shared:database';
  const engine = await openTofuEngine();
  if ('blocked' in engine) return { blocked: [engine.blocked], ...(engine.diagnostic ? { diagnostics: [engine.diagnostic] } : {}) };
  const planId = crypto.randomUUID();
  const planned = await engine.plan({ backend: awsEngineBackend, configuration: built.configuration, auth: context.auth, state: context.state, planId, destroy: true });
  if (!planned.ok) return { blocked: [redactEngineOutput(planned.error, context.auth.redact)], ...(planned.diagnostic ? { diagnostics: [planned.diagnostic] } : {}) };
  if (planned.blockers.length) return { blocked: planned.blockers };
  for (const review of built.domainReviews) describeAwsAliasChange(planned.actions, review);
  const buildPlanId = crypto.randomUUID();
  const buildPlanned = await engine.plan({ backend: awsEngineBackend, configuration: built.buildConfiguration, auth: context.auth, state: context.buildState, planId: buildPlanId, destroy: true });
  if (!buildPlanned.ok) return { blocked: [redactEngineOutput(buildPlanned.error, context.auth.redact)], ...(buildPlanned.diagnostic ? { diagnostics: [buildPlanned.diagnostic] } : {}) };
  if (buildPlanned.blockers.length) return { blocked: buildPlanned.blockers };
  let sharedPlanned: Awaited<ReturnType<typeof engine.plan>> | undefined;
  const sharedPlanId = crypto.randomUUID();
  if (removeCluster) {
    const sharedInput = await awsSharedInputFor(context, spec, [environmentName]);
    if ('blocked' in sharedInput) return sharedInput;
    sharedPlanned = await engine.plan({ backend: awsEngineBackend, configuration: buildAwsSharedConfiguration(sharedInput), auth: context.auth, state: context.shared.state, planId: sharedPlanId, destroy: true });
    if (!sharedPlanned.ok) return { blocked: [redactEngineOutput(sharedPlanned.error, context.auth.redact)], ...(sharedPlanned.diagnostic ? { diagnostics: [sharedPlanned.diagnostic] } : {}) };
    if (sharedPlanned.blockers.length) return { blocked: sharedPlanned.blockers };
  }

  const accountId = context.connection.accountId;
  const destroying = planned.actions.filter((action) => action.type !== 'noop');
  const emptyActions: PlanAction[] = (built.input.storage ?? [])
    .filter((bucket) => destroying.some((action) => action.id === `storage:${bucket.name}`))
    .map((bucket) => ({
      id: `storage-empty:${bucket.name}`, type: 'destroy', verified: true, dataBearing: true, requiresConfirm: true,
      resource: { kind: 'storage', name: bucket.name, provider: 'aws' },
      reason: `Hypervibe will permanently delete every file in ${bucket.bucket} so the bucket can be removed.`,
      metadata: { operation: AWS_BUCKET_EMPTY_OPERATION, accountId, bucket: bucket.bucket },
    }));
  const environmentActions = destroying.map((action) => action.id.startsWith('storage:') && emptyActions.some((empty) => empty.id === `storage-empty:${action.resource.name}`)
    ? { ...action, dependsOn: [...(action.dependsOn ?? []), `storage-empty:${action.resource.name}`] } : action);
  // The registry and build project go after the workloads that pull from it.
  const buildActions = buildPlanned.actions.filter((action) => action.type !== 'noop')
    .map((action) => environmentActions.length ? { ...action, dependsOn: [...new Set([...(action.dependsOn ?? []), ...environmentActions.map((entry) => entry.id)])] } : action);
  const afterEnvironment = (action: PlanAction): PlanAction => environmentActions.length ? { ...action, dependsOn: [...new Set([...(action.dependsOn ?? []), ...environmentActions.map((entry) => entry.id)])] } : action;
  const sharedActions = sharedPlanned?.ok ? sharedPlanned.actions.filter((action) => action.type !== 'noop').map(afterEnvironment) : [];
  const dropActions: PlanAction[] = usesClusterPartition && !removeCluster ? [afterEnvironment({
    id: 'database:postgres', type: 'destroy', verified: true, dataBearing: true, requiresConfirm: true,
    resource: { kind: 'database', name: context.database.name, provider: 'aws' },
    reason: `Hypervibe will permanently drop database ${context.database.name} and its logins from the app cluster. Other environments keep their databases.`,
    metadata: { operation: AWS_DATABASE_DROP_OPERATION, accountId, clusterIdentifier: context.shared.clusterIdentifier, database: context.database },
  })] : [];
  const finalSnapshotName = `${context.shared.prefix}-postgres-final`;
  // Destroying the cluster takes a final snapshot under a fixed name, which fails while an earlier teardown's snapshot holds it.
  const previousSnapshot: PlanAction[] = [];
  if (sharedActions.some((action) => action.id === clusterAction)) {
    const existing = await clusterSnapshotState(awsAccess(context), finalSnapshotName);
    if (existing.state === 'unknown') return { blocked: [`Hypervibe could not check whether an earlier final snapshot ${finalSnapshotName} exists: ${redactEngineOutput(existing.error, context.auth.redact)}. Plan the teardown again.`] };
    if (existing.state === 'present') {
      previousSnapshot.push({
        ...snapshotAction(finalSnapshotName, environmentActions.map((action) => action.id)), id: 'database-snapshot:previous',
        reason: `An earlier teardown's final snapshot ${finalSnapshotName}${existing.createdAt ? ` (taken ${existing.createdAt.slice(0, 10)})` : ''} holds the name this teardown's snapshot needs, and AWS cannot rename snapshots. Hypervibe will permanently delete it first; its data can no longer be restored.`,
      });
      for (let i = 0; i < sharedActions.length; i += 1) sharedActions[i] = { ...sharedActions[i]!, dependsOn: [...new Set([...(sharedActions[i]!.dependsOn ?? []), 'database-snapshot:previous'])] };
    }
  }
  const engineActions = [...environmentActions, ...buildActions, ...dropActions, ...sharedActions];
  // Private web services are ordinary ECS services with their own task family; AWS owns a public web service's.
  const families = [...(built.input.workers ?? []), ...(built.input.jobs ?? []), ...(built.input.services ?? []).filter((service) => !service.public)].map((task) => task.resourceName);
  const cleanup: PlanAction = {
    id: 'cleanup:leftovers', type: 'destroy', verified: true, requiresConfirm: true,
    resource: { kind: 'secret', name: 'environment leftovers', provider: 'aws' },
    reason: `Hypervibe will delete this environment's settings in Parameter Store (${context.parameterPath}), the task revisions its releases registered and its build logs. It then removes the environment from the spec. Its release workflow file, if Hypervibe wrote one, is deleted from this repository.`,
    ...(engineActions.length ? { dependsOn: engineActions.map((action) => action.id) } : {}),
    metadata: { operation: AWS_TEARDOWN_CLEANUP_OPERATION, accountId, parameterPath: context.parameterPath, families, logGroups: [`/hypervibe/${context.prefix}/builds`],
      ...(sharedActions.some(action => action.id === clusterAction) && !params.deleteFinalSnapshot ? { finalSnapshot: `${context.shared.prefix}-postgres-final` } : {}) },
  };
  const destroysDatabase = sharedActions.some((action) => action.id === clusterAction);
  const snapshot = destroysDatabase && params.deleteFinalSnapshot ? [snapshotAction(finalSnapshotName, [clusterAction])] : [];
  if (snapshot.length) cleanup.dependsOn = [...(cleanup.dependsOn ?? []), snapshot[0]!.id];
  const actions = [...emptyActions, ...previousSnapshot, ...engineActions, ...snapshot, cleanup];
  const warnings = [
    `Removes AWS environment ${environmentName} in ${context.connection.region} (account ${accountId}). This cannot be undone.`,
    ...retainedFileBackupWarning(context.state, spec.environments[environmentName]!),
    ...(destroysDatabase ? [snapshot.length
      ? 'The database\'s final snapshot is deleted too, so its data cannot be restored.'
      : `This environment is the only tenant of the Aurora cluster being removed. It keeps a final snapshot (${context.shared.prefix}-postgres-final) so its data can be restored; it costs a few cents per GB each month. Plan with deleteFinalSnapshot=true to remove it as well.`] : []),
    ...(dropActions.length ? [`${environmentName}'s database is dropped with no snapshot; the shared cluster's backups can restore the whole cluster to a point in the last day.`] : []),
    `Hypervibe's access to this account stays, for other environments of ${project.name}. Once no environments remain in AWS account ${accountId}, remove Hypervibe's setup with ${removeProjectCall({ provider: 'aws', projectName: project.name, awsAccountId: accountId })}.`,
  ];
  return record(actions, warnings, { planId, domainReviews: built.domainReviews, build: { planId: buildPlanId, state: context.buildState }, ...(sharedActions.length ? { shared: { planId: sharedPlanId, state: context.shared.state } } : {}) });
}

export async function planAwsInfrastructureEngine(ctx: CommandContext, params: {
  project: Project; spec: ProjectSpec; specRevision: number; environmentName: string;
}): Promise<InfrastructurePlanResult | { blocked: string[]; missingOutsideKeys?: string[] }> {
  const { project, spec, environmentName } = params;
  const environmentSpec = spec.environments[environmentName]!;
  const existing = ctx.repos.environments.findByProjectAndName(project.id, environmentName);
  const placement = reviewSharedDatabasePlacements(ctx, params);
  const legacy = existing && awsLegacyNames(existing, awsStateExists(project.id, existing.id));
  const prefix = awsPrefix(project.name, environmentName, Boolean(legacy));
  const problems = [...awsEngineProblems(spec, environmentName, existing ? awsBinding(existing) : undefined, prefix), ...placement.blocked];
  if (problems.length) return { blocked: problems };
  const context = await resolveAwsEngineContext(ctx, project, environmentName, spec);
  if ('blocked' in context) return { blocked: [context.blocked] };
  const setup = await awsAccessCurrent(
    context.credentials,
    context.connection.accountId,
    false,
    Boolean(environmentSpec.spendWarning),
    Boolean(environmentDomains(environmentSpec).length || awsBinding(context.environment).customDomain || awsBinding(context.environment).customDomains?.length),
    Boolean(federatedAwsOutboundAudiences(spec, environmentName)),
  );
  if (setup === 'outdated') {
    return { blocked: ['This version of Hypervibe needs a small update to its AWS access (one sign-in, then approve on the page): run hv_connections provider="aws" action="connect".'] };
  }
  if (typeof setup === 'object') return { blocked: [setup.unknown] };

  const aliasReview = databaseAliasImportReview(context.environment, environmentSpec, { accountId: context.connection.accountId });
  // Hypervibe-owned generated secrets, observed in Parameter Store (present, absent or unknown).
  const access = awsAccess(context);
  const generated = engineSecretKeys(spec, environmentName);
  // Outside keys (declared in the spec or copied by a migration) must have a value; Hypervibe never invents them.
  const imported = engineOutsideKeys(spec, environmentName, aliasReview.imported);
  const retirement = awsKeyRetirement(ctx, context, spec);
  const reused = retainedAliasConflict(aliasReview.databaseAliasImports, [...generated, ...imported, ...retirement.owned, ...(environmentSpec.database ? [ENGINE_DATABASE_URL_KEY] : [])]);
  if (reused) return { blocked: [reused] };
  const secrets = await planEngineSecrets({
    recaptcha: spec.environments[environmentName]?.recaptcha,
    turnstile: spec.environments[environmentName]?.turnstile,
    spec,
    storeName: 'AWS Parameter Store',
    retirement,
    importedSecrets: aliasReview.imported,
    cloudContext: {
      hostingProvider: 'aws',
      awsRoleArn: `arn:aws:iam::${context.connection.accountId}:role/hypervibe/app/${context.prefix}-runtime`,
    },
    environmentName, generated, outside: imported, optional: optionalOutsideKeys(spec, environmentName),
    observe: (key) => parameterExists(access, `${context.parameterPath}${key}`),
    action: (key, stored) => {
      const name = `${context.parameterPath}${key}`;
      return {
        id: `secret:${key}`, type: stored ? 'noop' : 'create', verified: true,
        resource: { kind: 'secret', name: key, provider: 'aws' },
        reason: stored ? `Secret ${key} is stored in Parameter Store.` : `Hypervibe will generate ${key} and store it in Parameter Store (${name}).`,
        metadata: { operation: AWS_PARAMETER_OPERATION, accountId: context.connection.accountId, name, ...(stored ? {} : { generatesSecret: true }) },
      };
    },
  });
  if ('blocked' in secrets) return secrets;
  const secretActions = secrets.actions;

  // Without the image the workloads run, a plan would leave them out or rebuild them from this checkout. Unknown is not absent.
  if (context.imageRecordUnknown) return { blocked: [context.imageRecordUnknown] };
  // The first image is built in this apply from the local commit, so the workloads are created in the same reviewed plan.
  const workloads = Object.keys(environmentSpec.services).length;
  const previous = awsBinding(context.environment);
  const needsWebImage = Object.values(environmentSpec.services).some(usesAwsWebCommand);
  const upgrade = previous.imageUri && !previous.webImageUri && needsWebImage;
  const defaults = Object.entries(environmentSpec.services).filter(([, service]) => (service.workloadKind ?? 'web') === 'web' && !service.startCommand).map(([name]) => name);
  const commit = (!previous.imageUri || upgrade) && workloads ? localCommit(project) : undefined;
  if (upgrade && !commit) return { blocked: ['Run the plan in the local repository to build an image that supports per-service web commands.'] };
  if (commit && defaults.length && !committedDockerfile(commit)) return { blocked: [awsRequiredDockerfile(Object.values(environmentSpec.services))!] };
  const registry = awsRegistryUrl({ ...context.connection, prefix: context.prefix });
  const firstImage = commit ? `${registry}:${awsImageTag(commit.commitSha)}` : undefined;
  const webImage = commit && needsWebImage ? `${registry}:${awsImageTag(commit.commitSha, true)}` : undefined;
  // Existing tasks keep the image AWS says they have. Only a task that does not exist yet starts from the recorded image.
  const tasks = Object.entries(environmentSpec.services).filter(([, service]) => service.workloadKind === 'worker' || service.workloadKind === 'cron' || service.public === false).map(([name]) => name);
  let runningImages: Record<string, string> | undefined;
  if (tasks.length && previous.imageUri && !commit) {
    const read = await awsLatestTaskImages({ region: context.connection.region, credentials: context.credentials }, tasks.map(name => awsResourceName(context.prefix, name)));
    if ('unknown' in read) return { blocked: [read.unknown] };
    runningImages = Object.fromEntries(tasks.flatMap(name => { const image = read.images[awsResourceName(context.prefix, name)]; return image ? [[name, image]] : []; }));
  }
  // An optional key without a value is left out, so no workload references a parameter that does not exist.
  const built = await awsEngineConfigurationFor(context, spec, environmentName, [...generated, ...imported.filter((key) => !secrets.unset?.includes(key))], { ctx, project }, firstImage, webImage, runningImages);
  if ('blocked' in built) return { blocked: built.blocked! };
  const { binding, input, configuration } = built;
  if (environmentSpec.database && hasDedicatedAwsCluster(context.environment.platformBindings)) {
    return { blocked: [`${environmentName} uses an older dedicated cluster managed in its workload state. Hypervibe cannot change its placement or reconfigure it through the current Aurora planner. Its existing data stays in place.`] };
  }

  const engine = await openTofuEngine();
  if ('blocked' in engine) return { blocked: [engine.blocked], ...(engine.diagnostic ? { diagnostics: [engine.diagnostic] } : {}) };
  // The database server is planned independently of the workloads and image build.
  const sharedPlanId = crypto.randomUUID();
  let sharedActions: PlanAction[] = [];
  if (environmentSpec.database) {
    const tenants = context.shared.placement === 'dedicated' ? [environmentName] : awsAppDatabaseEnvironments(ctx, project, spec);
    const sharedInput = await awsSharedInputFor(context, spec, tenants);
    if ('blocked' in sharedInput) return sharedInput;
    const sharedPlanned = await engine.plan({ backend: awsEngineBackend, configuration: buildAwsSharedConfiguration(sharedInput), auth: context.auth, state: context.shared.state, planId: sharedPlanId });
    if (!sharedPlanned.ok) return { blocked: [redactEngineOutput(sharedPlanned.error, context.auth.redact)], ...(sharedPlanned.diagnostic ? { diagnostics: [sharedPlanned.diagnostic] } : {}) };
    if (sharedPlanned.blockers.length) return { blocked: sharedPlanned.blockers };
    // No default version: a cluster AWS would really create needs one recorded by every environment that will use it.
    if (sharedPlanned.actions.some((action) => actionCreates(action, 'aws_rds_cluster.postgres'))) {
      const versionProblem = newServerVersionProblem('aws', tenants.flatMap((name) => spec.environments[name]?.database ? [[name, spec.environments[name]!.database!.version] as [string, number | undefined]] : []));
      if (versionProblem) return { blocked: [versionProblem] };
    }
    // Creating the cluster takes about 10 minutes, so it runs while the image builds and the
    // environment is created; only the database login waits for it.
    sharedActions = sharedPlanned.actions.map((action) => action.type === 'noop' ? action : { ...action, background: true });
  }
  const sharedChanging = sharedActions.filter((action) => action.type !== 'noop').map((action) => action.id);
  // 1. Registry and build project (their own state, applied first).
  const buildPlanId = crypto.randomUUID();
  const buildPlanned = await engine.plan({ backend: awsEngineBackend, configuration: built.buildConfiguration, auth: context.auth, state: context.buildState, planId: buildPlanId });
  if (!buildPlanned.ok) return { blocked: [redactEngineOutput(buildPlanned.error, context.auth.redact)], ...(buildPlanned.diagnostic ? { diagnostics: [buildPlanned.diagnostic] } : {}) };
  if (buildPlanned.blockers.length) return { blocked: buildPlanned.blockers };
  const buildChanging = buildPlanned.actions.filter((action) => action.type !== 'noop').map((action) => action.id);
  // 2. The first image.
  // 3. Everything else.
  let planId = crypto.randomUUID();
  const planWorkloads = (files: typeof configuration) => engine.plan({ backend: awsEngineBackend, configuration: files, auth: context.auth, state: context.state, planId,
    retirementScope: { provider: 'aws', accountId: context.connection.accountId, region: context.connection.region, prefix: context.prefix } });
  let planned = await planWorkloads(configuration);
  if (!planned.ok) return { blocked: [redactEngineOutput(planned.error, context.auth.redact)], ...(planned.diagnostic ? { diagnostics: [planned.diagnostic] } : {}) };
  // A service that has never started has no release of its own. Created from the last release's image it cannot
  // start when its code is newer than that release, and no release is accepted while it is missing. So it is built
  // from the commit being planned. Every service that already runs keeps its image, and the release record is not changed.
  const bound = (context.environment.platformBindings.services ?? {}) as Record<string, EngineWorkloadBinding>;
  const neverStarted = (name: string) => !bound[name] || (bound[name]!.resourceType === 'ecs-express' && !bound[name]!.url);
  const starting = previous.imageUri && !commit ? planned.actions.filter(action => action.resource.kind === 'service' && action.id === 'service:' + action.resource.name
    && environmentSpec.services[action.resource.name] && (action.type === 'create' || (action.type === 'replace' && neverStarted(action.resource.name)))).map(action => action.resource.name).sort() : [];
  const checkout = previous.imageUri && !commit ? localCommit(project) : undefined;
  const releasedHere = checkout !== undefined && [awsImageTag(checkout.commitSha), awsImageTag(checkout.commitSha, true)].some(tag => previous.imageUri!.endsWith(':' + tag));
  const fresh = starting.length && checkout && !releasedHere ? checkout : undefined;
  const freshImage = fresh ? `${registry}:${awsImageTag(fresh.commitSha)}` : undefined;
  const freshWebImage = fresh && needsWebImage ? `${registry}:${awsImageTag(fresh.commitSha, true)}` : undefined;
  if (fresh) {
    if (starting.some(name => defaults.includes(name)) && !committedDockerfile(fresh)) return { blocked: [awsRequiredDockerfile(Object.values(environmentSpec.services))!] };
    const images = Object.fromEntries(starting.map(name => [name, previous.webImageUri && usesAwsWebCommand(environmentSpec.services[name]!) ? freshWebImage! : freshImage!]));
    const rebuilt = await awsEngineConfigurationFor(context, spec, environmentName, [...generated, ...imported.filter((key) => !secrets.unset?.includes(key))], { ctx, project }, undefined, undefined, { ...runningImages, ...images });
    if ('blocked' in rebuilt) return { blocked: rebuilt.blocked! };
    planId = crypto.randomUUID();
    planned = await planWorkloads(rebuilt.configuration);
    if (!planned.ok) return { blocked: [redactEngineOutput(planned.error, context.auth.redact)], ...(planned.diagnostic ? { diagnostics: [planned.diagnostic] } : {}) };
  }
  // 2. The image: the first one, or the one a service that has never started is created from.
  const building = commit ?? fresh;
  const imageActions: PlanAction[] = building ? [{
    id: 'build:image', type: 'create', verified: true, resource: { kind: 'service', name: 'image', provider: 'aws' },
    reason: fresh
      ? `Hypervibe will build commit ${fresh.commitSha.slice(0, 12)} in CodeBuild (a few cents) for ${starting.join(', ')}, which ${starting.length > 1 ? 'have' : 'has'} not started yet. Services that are already running keep their current release.`
      : `Hypervibe will build commit ${building.commitSha.slice(0, 12)} in CodeBuild (a few cents)${webImage ? ', including an image for web services with start commands' : ''}.`,
    ...(buildChanging.length ? { dependsOn: buildChanging } : {}),
    metadata: { operation: AWS_IMAGE_BUILD_OPERATION, accountId: context.connection.accountId, commitSha: building.commitSha, directory: building.directory,
      image: fresh ? freshImage : firstImage, ...((fresh ? freshWebImage : webImage) ? { webImage: fresh ? freshWebImage : webImage } : {}), ...(fresh ? { newWorkloads: starting } : {}) },
  }] : [];
  if (planned.blockers.length) {
    const bucketDeletion = planned.unmanagedDeletes.some(address => address.startsWith('aws_s3_bucket.'));
    return { blocked: [...planned.blockers, ...(bucketDeletion ? [
      'Removing or renaming an S3 bucket could remove its access protections while data or old versions remain. Restore its original storage entry to keep it protected. To retire the entire environment and its data, restore the entry and review hv_plan with scope="teardown", including its separate bucket-emptying action.',
    ] : [])] };
  }

  if (built.domainReviews.some(review => review.intent.origin && !review.retire && planned.actions.some(action =>
    action.id === 'service:' + review.intent.serviceName && (action.type === 'destroy' || action.type === 'replace')))) {
    return { blocked: ['Retire or move the custom hostname before replacing the public ECS service used by its CloudFront distribution.'] };
  }

  // Earlier bindings have no Dockerfile provenance. An unrelated/no-op plan needs no new image evidence.
  if (!commit && previous.imageUri && previous.imageHasDockerfile !== true && planned.actions.some(action =>
    ['create', 'replace', 'update'].includes(action.type) && action.resource.kind === 'service' && defaults.includes(action.resource.name))) {
    return { blocked: ['The existing image has no confirmed Dockerfile startup command for the changing web service. Release an existing workload from a commit with a Dockerfile using hv_deploy, then plan again. For a first workload, declare its startCommand in hv_spec.'] };
  }

  // The app login is created once; each on-demand worker's waker login once its secret exists.
  const wakers = (input.workers ?? []).filter((worker) => worker.pendingWorkQuery);
  const wakerSecrets = wakers.map((worker) => `hypervibe/${context.prefix}/${worker.resourceName}-waker`);
  const appLogin = Boolean(environmentSpec.database) && !binding.databaseLoginAt;
  const loginMetadata = { operation: AWS_DATABASE_LOGIN_OPERATION, accountId: context.connection.accountId, clusterIdentifier: context.shared.clusterIdentifier,
    parameter: `${context.parameterPath}${ENGINE_DATABASE_URL_KEY}`, database: context.database };
  // A new environment's login comes before anything in the environment's own plan. Containers read DATABASE_URL from
  // Parameter Store when they start, and AWS waits for the web service's containers before it reports the service created;
  // with the parameter missing they never start and the apply fails (observed live 2026-11-19).
  const appLoginActions: PlanAction[] = appLogin ? [{
    id: 'database-login:postgres', type: 'create', verified: true, resource: { kind: 'secret', name: ENGINE_DATABASE_URL_KEY, provider: 'aws' },
    reason: `Hypervibe will create ${environmentName}'s database ${context.database.name} on Aurora cluster ${context.shared.clusterIdentifier} with the app's login and store that login in Parameter Store, before any service starts.`,
    ...(sharedChanging.length ? { dependsOn: sharedChanging } : {}),
    metadata: { ...loginMetadata, appLogin: true, queryCredential: false, wakerSecrets: [] },
  }] : [];
  const prerequisites = [...aliasReview.actions, ...secretActions, ...buildPlanned.actions, ...imageActions, ...appLoginActions].filter((action) => action.type !== 'noop').map((action) => action.id);
  const engineActions = planned.actions.map((action) => (action.type === 'create' || action.type === 'update' || action.type === 'replace') && prerequisites.length
    ? { ...action, dependsOn: [...new Set([...(action.dependsOn ?? []), ...prerequisites])] } : action);
  for (const review of built.domainReviews) describeAwsAliasChange(engineActions, review);
  describeFixedWorkerCountChanges(engineActions, environmentSpec, 'aws_ecs_service.desired_count');
  describeStorageAutoTieringChanges(engineActions, environmentSpec, 'aws');
  // What the environment's own plan creates is filled in after it: the query credential and each waker's secret.
  const queryCredential = Boolean(environmentSpec.database) && (appLogin || !binding.database?.querySecretArn || engineActions.some(action => action.id === 'database-query:credential' && action.type !== 'noop'));
  const missingWakers = wakerSecrets.filter((secret) => !(binding.wakerLogins ?? []).includes(secret));
  const loginDependsOn = [
    ...appLoginActions.map((action) => action.id),
    ...sharedChanging,
    ...engineActions.filter(action => action.id === 'database-query:credential' && action.type !== 'noop').map(action => action.id),
    ...wakers.map((worker) => engineActions.find((action) => action.id === `service:${worker.logicalName}`))
      .filter((action): action is PlanAction => Boolean(action && action.type !== 'noop')).map((action) => action.id),
  ];
  const laterLoginActions: PlanAction[] = environmentSpec.database && (queryCredential || missingWakers.length) ? [{
    id: queryCredential ? 'database-login:query' : 'database-login:waker', type: 'create', verified: true, ...(queryCredential ? { requiresConfirm: true } : {}),
    resource: { kind: 'secret', name: queryCredential ? 'database query access' : 'worker waker login', provider: 'aws' },
    reason: queryCredential
      ? `Hypervibe will copy the environment application login from Parameter Store into its reviewed query credential${wakerSecrets.length ? ' and create the read-only login the worker waker counts pending work with' : ''}. The application password will not change.`
      : 'Hypervibe will create the read-only database login the worker waker counts pending work with. The app login is unchanged.',
    ...(loginDependsOn.length ? { dependsOn: [...new Set(loginDependsOn)] } : {}),
    metadata: { ...loginMetadata, appLogin: false, queryCredential, wakerSecrets },
  }] : [];
  const actions = afterWorkloads([...aliasReview.actions, ...secretActions, ...sharedActions, ...buildPlanned.actions, ...imageActions, ...appLoginActions, ...engineActions, ...built.forgetDomains, ...laterLoginActions], secrets.retirements);
  const coverageNotice = runtimeMonitoringCoverageNotice(spec, environmentName, actions);
  const warnings = [
    `AWS region ${context.connection.region}.`,
    ...residencyWarnings(spec, environmentName, context.environment),
    ...placement.warnings,
    ...continuousWorkerWarnings(environmentSpec),
    ...(coverageNotice ? [coverageNotice.text] : []),
    ...(environmentSpec.database ? [`${environmentName} gets its own database and logins on ${context.shared.placement === 'app' ? "the app's shared" : 'its dedicated'} Aurora cluster (${context.shared.clusterIdentifier}).`] : []),
    ...(environmentSpec.database?.automatedBackups ? ['Aurora automatically backs up the whole cluster. A new cluster starts with one day of retention. An existing cluster keeps its retention window.'] : []),
    ...newWorkloadImageNote(actions, Object.keys(environmentSpec.services), { released: Boolean(previous.imageUri) && !commit, fromThisCommit: releasedHere || Boolean(fresh) }),
    ...(!binding.imageUri && !commit && workloads ? ['Hypervibe could not find this project\'s local repository, so the services are created after the first image build: run hv_deploy after this apply, then plan again.'] : []),
  ];
  const result = recordEnginePlan({ projectId: project.id, environmentId: context.environment.id, environmentName, specRevision: params.specRevision, actions, warnings,
    ...(coverageNotice ? { reviewNotices: [coverageNotice] } : {}),
    engine: { planId, ...(aliasReview.databaseAliasImports && { databaseAliasImports: aliasReview.databaseAliasImports }), domainReviews: built.domainReviews, state: context.state, build: { planId: buildPlanId, state: context.buildState }, ...(sharedActions.length ? { shared: { planId: sharedPlanId, state: context.shared.state } } : {}), aws: { accountId: context.connection.accountId, region: context.connection.region, prefix: context.prefix } } });
  return built.domainReviews.length ? { ...result, domainObservations: built.domainObservations } : result;
}

export async function applyAwsInfrastructureEngine(ctx: CommandContext, params: ReviewedEngineApply): Promise<EngineApplyOutcome> {
  const executor = new ConvergeExecutor();
  const document = params.document as PlanRunDocument & { engine: { teardown?: boolean; databaseAliasImports?: string[]; domainReviews?: AwsDomainReview[]; domainReview?: AwsDomainReview; planId: string; state: EngineStateIdentity; build?: { planId: string; state: EngineStateIdentity }; shared?: { planId: string; state: EngineStateIdentity }; aws: { accountId: string; region: string; prefix: string } } };
  const environmentName = document.environmentName;
  const reviewed = document.engine;
  const teardown = reviewed.teardown === true;
  const snapshotOnly = teardown && !params.spec.environments[environmentName];
  const context = await resolveAwsEngineContext(ctx, params.project, environmentName, params.spec, undefined, { teardown });
  if ('blocked' in context) return { kind: 'blocked', reason: context.blocked };
  if (reviewed.state.environmentId !== context.environment.id || (reviewed.build && JSON.stringify(reviewed.build.state) !== JSON.stringify(context.buildState))
    || (reviewed.shared && JSON.stringify(reviewed.shared.state) !== JSON.stringify(context.shared.state))
    || reviewed.aws.accountId !== context.connection.accountId
    || reviewed.aws.region !== context.connection.region || reviewed.aws.prefix !== context.prefix) {
    return { kind: 'blocked', reason: 'The reviewed plan targets a different AWS account, region or environment. Re-run hv_plan.' };
  }
  if (!teardown && !reviewedDatabaseAliasesMatch(context.environment, params.spec.environments[environmentName]!, reviewed.databaseAliasImports, document.actions)) {
    return { kind: 'blocked', reason: 'Run hv_plan again to review the current target database aliases.' };
  }
  const changedKey = await preflightKeyRetirements(document.actions, context.environment, params.spec, () => awsKeyRetirement(ctx, context, params.spec));
  if (changedKey) return { kind: 'blocked', reason: changedKey };
  // A saved older plan may have approved only the original image. Re-plan before adding another build output.
  const buildAction = document.actions.find(action => action.metadata?.operation === AWS_IMAGE_BUILD_OPERATION);
  if (buildAction) {
    const { image, webImage, commitSha } = buildAction.metadata!;
    const registry = awsRegistryUrl({ ...context.connection, prefix: context.prefix });
    const needsWebImage = Object.values(params.spec.environments[environmentName]!.services).some(usesAwsWebCommand);
    if (typeof commitSha !== 'string' || image !== `${registry}:${awsImageTag(commitSha)}` || webImage !== (needsWebImage ? `${registry}:${awsImageTag(commitSha, true)}` : undefined)) {
      return { kind: 'blocked', reason: 'The reviewed image build differs from the images required for these workloads. Run hv_plan again.' };
    }
  }
  clearEngineCiBinding(ctx, context.environment);
  const engine = await openTofuEngine();
  if ('blocked' in engine) return { kind: 'blocked', reason: engine.blocked };
  // Recorded before anything is created, so a failed first apply cannot turn a new environment into an old-named one.
  if (!snapshotOnly && !context.legacyNames && awsBinding(context.environment).naming !== 2) {
    ctx.repos.environments.updatePlatformBindings(context.environment.id, { aws: { ...awsBinding(context.environment), naming: 2 } });
  }
  const access = awsAccess(context);
  const environmentSpec = params.spec.environments[environmentName]!;
  const saveDomains = (reviews: AwsDomainReview[]) => {
    if (!reviews.length) return;
    const current = ctx.repos.environments.findById(context.environment.id)!;
    ctx.repos.environments.updatePlatformBindings(current.id, { aws: updateAwsDomainBindings(awsBinding(current), reviews) });
  };
  const reserveDatabase = () => {
    const current = ctx.repos.environments.findById(context.environment.id)!;
    const stored = awsBinding(current);
    // Older repositories could declare dedicated placement while running on the shared cluster.
    // Keep their recorded ownership and compatibility warning across unchanged applies.
    const preserveSharedFlag = !stored.databasePlacement && stored.sharedDatabase && environmentSpec.database?.placement === 'dedicated';
    ctx.repos.environments.updatePlatformBindings(current.id, { aws: { ...stored, databaseName: context.database.name,
      ...(!preserveSharedFlag && { databasePlacement: context.shared.placement }) } });
  };
  const result = await executor.execute({
    planRunId: params.planId, currentSpecRevision: params.specRevision, confirmActions: params.confirmActions,
    handler: async (action) => {
      const metadata = action.metadata as { operation?: string; accountId?: string } | undefined;
      if (metadata?.accountId !== context.connection.accountId) return { success: false, status: 'blocked', message: 'AWS target changed; re-run hv_plan.' };
      if (metadata?.operation === 'engineRetainDatabaseAliasImports') {
        return applyDatabaseAliasImports(ctx, context.environment.id, environmentSpec, action.metadata?.keys);
      }
      try {
        if (metadata.operation === 'retireRuntimeKey') {
          return await retireRuntimeKey(ctx, context.environment, params.spec, action, awsKeyRetirement(ctx, context, params.spec));
        }
        if (metadata.operation === 'awsDomainForget') {
          const current = ctx.repos.environments.findById(context.environment.id)!;
          const review = reviewed.domainReviews?.find(review => review.intent.domain === action.resource.name);
          const routes = awsDomainRoutes(environmentSpec, awsBinding(current), context.prefix);
          const route = Array.isArray(routes) && routes.find(route => route.intent.domain === action.resource.name && route.retire);
          if (!route || !review?.retire || cloudDomainRemovalPending(current, environmentSpec, teardown) ||
            !isDeepStrictEqual(route.intent, review.intent) || !isDeepStrictEqual(route.dns, review.dns)) {
            return { success: false, status: 'blocked', message: 'Review the current AWS hostname binding and DNS retirement.' };
          }
          const read = await observeAwsDomainRoutes({ ...context, environment: current }, [route]);
          const fresh = 'domains' in read && read.domains.get(route.intent.domain);
          if (!fresh || fresh.hasCertificate || fresh.hasDistribution || fresh.observation.identity !== review.identity) {
            return { success: false, status: 'blocked', message: 'AWS could not confirm that the reviewed hostname and certificate are absent.' };
          }
          saveDomains([review]);
          return { success: true, message: 'Released the saved AWS hostname binding.' };
        }
        if (metadata.operation === AWS_PARAMETER_OPERATION) return await ensureGeneratedParameter(access, (action.metadata as { name: string }).name);
        if (metadata.operation === AWS_IMAGE_BUILD_OPERATION) {
          const { buildAwsCommitImage } = await import('./infrastructure-engine-aws-release.js');
          const { directory, commitSha, image, webImage } = action.metadata as { directory: string; commitSha: string; image: string; webImage?: string };
          const token = await presentBuildTokenKey(params.spec, environmentName, (key) => parameterExists(access, `${context.parameterPath}${key}`));
          if ('error' in token) return { success: false, status: 'blocked', message: token.error };
          const target = { environmentId: context.environment.id, ...(token.key ? { packageTokenParameter: `${context.parameterPath}${token.key}` } : {}), region: context.connection.region, accountId: context.connection.accountId, prefix: context.prefix, credentials: context.credentials };
          const built = await buildAwsCommitImage(target, params.spec, environmentName, directory, commitSha);
          if ('error' in built) return { success: false, ...(built.unknown ? { status: 'pending' as const } : {}), message: built.error, error: built.error,
            ...(built.logsUrl && { data: { buildLogsUrl: built.logsUrl, buildId: built.buildId } }) };
          // Record the reference the reviewed plan creates the services from (the registry's tags are immutable), not the digest, or the next plan replaces them.
          const current = ctx.repos.environments.findById(context.environment.id) ?? context.environment;
          // An image built only for services that have not started is not the environment's release: the others still run the earlier one.
          if (!(action.metadata as { newWorkloads?: string[] }).newWorkloads) {
            ctx.repos.environments.updatePlatformBindings(current.id, { aws: { ...awsBinding(current), kind: 'opentofu', imageUri: image, imageHasDockerfile: built.hasDockerfile, ...(webImage ? { webImageUri: webImage } : {}) } });
          }
          return { success: true, message: `Built ${built.imageUri}.`, data: { imageUri: built.imageUri } };
        }
        if (metadata.operation === AWS_SNAPSHOT_DELETE_OPERATION) {
          const deleted = await deleteFinalSnapshot(access, (action.metadata as { identifier: string }).identifier);
          if (deleted.success) {
            const current = ctx.repos.environments.findById(context.environment.id) ?? context.environment;
            const { finalSnapshot: _snapshot, ...remaining } = awsBinding(current);
            ctx.repos.environments.updatePlatformBindings(current.id, { aws: remaining });
          }
          return deleted;
        }
        if (metadata.operation === AWS_BUCKET_EMPTY_OPERATION) return await emptyBucket(access, (action.metadata as { bucket: string }).bucket);
        if (metadata.operation === AWS_TEARDOWN_CLEANUP_OPERATION) {
          const removed = await removeLeftovers(access, { prefix: context.prefix, ...(action.metadata as { parameterPath: string; families: string[]; logGroups: string[] }) });
          if (removed.success) {
            // Nothing of this environment remains on AWS; forget its bindings so a later plan starts fresh.
            const current = ctx.repos.environments.findById(context.environment.id) ?? context.environment;
            const { aws: _aws, engine: _engine, ...rest } = current.platformBindings as Record<string, unknown>;
            const kept = (action.metadata as { finalSnapshot?: string }).finalSnapshot;
            ctx.repos.environments.updatePlatformBindings(current.id, { ...rest, engine: {},
              aws: { naming: 2, tornDownAt: new Date().toISOString(), ...(kept ? { finalSnapshot: { identifier: kept, region: context.connection.region } } : {}) } });
            // The environment is gone; removing it from the spec keeps the next plan from recreating it.
            const workflow = forgetTornDownEnvironment(params.project, params.spec, environmentName);
            const projectHint = lastEnvironmentRemovalHint(params.spec, environmentName, { provider: 'aws', projectName: params.project.name, awsAccountId: context.connection.accountId });
            const suffix = `${workflow}${projectHint}`;
            if (suffix) return { ...removed, message: `${removed.message ?? ''}${suffix}`.trim() };
          }
          return removed;
        }
        if (metadata.operation === AWS_DATABASE_DROP_OPERATION) {
          const { clusterIdentifier, database } = action.metadata as { clusterIdentifier: string; database: AwsEnvironmentDatabase };
          if (clusterIdentifier !== context.shared.clusterIdentifier || !isDeepStrictEqual(database, context.database)) {
            return { success: false, status: 'blocked', message: 'Aurora ownership changed since review. Plan this database removal again.' };
          }
          const { clusterArn, secretArn } = await describeDatabaseCluster(access, clusterIdentifier, context.shared.state.environmentId);
          if (clusterArn !== context.shared.clusterArn || !secretArn) return { success: false, status: 'blocked', message: `The shared cluster ${clusterIdentifier} could not be read; re-run hv_plan.` };
          return await dropAuroraEnvironmentDatabase(access, { clusterArn, masterSecretArn: secretArn, database });
        }
        if (metadata.operation === AWS_DATABASE_LOGIN_OPERATION) {
          // The cluster OpenTofu just created, read from RDS: its ARN, endpoint and RDS-managed master secret.
          const identifier = (action.metadata as { clusterIdentifier: string }).clusterIdentifier;
          const reviewedDatabase = action.metadata?.database as AwsEnvironmentDatabase | undefined;
          if (identifier !== context.shared.clusterIdentifier || !isDeepStrictEqual(reviewedDatabase, context.database)) {
            return { success: false, status: 'blocked', message: 'Aurora ownership changed since review. Plan this database login again.' };
          }
          reserveDatabase();
          const { clusterArn, secretArn, endpoint } = await describeDatabaseCluster(access, identifier, context.shared.state.environmentId);
          if (clusterArn !== context.shared.clusterArn || !secretArn || !endpoint) return { success: false, status: 'blocked', message: `Database ${identifier} is not ready yet; re-run hv_plan.` };
          const login = action.metadata as { parameter: string; wakerSecrets: string[]; appLogin?: boolean; queryCredential?: boolean; database: AwsEnvironmentDatabase };
          let querySecretArn: string | undefined;
          if (login.queryCredential) {
            const observed = await engine.inspectState({ backend: awsEngineBackend, auth: context.auth, state: context.state, configuration: { files: {}, resources: {} },
              project: document => projectAwsDatabaseQuerySecret(document, { accountId: context.connection.accountId, region: context.connection.region, environmentId: context.environment.id }) });
            if (!observed.ok || !observed.present) return { success: false, status: 'blocked', message: 'The exact environment query credential was not verified after apply. Run hv_plan and hv_apply again.' };
            querySecretArn = observed.value;
          }
          const created = await ensureDatabaseLogin(access, { parameter: login.parameter, wakerSecrets: login.wakerSecrets, ...(login.appLogin !== undefined ? { appLogin: login.appLogin } : {}),
            ...(querySecretArn ? { queryCredential: { arn: querySecretArn, environmentId: context.environment.id, accountId: context.connection.accountId } } : {}),
            clusterArn, masterSecretArn: secretArn, endpoint, databaseUrlKey: ENGINE_DATABASE_URL_KEY, database: login.database });
          if (created.success) {
            const current = ctx.repos.environments.findById(context.environment.id) ?? context.environment;
            const previous = awsBinding(current);
            const written = (action.metadata as { wakerSecrets: string[] }).wakerSecrets;
            ctx.repos.environments.updatePlatformBindings(current.id, { aws: { ...previous, kind: 'opentofu', sharedDatabase: context.shared.placement === 'app',
              database: { clusterArn, accountId: context.connection.accountId, region: context.connection.region, name: login.database.name, owner: login.database.owner, ...(querySecretArn ? { querySecretArn } : previous.database?.querySecretArn ? { querySecretArn: previous.database.querySecretArn } : {}) },
              databaseLoginAt: previous.databaseLoginAt ?? new Date().toISOString(), wakerLogins: [...new Set([...(previous.wakerLogins ?? []), ...written])] } });
          }
          return created;
        }
      } catch (error) {
        return { success: false, message: redactEngineOutput(error instanceof Error ? `${error.name}: ${error.message}` : String(error), context.auth.redact) };
      }
      return { success: false, status: 'blocked', message: `No engine-stage authority exists for ${action.id}.` };
    },
    segmentHandler: async (segment, members) => {
      const addresses = [...new Set(members.flatMap((member) => engineSegmentOf(member)?.addresses ?? []))];
      const target = [reviewed.build, reviewed.shared].find((entry) => entry && segment.id === `opentofu:${entry.planId}`) ?? { planId: reviewed.planId, state: context.state };
      const changingAddresses = addresses.filter(address => /^(aws_acm_certificate|aws_cloudfront_distribution)\./.test(address));
      const domainReviews = reviewed.domainReviews ?? (reviewed.domainReview ? [reviewed.domainReview] : []);
      const changes = domainReviews.filter(({ intent }) => (['certificate', 'distribution'] as const).some(kind =>
        changingAddresses.includes(awsDomainResource(intent.domain, intent.additional, kind).address)));
      if (target.planId === reviewed.planId && (changingAddresses.length || teardown)) {
        const current = ctx.repos.environments.findById(context.environment.id);
        if (!current || cloudDomainRemovalPending(current, environmentSpec, teardown)) {
          return { outcomes: {}, diagnostics: ['Remove the reviewed custom-domain DNS records before changing AWS hostname resources.'] };
        }
        if (changingAddresses.length) {
          const routes = awsDomainRoutes(environmentSpec, awsBinding(current), context.prefix);
          if ('blocked' in routes) return { outcomes: {}, diagnostics: [routes.blocked] };
          const selected = routes.filter(route => changes.some(change => change.intent.domain === route.intent.domain));
          if (selected.length !== changes.length || !changes.length) return { outcomes: {}, diagnostics: ['Review the exact AWS hostnames in a new plan.'] };
          const read = await observeAwsDomainRoutes({ ...context, environment: current }, selected, teardown);
          if ('blocked' in read) return { outcomes: {}, diagnostics: [read.blocked] };
          for (const review of changes) {
            const route = selected.find(candidate => candidate.intent.domain === review.intent.domain)!;
            const fresh = read.domains.get(route.intent.domain)!;
            if (!isDeepStrictEqual({ ...route.dns, connectionScope: route.dns.connectionScope }, { ...review.dns, connectionScope: review.dns.connectionScope }) || route.retire !== review.retire ||
              route.intent.serviceName !== review.intent.serviceName || route.intent.additional !== review.intent.additional || fresh.observation.identity !== review.identity || fresh.input.origin !== review.intent.origin) {
              return { outcomes: {}, diagnostics: ['The AWS hostname, DNS zone, certificate or public origin changed after review. Run hv_plan again.'] };
            }
            const removing = route.retire || teardown;
            if ((removing ? fresh.hasDistribution : fresh.input.origin && !fresh.hasDistribution) && !review.aliasTraffic) {
              return { outcomes: {}, diagnostics: ['Review the current DNS destinations before changing the AWS alias.'] };
            }
            if (review.aliasTraffic) {
              const traffic = await reviewAwsAliasTraffic(ctx, params.project, route.dns, route.intent.domain, removing ? fresh.delivery : undefined);
              if ('blocked' in traffic || traffic.fingerprint !== review.aliasTraffic.fingerprint) {
                return { outcomes: {}, diagnostics: ['The DNS traffic route changed after the CloudFront alias review. Run hv_plan again.'] };
              }
            }
          }
          if (!teardown) saveDomains(changes.filter(review => !review.retire));
        }
      }
      if (target === reviewed.shared && teardown && context.shared.placement === 'app' &&
          awsAppDatabaseEnvironments(ctx, params.project, params.spec).some(name => name !== environmentName)) {
        return { outcomes: {}, diagnostics: ['Another environment now uses this Aurora cluster. Review a new teardown plan.'] };
      }
      if (target === reviewed.shared && !teardown) {
        // A partially applied cluster must keep its state partition on retry, even before creating its first login.
        reserveDatabase();
      }
      const outcome = await engine.apply({ backend: awsEngineBackend, auth: context.auth, state: target.state, planId: target.planId,
        segment: { ...segment, addresses }, approvedAddresses: addresses });
      if (!teardown && changes.length && addresses.every(address => outcome.outcomes[address] === 'succeeded')) {
        saveDomains(changes.filter(review => review.retire));
      }
      return { ...outcome, diagnostics: outcome.diagnostics.map((line) => redactEngineOutput(line, context.auth.redact)) };
    },
  });
  // This also repairs pre-diagnostics bindings on an ordinary no-op apply.
  // A teardown owns binding removal separately; never resurrect its identities.
  if (result.applyRunId && !(document.engine as { teardown?: boolean }).teardown) {
    const recorded = await recordEngineWorkloadBindings(ctx, engine, { environment: context.environment, backend: awsEngineBackend,
      auth: context.auth, state: context.state, provider: 'aws', projectId: context.connection.accountId, environmentId: context.connection.region,
      desiredServices: result.success ? Object.keys(environmentSpec.services) : undefined, appliedActions: document.actions,
      readCreation: (name, bound) => appliedAwsServiceCreation(context, name, bound),
      project: (state) => projectAwsWorkloadBindings(state, params.spec.environments[environmentName]!.services, { includeReleaseOwner: true, accountId: context.connection.accountId, region: context.connection.region }) });
    if (!recorded.ok) return { kind: 'executed', envName: environmentName, result: { ...result, success: false, error: recorded.error } };
  }
  await recordEngineCiBindings(ctx, engine, { provider: 'aws', context, spec: params.spec, environmentName,
    succeeded: Boolean(result.success && result.applyRunId && !(document.engine as { teardown?: boolean }).teardown) });
  return { kind: 'executed', envName: environmentName, result };
}

export async function appliedAwsServiceCreation(context: Pick<AwsEngineContext, 'connection' | 'environment' | 'credentials'>, name: string, bound: EngineWorkloadBinding) {
  if (bound.resourceType !== 'ecs-express' && bound.resourceType !== 'ecs-service') return undefined;
  if (bound.ownerEnvironmentId !== context.environment.id) throw new Error('Unexpected applied ECS owner.');
  const express = bound.resourceType === 'ecs-express';
  const read = express ? observeAwsExpressIdentity : observeAwsServiceIdentity;
  const { createdAt } = await read({ region: context.connection.region, credentials: context.credentials }, bound);
  return { address: `${express ? 'aws_ecs_express_gateway_service' : 'aws_ecs_service'}.${awsKey(name)}`, createdAt };
}

/** The local commit an infrastructure plan builds when the environment has no image yet. */
/** True when the commit holds a non-empty Dockerfile at the repository root. */
function committedDockerfile(commit: { directory: string; commitSha: string }): boolean {
  try {
    const entry = execFileSync('git', ['-C', commit.directory, 'ls-tree', '-l', commit.commitSha, '--', 'Dockerfile'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return /^100[0-7]{3} blob [a-f0-9]+\s+[1-9]\d*\tDockerfile$/.test(entry.trim());
  } catch { return false; }
}

function localCommit(project: Project): { directory: string; commitSha: string } | undefined {
  const directory = localRepositoryFor(project, new SpecStore().get(project)?.source as { kind?: string; path?: string } | undefined);
  if (!directory) return undefined;
  try {
    const commitSha = execFileSync('git', ['-C', directory, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return /^[0-9a-f]{40}$/.test(commitSha) ? { directory, commitSha } : undefined;
  } catch {
    return undefined;
  }
}
