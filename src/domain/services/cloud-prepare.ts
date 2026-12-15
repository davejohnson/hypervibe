import type { Project } from '../entities/project.entity.js';
import type { ProjectSpec } from '../spec/spec.schema.js';
import { isQueueOnDemandWorker } from '../spec/worker-mode.js';

export type CloudPrepareProvider = 'cloudrun';
export const GOOGLE_BUILD_SOURCE_LOCATION = 'US';

export interface CloudPrepareProfile {
  provider: CloudPrepareProvider;
  version: string;
  label: string;
  requiredApis: string[];
  requiredRoles: string[];
}

export interface CloudPreparationRecord {
  provider: CloudPrepareProvider;
  version: string;
  preparedAt: string;
  gcpProjectId?: string;
  deployServiceAccountEmail?: string;
  runtimeServiceAccountEmail?: string;
  runtimeServiceAccountUniqueId?: string;
  requiredApis: string[];
  requiredRoles: string[];
  runtimeRequiredRoles?: string[];
  runtimeServiceAccountAccessRoles?: string[];
  /** Roles the runtime identity holds on itself (granted on that one service account). */
  runtimeSelfRoles?: string[];
  /** Shared image repositories whose exact region and identity were verified. */
  artifactRepositoryRegions?: string[];
}

export const CLOUD_PREPARE_PROFILES: Record<CloudPrepareProvider, CloudPrepareProfile> = {
  cloudrun: {
    provider: 'cloudrun',
    version: 'gcp-cloudrun-v2',
    label: 'GCP Cloud Run + Cloud SQL',
    requiredApis: [
      'serviceusage.googleapis.com',
      'cloudresourcemanager.googleapis.com',
      'run.googleapis.com',
      'sqladmin.googleapis.com',
      'cloudbuild.googleapis.com',
      'artifactregistry.googleapis.com',
      'secretmanager.googleapis.com',
      'logging.googleapis.com',
      'cloudscheduler.googleapis.com',
      'siteverification.googleapis.com',
    ],
    requiredRoles: [
      'roles/run.admin',
      'roles/run.invoker',
      'roles/iam.serviceAccountUser',
      'roles/cloudbuild.builds.editor',
      'roles/artifactregistry.admin',
      'roles/cloudsql.admin',
      'roles/cloudsql.client',
      'roles/secretmanager.admin',
      'roles/serviceusage.serviceUsageAdmin',
      'roles/cloudscheduler.admin',
      'roles/logging.viewer',
      'roles/logging.viewAccessor',
    ],
  },
};

export function getCloudPrepareProfile(provider: string): CloudPrepareProfile | null {
  return provider === 'cloudrun' ? CLOUD_PREPARE_PROFILES.cloudrun : null;
}

export function getCloudPreparation(
  project: Pick<Project, 'policies'>,
  provider: CloudPrepareProvider,
  environmentProjectId?: string,
): CloudPreparationRecord | null {
  const record = environmentProjectId === undefined
    ? asRecord(asRecord(project.policies.cloudPreparation)?.[provider])
    : asRecord(asRecord(project.policies.gcpProjectPreparations)?.[environmentProjectId]);
  if (!record || (environmentProjectId !== undefined && record.gcpProjectId !== environmentProjectId)) return null;

  const requiredApis = asStringArray(record.requiredApis);
  const requiredRoles = asStringArray(record.requiredRoles);
  const preparedAt = typeof record.preparedAt === 'string' ? record.preparedAt : undefined;
  const version = typeof record.version === 'string' ? record.version : undefined;
  if (!preparedAt || !version) return null;

  return {
    provider,
    version,
    preparedAt,
    gcpProjectId: typeof record.gcpProjectId === 'string' ? record.gcpProjectId : undefined,
    deployServiceAccountEmail: typeof record.deployServiceAccountEmail === 'string' ? record.deployServiceAccountEmail : undefined,
    runtimeServiceAccountEmail: typeof record.runtimeServiceAccountEmail === 'string' ? record.runtimeServiceAccountEmail : undefined,
    runtimeServiceAccountUniqueId: typeof record.runtimeServiceAccountUniqueId === 'string'
      ? record.runtimeServiceAccountUniqueId
      : undefined,
    requiredApis,
    requiredRoles,
    runtimeRequiredRoles: asStringArray(record.runtimeRequiredRoles),
    runtimeServiceAccountAccessRoles: asStringArray(record.runtimeServiceAccountAccessRoles),
    runtimeSelfRoles: asStringArray(record.runtimeSelfRoles),
    artifactRepositoryRegions: asStringArray(record.artifactRepositoryRegions),
  };
}

/** An existing repository preparation still covers the exact project it recorded. */
export function gcpPreparationProjectId(project: Pick<Project, 'policies'>, selected?: string, declared?: string) {
  return declared ?? (getCloudPreparation(project, 'cloudrun')?.gcpProjectId === selected ? undefined : selected);
}

export const CLOUD_RUN_RUNTIME_BASE_ROLES = [
  'roles/cloudsql.client',
  'roles/secretmanager.secretAccessor',
] as const;

export function isCloudPreparedForRegion(project: Pick<Project, 'policies'> | null | undefined, region: string, environmentProjectId?: string): boolean {
  return Boolean(project && isCloudPrepared(project, 'cloudrun', environmentProjectId)
    && getCloudPreparation(project, 'cloudrun', environmentProjectId)?.artifactRepositoryRegions?.includes(region));
}

export const CLOUD_RUN_RUNTIME_QUEUE_ROLES = [
  'roles/pubsub.publisher',
  'roles/pubsub.subscriber',
] as const;

/** Existing cloud preparation grants these at project scope, not bucket scope. */
export const CLOUD_RUN_RUNTIME_STORAGE_ROLES = ['roles/storage.objectUser'] as const;

/**
 * Lets Cloud Build run as the deployment identity instead of the project's
 * Compute Engine default account (Editor). Granted during base preparation but
 * not required by isCloudPrepared, so existing projects keep working.
 */
export const CLOUD_RUN_BUILD_IDENTITY_PROJECT_ROLES = ['roles/logging.logWriter'] as const;
export const CLOUD_RUN_BUILD_IDENTITY_SELF_ROLES = ['roles/iam.serviceAccountUser'] as const;

export const CLOUD_RUN_RUNTIME_SERVICE_ACCOUNT_ACCESS_ROLES = [
  'roles/iam.serviceAccountUser',
] as const;

export function isCloudPrepared(
  project: Pick<Project, 'policies'> | null | undefined,
  provider: string,
  environmentProjectId?: string,
): boolean {
  if (!project) return false;
  const profile = getCloudPrepareProfile(provider);
  if (!profile) return true;
  const record = getCloudPreparation(project, profile.provider, environmentProjectId);
  if (!record || record.version !== profile.version) return false;
  const projectRoles = new Set(record.requiredRoles);
  const runtimeRoles = new Set(record.runtimeRequiredRoles ?? []);
  const runtimeServiceAccountAccessRoles = new Set(
    record.runtimeServiceAccountAccessRoles ?? []
  );
  const runtimeBaseRoles = new Set<string>(CLOUD_RUN_RUNTIME_BASE_ROLES);
  const exactRuntimeAccessRoles = new Set<string>(
    CLOUD_RUN_RUNTIME_SERVICE_ACCOUNT_ACCESS_ROLES
  );

  return (
    profile.requiredApis.every((api) => record.requiredApis.includes(api))
    && (!record.runtimeServiceAccountEmail
      || (typeof record.runtimeServiceAccountUniqueId === 'string'
        && /^[1-9][0-9]*$/.test(record.runtimeServiceAccountUniqueId)
        && !projectRoles.has('roles/iam.serviceAccountUser')))
    && profile.requiredRoles.every((role) => {
      if (!record.runtimeServiceAccountEmail) return projectRoles.has(role);
      if (runtimeBaseRoles.has(role)) return runtimeRoles.has(role);
      if (exactRuntimeAccessRoles.has(role)) return runtimeServiceAccountAccessRoles.has(role);
      return projectRoles.has(role);
    })
  );
}

/**
 * Extra APIs/roles queues need on GCP. Kept out of the base profile so
 * existing prepared projects are not forced to re-run prepare: deploys
 * keep working; only queue actions require the addon (with a clear
 * re-run-prepare hint). Queue access is added only when the caller explicitly
 * selects queueAccess="lifecycle".
 */
export const QUEUE_PREPARE_ADDON = {
  requiredApis: ['pubsub.googleapis.com'],
  requiredRoles: ['roles/pubsub.editor'],
} as const;

export type QueuePrepareAccess = 'lifecycle' | 'remove';

/**
 * On-demand background workers: a scheduled Google Workflow, running as the
 * app's runtime identity, counts pending work through the Cloud SQL Data API
 * and scales the worker pool between zero and one instance. Selected
 * explicitly with workerAccess="lifecycle".
 */
export const WORKER_WAKE_PREPARE_ADDON = {
  requiredApis: ['workflows.googleapis.com'],
  requiredRoles: ['roles/workflows.editor'],
} as const;

export const CLOUD_RUN_RUNTIME_WORKER_WAKE_ROLES = ['roles/workflows.invoker', 'roles/cloudsql.instanceUser'] as const;

/** Changing a worker pool's instance count requires acting as the pool's identity: the runtime identity, on itself only. */
export const CLOUD_RUN_RUNTIME_WORKER_WAKE_SELF_ROLES = ['roles/iam.serviceAccountUser'] as const;

/**
 * Queue-triggered on-demand workers: a private Cloud Run service woken by a
 * Cloud Tasks queue (and a 5-minute Cloud Scheduler fallback). Queue-level
 * enqueuer and service-level invoker grants live in OpenTofu per resource;
 * project setup only enables Cloud Tasks and grants queue administration to
 * the deployment identity. Selected explicitly with workerAccess="queue".
 */
export const WORKER_QUEUE_PREPARE_ADDON = {
  requiredApis: ['cloudtasks.googleapis.com'],
  requiredRoles: ['roles/cloudtasks.queueAdmin'],
} as const;

export type WorkerPrepareAccess = 'check' | 'lifecycle' | 'queue';

/** Whether GCP setup granted Cloud Tasks queue access for queue-triggered on-demand workers. */
export function isCloudPreparedForQueueWorker(project: Pick<Project, 'policies'> | null | undefined, environmentProjectId?: string): boolean {
  if (!project) return false;
  const record = getCloudPreparation(project, 'cloudrun', environmentProjectId);
  return Boolean(record
    && WORKER_QUEUE_PREPARE_ADDON.requiredApis.every((api) => record.requiredApis.includes(api))
    && WORKER_QUEUE_PREPARE_ADDON.requiredRoles.every((role) => record.requiredRoles.includes(role)));
}

/** Whether GCP setup granted on-demand worker access (the workerAccess="lifecycle" add-on). */
export function isCloudPreparedForWorkerWake(project: Pick<Project, 'policies'> | null | undefined, environmentProjectId?: string): boolean {
  if (!project) return false;
  const record = getCloudPreparation(project, 'cloudrun', environmentProjectId);
  return Boolean(record
    && WORKER_WAKE_PREPARE_ADDON.requiredApis.every((api) => record.requiredApis.includes(api))
    && WORKER_WAKE_PREPARE_ADDON.requiredRoles.every((role) => record.requiredRoles.includes(role))
    && (!record.runtimeServiceAccountEmail
      || (CLOUD_RUN_RUNTIME_WORKER_WAKE_ROLES.every((role) => (record.runtimeRequiredRoles ?? []).includes(role))
        && CLOUD_RUN_RUNTIME_WORKER_WAKE_SELF_ROLES.every((role) => (record.runtimeSelfRoles ?? []).includes(role)))));
}

export const GCS_PREPARE_ADDONS = {
  inspect: {
    requiredApis: ['storage.googleapis.com'],
    requiredRoles: ['roles/storage.viewer'],
  },
  lifecycle: {
    requiredApis: ['storage.googleapis.com'],
    requiredRoles: ['roles/storage.admin'],
  },
  /** S3-compatible bucket access: lets Hypervibe create S3-style access keys for the runtime identity. */
  s3: {
    requiredApis: ['storage.googleapis.com'],
    requiredRoles: ['roles/storage.hmacKeyAdmin'],
  },
} as const;

export type GcsPrepareAccess = keyof typeof GCS_PREPARE_ADDONS;

export const MEMORYSTORE_PREPARE_ADDONS = {
  inspect: {
    requiredApis: ['compute.googleapis.com', 'redis.googleapis.com'],
    requiredRoles: ['roles/compute.networkViewer', 'roles/redis.viewer'],
  },
  lifecycle: {
    requiredApis: ['compute.googleapis.com', 'redis.googleapis.com'],
    requiredRoles: ['roles/compute.networkUser', 'roles/compute.networkViewer', 'roles/redis.admin'],
  },
} as const;

export type MemorystorePrepareAccess = keyof typeof MEMORYSTORE_PREPARE_ADDONS;

export function queuePreparationBlocker(
  project: Pick<Project, 'policies'> | null | undefined,
  provider: string,
  environmentProjectId?: string,
): string | undefined {
  if (!isCloudPrepared(project, provider, environmentProjectId)) {
    return 'Hypervibe could not verify the Google Cloud project setup for this environment. Run hv_launch to review that setup.';
  }
  const profile = getCloudPrepareProfile(provider);
  if (!profile || !project) return;
  const record = getCloudPreparation(project, profile.provider, environmentProjectId);
  if (record && QUEUE_PREPARE_ADDON.requiredApis.every((api) => record.requiredApis.includes(api))
    && QUEUE_PREPARE_ADDON.requiredRoles.every((role) => record.requiredRoles.includes(role))
    && (!record.runtimeServiceAccountEmail
      || CLOUD_RUN_RUNTIME_QUEUE_ROLES.every((role) => (record.runtimeRequiredRoles ?? []).includes(role)))) return;
  return 'Hypervibe could not verify Pub/Sub access for this environment. Run hv_launch to review queue access, or preview it with hv_connections provider="cloudrun" action="prepare" queueAccess="lifecycle".';
}

export const VERTEX_AI_PREPARE_ADDON = {
  requiredApis: ['aiplatform.googleapis.com'],
  requiredRoles: [],
} as const;

export const CLOUD_RUN_RUNTIME_VERTEX_AI_ROLES = ['roles/aiplatform.user'] as const;

export type VertexAiPrepareAccess = 'user';

export function vertexAiPreparationBlocker(
  project: Pick<Project, 'policies'> | null | undefined,
  environmentProjectId?: string,
): string | undefined {
  if (!isCloudPrepared(project, 'cloudrun', environmentProjectId)) {
    return 'Hypervibe could not verify the Google Cloud project setup for this environment. Run hv_launch to review that setup.';
  }
  if (!project) return;
  const record = getCloudPreparation(project, 'cloudrun', environmentProjectId);
  if (
    record
    && record.runtimeServiceAccountEmail
    && VERTEX_AI_PREPARE_ADDON.requiredApis.every((api) => record.requiredApis.includes(api))
    && CLOUD_RUN_RUNTIME_VERTEX_AI_ROLES.every((role) => (record.runtimeRequiredRoles ?? []).includes(role))
  ) {
    return;
  }
  return 'Hypervibe could not verify Vertex AI access for keyless Gemini in this environment. Run hv_launch to enable aiplatform.googleapis.com and grant roles/aiplatform.user to the runtime identity, or preview it with hv_connections provider="cloudrun" action="prepare" vertexAiAccess="user".';
}

export function isCloudPreparedForVertexAi(
  project: Pick<Project, 'policies'> | null | undefined,
  environmentProjectId?: string,
): boolean {
  return !vertexAiPreparationBlocker(project, environmentProjectId);
}

export function isCloudPreparedForQueues(project: Pick<Project, 'policies'> | null | undefined, provider: string, environmentProjectId?: string): boolean {
  return !queuePreparationBlocker(project, provider, environmentProjectId);
}

/** Whether GCP setup granted bucket lifecycle access (the explicit gcsAccess="lifecycle" add-on). */
export function isCloudPreparedForStorage(project: Pick<Project, 'policies'> | null | undefined, environmentProjectId?: string): boolean {
  if (!project) return false;
  const record = getCloudPreparation(project, 'cloudrun', environmentProjectId);
  return Boolean(record && GCS_PREPARE_ADDONS.lifecycle.requiredRoles.every((role) => record.requiredRoles.includes(role)));
}

/** Whether GCP setup granted Memorystore lifecycle access (the memorystoreAccess="lifecycle" add-on). */
export function isCloudPreparedForCache(project: Pick<Project, 'policies'> | null | undefined, environmentProjectId?: string): boolean {
  if (!project) return false;
  const record = getCloudPreparation(project, 'cloudrun', environmentProjectId);
  return Boolean(record && MEMORYSTORE_PREPARE_ADDONS.lifecycle.requiredRoles.every((role) => record.requiredRoles.includes(role)));
}

export function withCloudPreparationRecord(
  policies: Record<string, unknown>,
  provider: CloudPrepareProvider,
  record: CloudPreparationRecord,
  environmentProjectId?: string,
): Record<string, unknown> {
  if (environmentProjectId !== undefined) {
    if (record.gcpProjectId !== environmentProjectId) throw new Error('Verified preparation belongs to a different GCP project.');
    return {
      ...policies,
      gcpProjectPreparations: { ...asRecord(policies.gcpProjectPreparations), [environmentProjectId]: record },
    };
  }
  const cloudPreparation = {
    ...asRecord(policies.cloudPreparation),
    [provider]: record,
  };
  return {
    ...policies,
    cloudPreparation,
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

export const BUDGET_APIS = ['billingbudgets.googleapis.com', 'cloudbilling.googleapis.com', 'monitoring.googleapis.com'];
export const BUDGET_PERMISSIONS = [
  'billing.resourcebudgets.read', 'billing.resourcebudgets.write', 'resourcemanager.projects.get',
  'monitoring.notificationChannels.get', 'monitoring.notificationChannels.list', 'monitoring.notificationChannels.create',
  'monitoring.notificationChannels.update', 'monitoring.notificationChannels.delete',
  'monitoring.notificationChannelDescriptors.get', 'monitoring.notificationChannelDescriptors.list',
];
export const environmentBudgetRole = (projectId: string) => `projects/${projectId}/roles/hypervibeEnvironmentBudgets`;
export function isCloudPreparedForBudgets(project: Pick<Project, 'policies'> | null | undefined, environmentProjectId?: string): boolean {
  const record = project && getCloudPreparation(project, 'cloudrun', environmentProjectId);
  return Boolean(record?.gcpProjectId && record.requiredRoles.includes(environmentBudgetRole(record.gcpProjectId))
    && BUDGET_APIS.every(api => record.requiredApis.includes(api)));
}

export type GcpBootstrapAddonId =
  | 'storage'
  | 'storage-s3'
  | 'cache'
  | 'queues'
  | 'worker-queue'
  | 'workers'
  | 'budgets';

export interface GcpBootstrapAddon {
  id: GcpBootstrapAddonId;
  contributionId: string;
  label: string;
  apis: string[];
  deployRoles: string[];
  runtimeRoles: string[];
  runtimeSelfRoles: string[];
  budgetAccess?: true;
}

/**
 * Derive only the least-privilege GCP add-on APIs and IAM grants explicitly
 * declared in the project spec for the target GCP environment/project (#1211).
 * Undeclared capabilities are strictly withheld.
 */
export function declaredGcpBootstrapAddons(
  spec: ProjectSpec | null | undefined,
  environmentName?: string,
  environmentProjectId?: string
): GcpBootstrapAddon[] {
  if (!spec) return [];
  let envs: ProjectSpec['environments'][string][];
  if (environmentName !== undefined) {
    const targetEnv = spec.environments[environmentName];
    if (!targetEnv || targetEnv.hosting.provider !== 'cloudrun') return [];
    envs = [targetEnv];
  } else {
    envs = Object.values(spec.environments).filter((env) => {
      if (env.hosting.provider !== 'cloudrun') return false;
      return environmentProjectId !== undefined
        ? env.hosting.gcpProjectId === environmentProjectId
        : !env.hosting.gcpProjectId;
    });
  }
  if (envs.length === 0) return [];

  const addons: GcpBootstrapAddon[] = [];
  if (envs.some((env) => Object.values(env.storage ?? {}).some((s) => s.provider === 'gcs'))) {
    addons.push({
      id: 'storage',
      contributionId: 'prepare-gcs-lifecycle',
      label: 'Cloud Storage buckets (storage)',
      apis: [...GCS_PREPARE_ADDONS.lifecycle.requiredApis],
      deployRoles: [...GCS_PREPARE_ADDONS.lifecycle.requiredRoles],
      runtimeRoles: [...CLOUD_RUN_RUNTIME_STORAGE_ROLES],
      runtimeSelfRoles: [],
    });
  }
  if (envs.some((env) => Object.values(env.storage ?? {}).some((s) => s.provider === 'gcs' && s.access === 's3'))) {
    addons.push({
      id: 'storage-s3',
      contributionId: 'prepare-gcs-s3',
      label: 'S3-compatible storage credentials (storage-s3)',
      apis: [...GCS_PREPARE_ADDONS.s3.requiredApis],
      deployRoles: [...GCS_PREPARE_ADDONS.s3.requiredRoles],
      runtimeRoles: [],
      runtimeSelfRoles: [],
    });
  }
  if (envs.some((env) => env.cache?.provider === 'memorystore')) {
    addons.push({
      id: 'cache',
      contributionId: 'prepare-memorystore-lifecycle',
      label: 'Memorystore Redis cache (cache)',
      apis: [...MEMORYSTORE_PREPARE_ADDONS.lifecycle.requiredApis],
      deployRoles: [...MEMORYSTORE_PREPARE_ADDONS.lifecycle.requiredRoles],
      runtimeRoles: [],
      runtimeSelfRoles: [],
    });
  }
  if (envs.some((env) => Object.keys(env.queues ?? {}).length > 0)) {
    addons.push({
      id: 'queues',
      contributionId: 'prepare-queues',
      label: 'Pub/Sub queues (queues)',
      apis: [...QUEUE_PREPARE_ADDON.requiredApis],
      deployRoles: [...QUEUE_PREPARE_ADDON.requiredRoles],
      runtimeRoles: [...CLOUD_RUN_RUNTIME_QUEUE_ROLES],
      runtimeSelfRoles: [],
    });
  }
  if (envs.some((env) => Object.values(env.services).some((s) => isQueueOnDemandWorker(s)))) {
    addons.push({
      id: 'worker-queue',
      contributionId: 'prepare-worker-queue',
      label: 'On-demand worker wake queues (worker-queue)',
      apis: [...WORKER_QUEUE_PREPARE_ADDON.requiredApis],
      deployRoles: [...WORKER_QUEUE_PREPARE_ADDON.requiredRoles],
      runtimeRoles: [],
      runtimeSelfRoles: [],
    });
  }
  if (envs.some((env) => Object.values(env.services).some((s) => Boolean(s.onDemand)))) {
    addons.push({
      id: 'workers',
      contributionId: 'prepare-workers',
      label: 'On-demand scheduled workers (workers)',
      apis: [...WORKER_WAKE_PREPARE_ADDON.requiredApis],
      deployRoles: [...WORKER_WAKE_PREPARE_ADDON.requiredRoles],
      runtimeRoles: [...CLOUD_RUN_RUNTIME_WORKER_WAKE_ROLES],
      runtimeSelfRoles: [...CLOUD_RUN_RUNTIME_WORKER_WAKE_SELF_ROLES],
    });
  }
  if (envs.some((env) => Boolean(env.spendWarning))) {
    addons.push({
      id: 'budgets',
      contributionId: 'prepare-budgets',
      label: 'Spend warnings and budget alerts (budgets)',
      apis: [...BUDGET_APIS],
      deployRoles: [],
      runtimeRoles: [],
      runtimeSelfRoles: [],
      budgetAccess: true,
    });
  }
  return addons;
}

/** Human-readable permission breakdown distinguishing base setup from each declared capability. */
export function gcpBootstrapCapabilitySummaryLines(
  projectId: string,
  addons: readonly GcpBootstrapAddon[],
  options?: { useKeylessImpersonation?: boolean }
): string[] {
  if (addons.length === 0) return [];
  const profile = getCloudPrepareProfile('cloudrun')!;
  const excluded = new Set<string>([...CLOUD_RUN_RUNTIME_BASE_ROLES, ...CLOUD_RUN_RUNTIME_SERVICE_ACCOUNT_ACCESS_ROLES]);
  const baseApis = [
    ...new Set([
      ...profile.requiredApis,
      'storage.googleapis.com',
      'iam.googleapis.com',
      ...(options?.useKeylessImpersonation ? ['iamcredentials.googleapis.com'] : []),
    ]),
  ];
  const baseDeployRoles = [...new Set([...profile.requiredRoles.filter((r) => !excluded.has(r)), ...CLOUD_RUN_BUILD_IDENTITY_PROJECT_ROLES])];
  const impersonationNote = options?.useKeylessImpersonation ? '; operator impersonation roles/iam.serviceAccountTokenCreator' : '';
  const lines = [
    `Base setup (Cloud Run + Cloud SQL): APIs ${baseApis.join(', ')}; deploy roles ${baseDeployRoles.join(', ')}; runtime roles ${CLOUD_RUN_RUNTIME_BASE_ROLES.join(', ')}${impersonationNote}`,
  ];
  for (const addon of addons) {
    const deployRoles = addon.budgetAccess
      ? [...addon.deployRoles, environmentBudgetRole(projectId)]
      : addon.deployRoles;
    const parts: string[] = [];
    if (addon.apis.length) parts.push(`APIs ${addon.apis.join(', ')}`);
    if (deployRoles.length) parts.push(`deploy roles ${deployRoles.join(', ')}`);
    if (addon.runtimeRoles.length) parts.push(`runtime roles ${addon.runtimeRoles.join(', ')}`);
    if (addon.runtimeSelfRoles.length) parts.push(`runtime self-act roles ${addon.runtimeSelfRoles.join(', ')}`);
    lines.push(`Declared capability — ${addon.label}: ${parts.join('; ')}`);
  }
  return lines;
}

/** Optional project-scoped preparation for one app's external HTTPS frontend. */
export const HTTPS_FRONTEND_ACCESS = {
  requiredApis: ['certificatemanager.googleapis.com', 'compute.googleapis.com'],
  requiredRoles: ['roles/certificatemanager.owner', 'roles/compute.loadBalancerAdmin'],
};

export function isCloudPreparedForHttps(project: Pick<Project, 'policies'>, environmentProjectId?: string): boolean {
  const record = getCloudPreparation(project, 'cloudrun', environmentProjectId);
  return Boolean(record && HTTPS_FRONTEND_ACCESS.requiredApis.every(api => record.requiredApis.includes(api))
    && HTTPS_FRONTEND_ACCESS.requiredRoles.every(role => record.requiredRoles.includes(role)));
}
