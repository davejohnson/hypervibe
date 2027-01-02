import { addGoogleHttpsLoadBalancer } from './gcp-https-load-balancer.js';
import { memorystoreVersionName } from '../../../../domain/spec/cache-defaults.js';
import { addGoogleRecoveryCopy, type GoogleRecoverySource } from './gcp-recovery-copy.js';
import { budgetMapping, type SpendWarning } from '../../../../domain/services/spend-warning.js';
import { createHash } from 'node:crypto';
import { engineKey, secretEngineKey, storageEngineKey } from '../../../../domain/plan/engine-resource-keys.js';
import { CLOUD_RUN_RESERVED_ENV, type GcpStorageEnv, type GcpS3StorageEnv } from '../../../../domain/services/gcp-runtime-env.js';
import { WORKER_WAKE_URL_KEY, workerWakeUrlEnvName } from '../../../../domain/spec/worker-mode.js';
import { gcpCronScheduleNeedsResume, gcpCronScheduleTofuPolicy } from '../../../../domain/spec/cron-schedule-state.js';
import type {
  EngineAuthentication,
  EngineConfiguration,
  EngineResourceMapping,
  InfrastructureEngineBackend,
} from '../../../../domain/ports/infrastructure-engine.port.js';
import type { GcpDatabaseConnection } from './gcp-database-connection.js';
import { workloadsOnNamedDatabase, type GcpWorkloadDatabase } from './gcp-workload-database.js';
import { dedicatedDatabase, dedicatedDatabaseConnection, dedicatedDatabaseImports, type GcpCloudSqlInput } from './gcp-dedicated-database.js';
import { getPluginServiceExtension, recommendedPluginPackageForExtension } from '../../../../plugin/registry.js';
import type { PluginGcpCloudRunServicePatch } from '../../../../plugin/types.js';

/**
 * GCP half of the OpenTofu engine integration. Everything Google-specific
 * (provider pin, credential env, Cloud Run shape, Secret Manager references)
 * lives here; the shared engine never sees it.
 *
 * Source: https://github.com/opentofu/terraform-provider-google/releases/tag/v8.9.0
 */
export const GOOGLE_PROVIDER_VERSION = '8.9.0';

/**
 * Exact lock hashes produced by `tofu providers lock` for darwin/linux on
 * arm64/amd64. `zh:` entries match the upstream SHA256SUMS archive checksums.
 */
const GOOGLE_PROVIDER_LOCK_HASHES = [
  'h1:BQXx6yc7LPhe6c6RdMAQNsnP5Rcg2QDCm4mAK34cZnI=',
  'h1:Ha7iJ5vQpcptAWCEXB/gzkIkhKDw2ZKxPVqQ3LO9yBs=',
  'h1:LXF4Jsm9aks8FjVTPcBn/ubc2N0X9qN7iyFuSE88Ua0=',
  'h1:Lb8ddQwOczEEPHg+aTSMVSq4cckeB+nXhXbPxLPOtwM=',
  'h1:MUiXp+AnOthO7PGMuqsJCOWen7ifB5VR9YHSOWTVwJk=',
  'h1:N5YxSJfDhYzXTKtjqAO+JpIlU8Gom8VO5wnB3M8AVqg=',
  'h1:NFex8eCfhLW2HU+A0B/z5F8XgppYx7Q6HeqO+oFZ0QI=',
  'h1:Tz/OS7RfwTBamW3VbeU/sFPcIv+jWCNG6f+CWHjFAfk=',
  'h1:dXM5HpwSNgO2aElNKq5bbzsTmE5UN9e3UyJugfJGK08=',
  'h1:dvIlDJPUBTrYcCJrvYwJ1wQE9e44iUBQQse6JvPNisM=',
  'h1:fl/pmRnYqfB0zyTYrHYS43DG6RIzVQoXhME9VPMsVW8=',
  'h1:g0mAfBrYFNBz4fJTbji4Q5YhkkKTdir3HFcM2SMZQxQ=',
  'h1:hXPTLeH+6VHBIC4TDB7apqCpjXJKm6anceZnkPSnRNk=',
  'h1:jxOSQzax3ZoIEcFu4ypm9k6laHMdIKh57Ulkgqu2KC8=',
  'h1:xhlO0mek9DQDI4BeoZKZ1GxLPUD5jgHPEb+iCTIe4LI=',
  'zh:04e7e1d351e84fbb86a50b27e8a0c4b9fb0b658c430d8bad48255332ec76ae27',
  'zh:0d2421475ee0ef57d118e271ee7114f4514fdb4449686bd3d280a32b8a9b759b',
  'zh:2effe13ef3c5c3f7ada295381a392cb0d027790d8015bd5d77e754d8141673a0',
  'zh:58495c9ed94db942bf90222a80c28472e72e05368d0ca5b1cb5d08c6754bbe25',
  'zh:5d259af76dafa4bab3cd5828113bffece3be381d8823188678617947c24e4894',
  'zh:7c2ed6a9e0d63fec024359331b7baae359016572e1328e63b9ef50469ade53a7',
  'zh:8899ded4b859f66fbde51f177d98a27a1a1bd3f663a3574536bf88588393eeaf',
  'zh:930de4f007b0c411a9679a34270e9538b3a037834092a659e875b89390da2953',
  'zh:aea26e80845f3d42a39f30e676c4d9aada913bf4a72336adff45fe15c73350e8',
  'zh:cc4f83e4cedc15e7ba69921aca72df0c66f543fd1688923828787cb08792a6ae',
  'zh:d43111794dd3f7103285a438f20a2c9f4888460ad86525d0d9e52b75ed934f66',
  'zh:d58c54d425a5b33ba5b7ce9ecf46e13a111f2702b12195af1d79f65490d99ba4',
  'zh:ed89123c75b4c65c59cdfa0dd16435eb25dd7f02a87e8971ac543782c0f69986',
  'zh:f47fadbca8129565bf0844279f0a49941888c1e016f55c37ffbb667ee764e88d',
  'zh:f4c7f54f29597788faa2cb53d5ea3b74ad79882e2d1a7267ef90fbb7f216c39a',
];

/** Reference to a Secret Manager secret; never a value. */
export interface GcpSecretReference {
  /** Secret Manager secret id (short name) in the target project. */
  secretId: string;
  /** Pinned numeric version, or `latest` only when rotation-by-restart is intended. */
  version: string;
}

export interface GcpCloudRunServiceInput {
  /** Logical spec name, e.g. `web`. */
  logicalName: string;
  /** Physical Cloud Run name, resolved by Hypervibe's naming/binding rules. */
  resourceName: string;
  /** `job` is a scheduled Cloud Run job triggered by Cloud Scheduler. */
  workload: 'web' | 'worker' | 'job';
  /** job: five-field cron schedule and IANA time zone. */
  schedule?: string;
  timeZone?: string;
  /** job: the shell command each run executes. */
  jobCommand?: string;
  /** job: hold the Cloud Scheduler trigger paused, including across image releases. */
  cronPaused?: boolean;
  /** job: a released job whose live schedule is paused needs an explicit paused: false to resume it. */
  observedPausedSchedule?: boolean;
  /**
   * Immutable image for first creation. After creation the image is owned by
   * the release path (CI or hv_deploy) and ignored by infrastructure plans.
   */
  initialImage: string;
  runtimeServiceAccountEmail: string;
  port?: number;
  cpu?: string;
  memory?: string;
  /**
   * worker: run only while this read-only count of pending work is above
   * zero. A scheduled workflow scales the worker pool between 0 and 1.
   */
  pendingWorkQuery?: string;
  /**
   * worker: private internal-only Cloud Run Service woken on demand by a Cloud
   * Tasks queue (and a 5-minute Cloud Scheduler fallback). Scales to zero when idle.
   */
  queueOnDemand?: boolean;
  minInstances?: number;
  maxInstances?: number;
  /** Maximum concurrent requests handled by a single Cloud Run instance. */
  concurrency?: number;
  /** A positive existing revision minimum needs an explicit zero to clear it. */
  observedMinInstances?: number;
  /** web: keep one instance running with CPU available between requests. */
  alwaysOn?: boolean;
  /** Non-secret runtime configuration only. */
  env?: Record<string, string>;
  /** Runtime secrets wired by reference through Secret Manager. */
  secretEnv?: Record<string, GcpSecretReference>;
  /** Grant allUsers run.invoker. Organization policy may forbid this. */
  public: boolean;
  iap?: true;
  healthCheckPath?: string;
  /** Declarative plugin service extensions (validated fail-closed against installed plugins). */
  extensions?: Record<string, Record<string, unknown>>;
}

export interface GcpCloudRunEngineInput {
  httpsLoadBalancer?: { hostname: string; service: string; phase: 'authorize' | 'certificate' | 'serve'; redirectHttp?: boolean; externalHostnames?: string[]; loadBalancerOnly?: true; cloudArmorPreview?: true };
  retiredExternalHostnames?: string[];
  retiredHttpsLoadBalancer?: string;
  recoveryCopy?: GoogleRecoverySource;
  spendWarning?: SpendWarning;
  retireSpendWarning?: boolean;
  budgetDisplayName?: string;
  labelForBillingExport?: true;
  projectId: string;
  region: string;
  services: GcpCloudRunServiceInput[];
  /**
   * Services this environment previously created that are no longer desired.
   * They contribute only address mappings, so their deletion is reviewable
   * instead of being reported as an unmanaged change.
   */
  retiredServices?: string[];
  /** A previous Cloud Run web service may still own an IAP invoker grant. */
  retainedWebServices?: string[];
  /**
   * Logical service names that currently (or previously) ran as queue-triggered
   * on-demand workers, so rolling back to a worker pool or tearing them down
   * keeps their Cloud Tasks and fallback addresses mapped as reviewable.
   */
  retainedQueueWorkers?: string[];
  /** Containers only. Secret values and versions never enter engine configuration or state. */
  secrets?: Array<{ secretId: string; labels: Record<string, string> }>;
  retiredSecrets?: string[];
  gcpRuntimeSecretGrants?: 'per-secret';
  /** Verified accounts in this environment, including any whose last grant is being retired. */
  dedicatedRuntimeAccounts?: string[];
  isolatedRuntime?: true;
  schedulerServiceAccountEmail?: string;
  ciReleaseAccount?: string;
  /** Cloud SQL Postgres owned by the engine. Users and passwords stay with Hypervibe. */
  database?: GcpCloudSqlInput;
  /** A database this environment previously created that is no longer desired. */
  retiredDatabase?: boolean | 'with-setup-login';
  /** A database this configuration does not create: workloads are simply connected to it. Never given together with `database`. */
  databaseConnection?: GcpDatabaseConnection;
  /**
   * The database every workload uses, named outright with its connection secret. It wins over the database this
   * configuration creates, which is still created and kept as declared: workloads can be on another database while it exists.
   */
  workloadDatabase?: GcpWorkloadDatabase;
  /** Custom domains mapped to services. Ownership verification and DNS stay with Hypervibe. */
  domains?: Array<{ domain: string; service: string }>;
  /** Domains this environment previously mapped that are no longer desired. */
  retiredDomains?: string[];
  /** Additional hostnames use a distinct address namespace, including after removal. */
  extraDomains?: string[];
  /** Cloud Storage buckets; the runtime identity gets object access to each, nothing broader. */
  storage?: GcpStorageInput[];
  /** Buckets this environment previously created that are no longer desired. */
  retiredStorage?: string[];
  runtimeServiceAccountEmail?: string;
  /**
   * This project has (or had) services running as their own identity. Their per-bucket grants keep an
   * address mapping even after a service returns to the shared identity, so the removal is reviewable.
   */
  serviceIdentityAddresses?: boolean;
  /**
   * Existing resources Hypervibe itself attempted to create (exact recorded
   * identity and ownership label) that engine state does not track yet.
   */
  adopt?: { databaseInstance?: string; buckets?: string[]; secrets?: string[] };
  /** Environment id stamped on owned resources so adoption can prove ownership. */
  environmentId?: string;
  /** Memorystore Redis owned by the engine; Hypervibe publishes REDIS_URL. */
  cache?: GcpCacheInput;
  /** A cache this environment previously created that is no longer desired. */
  retiredCache?: boolean;
  /** Pub/Sub queues: one topic and one subscription each. */
  queues?: Array<{ name: string; topicId: string; ackDeadlineSeconds?: number }>;
  /** Queues this environment previously created that are no longer desired. */
  retiredQueues?: string[];
  /** One-off job that runs the release (migration) command before services switch images. */
  releaseJob?: GcpCloudRunServiceInput;
  retiredReleaseJob?: boolean;
}

export { engineKey, secretEngineKey, storageEngineKey };

/** Preserve the original shared grant's address and receipt. Secret IDs cannot contain a colon. */
export function runtimeGrantKey(secretId: string, accountId?: string): string {
  return accountId ? `${secretId}:${accountId}` : secretId;
}

export const RELEASE_JOB_KEY = 'release_command';

export function queueEngineKey(name: string): string {
  return `queue_${name.replace(/[^a-z0-9]/g, '_')}`;
}

export interface GcpCacheInput {
  instanceName: string;
  tier: 'BASIC' | 'STANDARD_HA';
  memorySizeGb: number;
  /** Redis version such as "7.2". Omitted for a cache set up before versions were recorded. */
  redisVersion?: string;
  /** VPC network and subnetwork names services use to reach the private Redis address. */
  network: string;
  subnetwork: string;
  /** Wire services (VPC egress + REDIS_URL reference) once Hypervibe has published the URL. */
  wireServices: boolean;
}

export interface GcpStorageInput {
  name: string;
  bucketName: string;
  location: string;
  /** Services that receive the gcs-native-adc-v1 runtime variables. */
  injectInto: string[];
  /**
   * S3-compatible access through Cloud Storage's XML API. The access key itself is a
   * Hypervibe-owned secret referenced by services; only non-secret settings live here.
   */
  s3?: { wired: boolean };
  /** Keep replaced and deleted objects for 30 days. */
  versioning?: boolean;
  /** Allow browsers to send files straight to the bucket with a one-time upload address. */
  browserUploads?: boolean;
  /** Autoclass: Google moves files not read for 30 days to Nearline and back to Standard when read. */
  autoTiering?: boolean;
}

/** How long a replaced or deleted object stays recoverable in a versioned bucket. */
export const STORAGE_VERSION_RETENTION_DAYS = 30;
/**
 * The coldest class Autoclass may use. Nearline (the Autoclass default) is the conservative choice: every
 * class is read instantly, but if tiering is later turned off files keep their class and ordinary charges
 * return, and Nearline has the smallest read fee and the shortest minimum storage time (30 days) of the
 * colder classes. Archive would save more on files never read and cost far more to read or delete afterwards.
 */
export const STORAGE_AUTOCLASS_TERMINAL_CLASS = 'NEARLINE';

/** Variables S3-SDK apps read, pointed at Cloud Storage's S3-compatible endpoint. */
export { S3_COMPATIBLE_SECRET_KEYS } from '../../../../domain/services/gcp-runtime-env.js';

export function domainEngineKey(domain: string, additional = false): string {
  if (additional) return `alias_${createHash('sha256').update(domain.toLowerCase()).digest('hex')}`;
  return `domain_${domain.toLowerCase().replace(/[^a-z0-9]/g, '_')}`;
}

const DOMAIN_PATTERN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export const WORKER_DRAIN_PATH = '/_hypervibe/drain';
export const WORKER_DRAIN_TIMEOUT = '600s';
export const WORKER_FALLBACK_SCHEDULE = '*/5 * * * *';

export function workerWakeQueueName(resourceName: string): string {
  return `${resourceName}-wake`.slice(0, 100);
}

export function workerFallbackScheduleName(resourceName: string): string {
  return `${resourceName}-fallback`.slice(0, 500);
}

export function workerWakeBufferUrl(projectId: string, region: string, resourceName: string): string {
  return `https://cloudtasks.googleapis.com/v2beta3/projects/${projectId}/locations/${region}/queues/${workerWakeQueueName(resourceName)}/tasks:buffer`;
}

function wakerAddresses(key: string): string[] {
  return [`google_workflows_workflow.${key}_waker`, `google_cloud_scheduler_job.${key}_waker`, `google_cloud_run_v2_worker_pool_iam_member.${key}_waker`];
}

function queueWorkerAddresses(key: string, serviceKeys: string[]): string[] {
  return [
    `google_cloud_run_v2_service.${key}`,
    `google_cloud_run_v2_service_iam_member.${key}_invoker`,
    `google_cloud_tasks_queue.${key}_wake`,
    `google_cloud_tasks_queue_iam_member.${key}_enqueuer_runtime`,
    ...serviceKeys.map((serviceKey) => `google_cloud_tasks_queue_iam_member.${key}_enqueuer_service_${serviceKey}`),
    `google_cloud_scheduler_job.${key}_fallback`,
  ];
}

/**
 * The on-demand worker's waker: every minute it counts pending work through
 * the Cloud SQL Data API, as the runtime identity's read-only IAM database
 * user, and sets the worker pool to one instance while work exists and to
 * zero otherwise. If the count cannot be read it keeps one instance running,
 * so work is never stranded.
 */
export function wakerWorkflow(input: Pick<GcpCloudRunEngineInput, 'projectId' | 'region'>, service: Pick<GcpCloudRunServiceInput, 'resourceName' | 'pendingWorkQuery'>, key: string, query: GcpDatabaseConnection['workerQuery']): string {
  const pool = `https://run.googleapis.com/v2/projects/${input.projectId}/locations/${input.region}/workerPools/${service.resourceName}`;
  return JSON.stringify({ main: { steps: [
    { count: { try: { steps: [
      { query: { call: 'http.post', args: {
        url: `https://sqladmin.googleapis.com/v1/projects/${query.projectId}/instances/${query.instanceName}/executeSql`,
        auth: { type: 'OAuth2' },
        body: { database: query.databaseName, sqlStatement: service.pendingWorkQuery, autoIamAuthn: true, rowLimit: '1', application: `hv-waker-${key}`.slice(0, 32) },
      }, result: 'sql' } },
      { read: { assign: [{ pending: '${int(sql.body.results[0].rows[0].values[0].value)}' }, { want: '${if(pending > 0, 1, 0)}' }, { readError: '' }] } },
    ] }, except: { as: 'error', steps: [{ fallback: { assign: [{ pending: -1 }, { want: 1 }, { readError: '${default(map.get(error, "message"), "the pending-work query failed")}' }] } }] } } },
    { current: { call: 'http.get', args: { url: pool, auth: { type: 'OAuth2' } }, result: 'observed' } },
    // The result records what was read, so hv_status can tell real work from a failed read (pending -1).
    { report: { assign: [{ outcome: { instances: '${want}', pendingWork: '${pending}', readError: '${readError}' } }] } },
    { compare: { switch: [{ condition: '${default(map.get(observed.body.scaling, "manualInstanceCount"), 0) == want}', return: '${outcome}' }] } },
    { scale: { call: 'http.patch', args: {
      url: `${pool}?updateMask=scaling.manualInstanceCount`,
      auth: { type: 'OAuth2' },
      body: { scaling: { scalingMode: 'MANUAL', manualInstanceCount: '${want}' } },
    } } },
    { done: { return: '${outcome}' } },
  ] } });
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function gcpWorkloadLabel(logicalName: string): string {
  return engineKey(logicalName).replace(/_/g, '-');
}

type CloudRunPlanRow = {
  address: string;
  deposed?: string;
  change: { actions: string[]; before: Record<string, unknown> | null };
};

/**
 * Only a refreshed plan knows whether omitting revision scaling would retain a
 * paid minimum, or whether an already-released scheduled job is currently paused
 * and needs an explicit `paused: false` to resume.
 */
export async function planWithCloudRunRevisionMinimums<T>(services: GcpCloudRunServiceInput[],
  plan: (verify: (shownPlan: unknown) => boolean) => Promise<T>): Promise<T> {
  const defaults = services.filter(service => service.workload === 'web'
    && (service.minInstances ?? (service.alwaysOn ? 1 : 0)) === 0 && service.maxInstances === undefined);
  const activeJobs = services.filter(service => service.workload === 'job' && service.cronPaused !== true);
  let replan = false;
  const verify = (shown: unknown) => {
    const { resource_changes } = shown as { resource_changes?: CloudRunPlanRow[] };
    let changed = false;
    for (const service of defaults) {
      const address = `google_cloud_run_v2_service.${engineKey(service.logicalName)}`;
      const row = resource_changes?.find(change => change.address === address && !change.deposed);
      const before = row?.change.before as { template?: Array<{ scaling?: Array<{ min_instance_count: number | null }> }> } | null | undefined;
      const creating = before === null && row?.change.actions.includes('create');
      const scaling = creating ? [] : before?.template?.[0]?.scaling;
      if (!Array.isArray(scaling) || scaling.length > 1) throw new Error('Missing prior Cloud Run revision scaling.');
      const minimum = scaling.length === 0 ? 0 : scaling[0]?.min_instance_count;
      if (minimum !== null && (typeof minimum !== 'number' || !Number.isInteger(minimum) || minimum < 0)) {
        throw new Error('Invalid prior Cloud Run revision minimum.');
      }
      if (((minimum ?? 0) > 0) !== ((service.observedMinInstances ?? 0) > 0)) {
        service.observedMinInstances = minimum ?? 0;
        changed = true;
      }
    }
    for (const service of activeJobs) {
      const key = engineKey(service.logicalName);
      const jobRow = resource_changes?.find(change => change.address === `google_cloud_run_v2_job.${key}` && !change.deposed);
      const scheduleRow = resource_changes?.find(change => change.address === `google_cloud_scheduler_job.${key}_schedule` && !change.deposed);
      // A job create or replacement starts on the holding image (ignore_changes does not carry across create),
      // so only treat the job as running a released image when the existing job resource is preserved in place.
      const jobPreserved = Boolean(jobRow)
        && !jobRow!.change.actions.includes('create')
        && !jobRow!.change.actions.includes('delete');
      const jobBefore = jobPreserved
        ? jobRow!.change.before as { template?: Array<{ template?: Array<{ containers?: Array<{ image?: unknown }> }> }> } | null | undefined
        : null;
      const beforeJobImage = typeof jobBefore?.template?.[0]?.template?.[0]?.containers?.[0]?.image === 'string'
        ? jobBefore.template[0].template[0].containers[0].image
        : null;
      const scheduleBefore = scheduleRow?.change.before as { paused?: unknown } | null | undefined;
      const beforeSchedulePaused = typeof scheduleBefore?.paused === 'boolean' ? scheduleBefore.paused : null;
      const needsResume = gcpCronScheduleNeedsResume({
        cronPaused: service.cronPaused,
        beforeJobImage,
        beforeSchedulePaused,
      });
      if (needsResume !== Boolean(service.observedPausedSchedule)) {
        service.observedPausedSchedule = needsResume ? true : undefined;
        changed = true;
      }
    }
    replan = changed;
    return !changed;
  };
  // A rejected candidate is never saved. Recheck the refreshed state in the second plan too.
  const first = await plan(verify);
  return replan ? plan(verify) : first;
}

function assertImmutableImage(image: string): void {
  if (!/@sha256:[0-9a-f]{64}$/.test(image)) {
    throw new Error('Cloud Run images managed by the engine must be pinned by digest (image@sha256:...).');
  }
}

const EXTENSION_ACCELERATOR_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const EXTENSION_TIMEOUT_PATTERN = /^([1-9][0-9]*)s$/;
const EXTENSION_LIMIT_KEY_PATTERN = /^[a-z0-9.-]+\/[a-z0-9-]+$/;
const EXTENSION_INVOKER_KEY_PATTERN = /^[a-z0-9_]{1,32}$/;
const EXTENSION_INVOKER_MEMBER_PATTERN = /^(?:serviceAccount|user|group):[^\s]+@[^\s]+\.[^\s]+$/;

interface ResolvedGcpServiceExtensions {
  templateNodeSelector?: Array<{ accelerator: string }>;
  gpuZonalRedundancyDisabled?: boolean;
  timeout?: string;
  resourceLimits: Record<string, string>;
  cpuIdle?: boolean;
  startupProbe?: {
    initial_delay_seconds?: number;
    period_seconds?: number;
    timeout_seconds?: number;
    failure_threshold?: number;
  };
  invokers: Array<{ iamKey: string; actionId: string; member: string; displayName: string }>;
  costAttributes: string[];
}

function resolveGcpServiceExtensions(
  input: GcpCloudRunEngineInput,
  service: GcpCloudRunServiceInput,
  serviceKey: string,
): ResolvedGcpServiceExtensions {
  const result: ResolvedGcpServiceExtensions = {
    resourceLimits: {},
    invokers: [],
    costAttributes: [],
  };
  const entries = Object.entries(service.extensions ?? {}).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return result;

  const seenInvokerKeys = new Set<string>();
  for (const [extName, rawConfig] of entries) {
    const registered = getPluginServiceExtension(extName);
    if (!registered) {
      const pkg = recommendedPluginPackageForExtension(extName);
      throw new Error(
        `Service ${service.logicalName} declares extension "${extName}", which is not provided by any installed Hypervibe plugin. Install it with "hypervibe plugin add ${pkg}" before planning or applying.`
      );
    }
    const { extension } = registered;
    if (!extension.hostingProviders.includes('cloudrun') || !extension.gcpCloudRun) {
      throw new Error(`Service extension "${extName}" on service ${service.logicalName} does not support Cloud Run infrastructure generation.`);
    }
    if (service.workload !== 'web') {
      throw new Error(`Service extension "${extName}" on service ${service.logicalName} applies only to Cloud Run web services.`);
    }
    const config = extension.configSchema.parse(rawConfig);
    const patch: PluginGcpCloudRunServicePatch = extension.gcpCloudRun({
      projectId: input.projectId,
      region: input.region,
      serviceKey,
      logicalName: service.logicalName,
      resourceName: service.resourceName,
      workload: service.workload,
      public: service.public,
      cpu: service.cpu,
      memory: service.memory,
      minInstances: service.minInstances,
      maxInstances: service.maxInstances,
      concurrency: service.concurrency,
      alwaysOn: service.alwaysOn,
      healthCheckPath: service.healthCheckPath,
      config,
    });
    if (patch.template?.node_selector) {
      if (!Array.isArray(patch.template.node_selector) || patch.template.node_selector.length === 0) {
        throw new Error(`Service extension "${extName}" returned an empty node_selector.`);
      }
      for (const selector of patch.template.node_selector) {
        if (!EXTENSION_ACCELERATOR_PATTERN.test(selector.accelerator)) {
          throw new Error(`Service extension "${extName}" returned an invalid accelerator "${selector.accelerator}".`);
        }
      }
      result.templateNodeSelector = patch.template.node_selector.map((s) => ({ accelerator: s.accelerator }));
    }
    if (patch.template?.gpu_zonal_redundancy_disabled !== undefined) {
      if (typeof patch.template.gpu_zonal_redundancy_disabled !== 'boolean') {
        throw new Error(`Service extension "${extName}" returned a non-boolean gpu_zonal_redundancy_disabled.`);
      }
      result.gpuZonalRedundancyDisabled = patch.template.gpu_zonal_redundancy_disabled;
    }
    if (patch.template?.timeout !== undefined) {
      const match = EXTENSION_TIMEOUT_PATTERN.exec(patch.template.timeout);
      const secs = match ? Number(match[1]) : 0;
      if (!match || secs < 1 || secs > 3600) {
        throw new Error(`Service extension "${extName}" returned an invalid Cloud Run timeout "${patch.template.timeout}".`);
      }
      result.timeout = patch.template.timeout;
    }
    if (patch.container?.resourceLimits) {
      for (const [limitKey, limitVal] of Object.entries(patch.container.resourceLimits)) {
        if (limitKey === 'cpu' || limitKey === 'memory' || !EXTENSION_LIMIT_KEY_PATTERN.test(limitKey)) {
          throw new Error(`Service extension "${extName}" returned disallowed resource limit key "${limitKey}".`);
        }
        if (typeof limitVal !== 'string' || !/^[1-9][0-9]*$/.test(limitVal)) {
          throw new Error(`Service extension "${extName}" returned invalid resource limit value "${limitVal}" for "${limitKey}".`);
        }
        result.resourceLimits[limitKey] = limitVal;
      }
    }
    if (patch.container?.cpuIdle !== undefined) {
      if (typeof patch.container.cpuIdle !== 'boolean') {
        throw new Error(`Service extension "${extName}" returned a non-boolean cpuIdle.`);
      }
      result.cpuIdle = patch.container.cpuIdle;
    }
    if (patch.container?.startupProbe) {
      const probe = patch.container.startupProbe;
      const merged: NonNullable<ResolvedGcpServiceExtensions['startupProbe']> = {};
      if (probe.initialDelaySeconds !== undefined) {
        if (!Number.isInteger(probe.initialDelaySeconds) || probe.initialDelaySeconds < 0 || probe.initialDelaySeconds > 240) {
          throw new Error(`Service extension "${extName}" returned invalid startupProbe.initialDelaySeconds.`);
        }
        merged.initial_delay_seconds = probe.initialDelaySeconds;
      }
      if (probe.periodSeconds !== undefined) {
        if (!Number.isInteger(probe.periodSeconds) || probe.periodSeconds < 1 || probe.periodSeconds > 240) {
          throw new Error(`Service extension "${extName}" returned invalid startupProbe.periodSeconds.`);
        }
        merged.period_seconds = probe.periodSeconds;
      }
      if (probe.timeoutSeconds !== undefined) {
        if (!Number.isInteger(probe.timeoutSeconds) || probe.timeoutSeconds < 1 || probe.timeoutSeconds > 240) {
          throw new Error(`Service extension "${extName}" returned invalid startupProbe.timeoutSeconds.`);
        }
        merged.timeout_seconds = probe.timeoutSeconds;
      }
      if (probe.failureThreshold !== undefined) {
        if (!Number.isInteger(probe.failureThreshold) || probe.failureThreshold < 1 || probe.failureThreshold > 60) {
          throw new Error(`Service extension "${extName}" returned invalid startupProbe.failureThreshold.`);
        }
        merged.failure_threshold = probe.failureThreshold;
      }
      result.startupProbe = merged;
    }
    if (patch.invokerMembers) {
      const extSafeKey = extName.replace(/[^a-z0-9]/g, '_');
      for (const invoker of patch.invokerMembers) {
        if (!EXTENSION_INVOKER_KEY_PATTERN.test(invoker.key)) {
          throw new Error(`Service extension "${extName}" returned an invalid invoker key "${invoker.key}".`);
        }
        if (!EXTENSION_INVOKER_MEMBER_PATTERN.test(invoker.member)) {
          throw new Error(`Service extension "${extName}" returned an invalid or overly broad invoker member "${invoker.member}".`);
        }
        const iamKey = `${serviceKey}_ext_${extSafeKey}_${invoker.key}`;
        if (seenInvokerKeys.has(iamKey)) {
          throw new Error(`Service extension "${extName}" declared duplicate invoker key "${invoker.key}".`);
        }
        seenInvokerKeys.add(iamKey);
        result.invokers.push({
          iamKey,
          actionId: `service-invoker:${service.logicalName}:${extName}:${invoker.key}`,
          member: invoker.member,
          displayName: invoker.displayName.trim() || `Private invoker for ${service.logicalName}`,
        });
      }
    }
    if (patch.costAttributes) {
      for (const attr of patch.costAttributes) {
        if (typeof attr === 'string' && attr.trim()) result.costAttributes.push(attr.trim());
      }
    }
  }
  return result;
}

function serviceResource(
  input: GcpCloudRunEngineInput,
  service: GcpCloudRunServiceInput,
  connection: GcpDatabaseConnection | undefined,
  resolvedExtensions?: ResolvedGcpServiceExtensions,
): Record<string, unknown> {
  assertImmutableImage(service.initialImage);
  if (!service.runtimeServiceAccountEmail.endsWith(`@${input.projectId}.iam.gserviceaccount.com`)) {
    throw new Error(`Runtime identity for ${service.logicalName} must belong to project ${input.projectId}.`);
  }
  const plain = Object.entries(service.env ?? {});
  const secret = Object.entries(service.secretEnv ?? {});
  for (const [name] of [...plain, ...secret]) {
    if (!ENV_NAME.test(name) || CLOUD_RUN_RESERVED_ENV.has(name)) throw new Error(`Environment variable ${name} cannot be managed for ${service.logicalName}.`);
  }
  const duplicate = plain.find(([name]) => name in (service.secretEnv ?? {}));
  if (duplicate) throw new Error(`Environment variable ${duplicate[0]} is declared both as a value and as a secret.`);

  const env = [
    ...plain.sort(([a], [b]) => a.localeCompare(b)).map(([name, value]) => ({ name, value })),
    ...secret.sort(([a], [b]) => a.localeCompare(b)).map(([name, ref]) => {
      if (!/^[A-Za-z0-9_-]{1,255}$/.test(ref.secretId) || !/^(latest|[1-9][0-9]*)$/.test(ref.version)) {
        throw new Error(`Secret reference for ${name} is invalid.`);
      }
      return { name, value_source: [{ secret_key_ref: [{ secret: (input.secrets ?? []).some((entry) => entry.secretId === ref.secretId) ? `\${google_secret_manager_secret.${secretEngineKey(ref.secretId)}.secret_id}` : ref.secretId, version: ref.version }] }] };
    }),
  ];
  const isQueueWorker = service.workload === 'worker' && service.queueOnDemand === true;
  const isWorker = service.workload === 'worker' && !isQueueWorker;
  const minInstances = isQueueWorker ? 0 : service.minInstances ?? (isWorker || service.alwaysOn ? 1 : 0);
  const maxInstances = isQueueWorker ? service.maxInstances ?? 1 : service.maxInstances;
  // The provider retains an existing minimum when the optional/computed block is omitted.
  // Cloud Run omits the block after clearing it, so emit zero only while it is needed.
  const configureScaling = minInstances !== 0 || maxInstances !== undefined || (service.observedMinInstances ?? 0) > 0;
  const queueWorkers = input.services.filter((entry) => entry.workload === 'worker' && entry.queueOnDemand === true);
  if (queueWorkers.length) {
    const wakeEntries: Array<[string, string]> = [
      ...(queueWorkers.length === 1 ? [[WORKER_WAKE_URL_KEY, workerWakeBufferUrl(input.projectId, input.region, queueWorkers[0]!.resourceName)] as [string, string]] : []),
      ...queueWorkers.map((entry): [string, string] => [workerWakeUrlEnvName(entry.logicalName), workerWakeBufferUrl(input.projectId, input.region, entry.resourceName)]),
    ];
    for (const [name, value] of wakeEntries) {
      if (env.some((entry) => entry.name === name)) throw new Error(`Environment variable ${name} conflicts with on-demand worker wake URL.`);
      env.push({ name, value });
    }
  }
  const buckets = (input.storage ?? []).filter((bucket) => bucket.injectInto.includes(service.logicalName));
  if (buckets.length > 1) throw new Error(`Service ${service.logicalName} can receive only one bucket's variables.`);
  for (const bucket of buckets) {
    const reference = `\${google_storage_bucket.${storageEngineKey(bucket.name)}.name}`;
    const nativeEnv: GcpStorageEnv = {
      OBJECT_STORAGE_PROVIDER: 'gcs', OBJECT_STORAGE_BUCKET: reference,
      GOOGLE_CLOUD_PROJECT: input.projectId, GOOGLE_CLOUD_STORAGE_BUCKET: reference,
    };
    const s3Env = bucket.s3?.wired ? {
      AWS_ENDPOINT_URL: 'https://storage.googleapis.com', AWS_DEFAULT_REGION: 'auto',
      AWS_S3_BUCKET_NAME: reference, AWS_S3_URL_STYLE: 'path',
      // Cloud Storage's S3 API does not accept the AWS SDK's newer default checksum headers.
      AWS_REQUEST_CHECKSUM_CALCULATION: 'WHEN_REQUIRED', AWS_RESPONSE_CHECKSUM_VALIDATION: 'WHEN_REQUIRED',
    } satisfies GcpS3StorageEnv : {};
    for (const [name, value] of Object.entries({ ...nativeEnv, ...s3Env })) {
      const existing = env.find((entry) => entry.name === name);
      if (existing) {
        if (name === 'GOOGLE_CLOUD_PROJECT' && 'value' in existing && existing.value === value) continue;
        throw new Error(`Environment variable ${name} conflicts with storage ${bucket.name}.`);
      }
      env.push({ name, value });
    }
  }
  const wired = connection?.wireServices === true;
  if (wired && connection) {
    // The socket path and connection name are infrastructure facts; the credential is a secret reference.
    env.push({ name: 'CLOUD_SQL_CONNECTION_NAME', value: connection.connectionName });
    env.push({ name: 'PGHOST', value: `/cloudsql/${connection.connectionName}` });
  }
  const startupProbeConfig = !isWorker && service.healthCheckPath
    ? [{
      http_get: [{ path: service.healthCheckPath }],
      failure_threshold: resolvedExtensions?.startupProbe?.failure_threshold ?? 10,
      period_seconds: resolvedExtensions?.startupProbe?.period_seconds ?? 3,
      ...(resolvedExtensions?.startupProbe?.initial_delay_seconds !== undefined
        ? { initial_delay_seconds: resolvedExtensions.startupProbe.initial_delay_seconds } : {}),
      ...(resolvedExtensions?.startupProbe?.timeout_seconds !== undefined
        ? { timeout_seconds: resolvedExtensions.startupProbe.timeout_seconds } : {}),
    }]
    : undefined;
  const container: Record<string, unknown> = {
    image: service.initialImage,
    ...(isWorker ? {} : { ports: [{ container_port: service.port ?? 8080 }] }),
    resources: [{
      limits: {
        cpu: service.cpu ?? '1',
        memory: service.memory ?? '512Mi',
        ...(resolvedExtensions?.resourceLimits ?? {}),
      },
      // CPU is released between requests unless the service must keep working in the background or an extension sets cpuIdle.
      cpu_idle: resolvedExtensions?.cpuIdle ?? (!isWorker && !service.alwaysOn),
    }],
    ...(env.length ? { env } : {}),
    ...(wired ? { volume_mounts: [{ name: 'cloudsql', mount_path: '/cloudsql' }] } : {}),
    ...(startupProbeConfig ? { startup_probe: startupProbeConfig } : {}),
  };
  return {
    name: service.resourceName,
    project: input.projectId,
    location: input.region,
    ingress: isWorker || isQueueWorker ? 'INGRESS_TRAFFIC_INTERNAL_ONLY'
      : input.httpsLoadBalancer?.loadBalancerOnly && input.httpsLoadBalancer.service === service.logicalName
        ? 'INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER' : 'INGRESS_TRAFFIC_ALL',
    ...(service.iap && { iap_enabled: true }),
    // Hypervibe's approval gate governs deletion; provider-side protection would block approved teardown.
    deletion_protection: false,
    labels: { 'managed-by': 'hypervibe', 'hv-service': gcpWorkloadLabel(service.logicalName),
      ...((input.spendWarning || input.labelForBillingExport) && input.environmentId ? { 'hv-environment': input.environmentId.toLowerCase() } : {}) },
    template: [{
      service_account: service.runtimeServiceAccountEmail,
      ...(isQueueWorker ? { timeout: WORKER_DRAIN_TIMEOUT, max_instance_request_concurrency: 1 }
        : {
          ...(resolvedExtensions?.timeout ? { timeout: resolvedExtensions.timeout } : {}),
          ...(service.concurrency !== undefined ? { max_instance_request_concurrency: service.concurrency } : {}),
        }),
      ...(resolvedExtensions?.templateNodeSelector ? { node_selector: resolvedExtensions.templateNodeSelector } : {}),
      ...(resolvedExtensions?.gpuZonalRedundancyDisabled !== undefined
        ? { gpu_zonal_redundancy_disabled: resolvedExtensions.gpuZonalRedundancyDisabled } : {}),
      ...(configureScaling ? { scaling: [{
        min_instance_count: minInstances,
        ...(maxInstances !== undefined ? { max_instance_count: maxInstances } : {}),
      }] } : {}),
      containers: [container],
      ...(wired ? { volumes: [{ name: 'cloudsql', cloud_sql_instance: [{ instances: [connection!.connectionName] }] }] } : {}),
      // Direct VPC egress reaches the private Redis address; everything else still leaves normally.
      ...(input.cache?.wireServices ? { vpc_access: [{
        network_interfaces: [{ network: input.cache.network, subnetwork: input.cache.subnetwork }],
        egress: 'PRIVATE_RANGES_ONLY',
      }] } : {}),
    }],
    lifecycle: [{
      // Narrow release ownership: the running image, the command that starts it
      // (it only makes sense with the app's image, never the placeholder a service
      // is created with) and the client markers gcloud/CI stamp on deploy belong
      // to the release writer. Every other template field remains engine-managed,
      // so infrastructure changes keep the deployed image instead of rolling back.
      ignore_changes: ['template[0].containers[0].image', 'template[0].containers[0].command', 'template[0].containers[0].args', 'client', 'client_version'],
    }],
  };
}

/**
 * An always-on background worker: a Cloud Run worker pool. Unlike a service it
 * receives no requests and needs no listening port or startup probe.
 */
function workerPoolResource(input: GcpCloudRunEngineInput, service: GcpCloudRunServiceInput, connection: GcpDatabaseConnection | undefined): Record<string, unknown> {
  const base = serviceResource(input, service, connection) as { labels: unknown; template: Array<Record<string, unknown>>; lifecycle: unknown };
  const template = base.template[0]!;
  const container = { ...(template.containers as Array<Record<string, unknown>>)[0] };
  const resources = (container.resources as Array<Record<string, unknown>>)[0]!;
  container.resources = [{ limits: resources.limits }];
  return {
    name: service.resourceName,
    project: input.projectId,
    location: input.region,
    deletion_protection: false,
    labels: base.labels,
    // An on-demand pool starts at zero; its waker owns the instance count afterwards.
    scaling: [{ scaling_mode: 'MANUAL', manual_instance_count: service.pendingWorkQuery ? 0 : service.minInstances ?? 1 }],
    template: [{
      service_account: template.service_account,
      containers: [container],
      ...(template.volumes ? { volumes: template.volumes } : {}),
      ...(template.vpc_access ? { vpc_access: template.vpc_access } : {}),
    }],
    lifecycle: service.pendingWorkQuery
      ? [{ ignore_changes: [...((base.lifecycle as Array<{ ignore_changes: string[] }>)[0]!.ignore_changes), 'scaling[0].manual_instance_count'] }]
      : base.lifecycle,
  };
}

function jobAddresses(key: string): string[] {
  return [`google_cloud_run_v2_job.${key}`, `google_cloud_scheduler_job.${key}_schedule`, `google_cloud_run_v2_job_iam_member.${key}_invoker`];
}

/**
 * A scheduled workload: a Cloud Run job with the same runtime identity,
 * configuration, secrets and database wiring as services, a Cloud Scheduler
 * trigger authenticated as the runtime identity, and permission for that
 * identity to start exactly this job.
 */
function addScheduledJob(
  input: GcpCloudRunEngineInput,
  service: GcpCloudRunServiceInput,
  key: string,
  jobs: Record<string, unknown>,
  schedules: Record<string, unknown>,
  jobIam: Record<string, unknown>,
  connection: GcpDatabaseConnection | undefined,
): void {
  const scheduled = service.workload === 'job';
  if (scheduled && (!service.schedule || !/^(\S+\s+){4}\S+$/.test(service.schedule.trim()))) throw new Error(`Scheduled job ${service.logicalName} needs a five-field cron schedule.`);
  if (!service.jobCommand?.trim()) throw new Error(`Scheduled job ${service.logicalName} needs an explicit command (startCommand).`);
  // Reuse the service builder for env, secrets and database wiring, then reshape it as a job.
  const base = serviceResource(input, { ...service, workload: 'worker' }, connection) as { labels: unknown; template: Array<Record<string, unknown>> };
  const template = base.template[0]!;
  const container = { ...(template.containers as Array<Record<string, unknown>>)[0] };
  const resources = (container.resources as Array<Record<string, unknown>>)[0]!;
  container.resources = [{ limits: resources.limits }];
  container.command = ['/bin/sh'];
  container.args = ['-lc', service.jobCommand.trim()];
  jobs[key] = {
    name: service.resourceName,
    project: input.projectId,
    location: input.region,
    deletion_protection: false,
    labels: base.labels,
    template: [{
      template: [{
        service_account: service.runtimeServiceAccountEmail,
        // A one-off release command (migrations) is never re-run by Cloud Run itself; a scheduled job keeps one retry.
        max_retries: key === RELEASE_JOB_KEY ? 0 : 1,
        timeout: '3600s',
        containers: [container],
        ...(template.volumes ? { volumes: template.volumes } : {}),
        ...(template.vpc_access ? { vpc_access: template.vpc_access } : {}),
      }],
    }],
    lifecycle: [{ ignore_changes: ['template[0].template[0].containers[0].image', 'client', 'client_version'] }],
  };
  if (!scheduled) return;
  const schedulePolicy = gcpCronScheduleTofuPolicy({
    cronPaused: service.cronPaused,
    observedResumeNeeded: service.observedPausedSchedule,
  });
  schedules[`${key}_schedule`] = {
    name: `${service.resourceName}-schedule`.slice(0, 500),
    project: input.projectId,
    region: input.region,
    schedule: service.schedule!.trim(),
    time_zone: service.timeZone ?? 'UTC',
    attempt_deadline: '320s',
    http_target: [{
      http_method: 'POST',
      uri: `https://run.googleapis.com/v2/projects/${input.projectId}/locations/${input.region}/jobs/\${google_cloud_run_v2_job.${key}.name}:run`,
      headers: { 'Content-Type': 'application/json' },
      body: Buffer.from('{}').toString('base64'),
      oauth_token: [{ service_account_email: service.runtimeServiceAccountEmail, scope: 'https://www.googleapis.com/auth/cloud-platform' }],
    }],
    // A job is created before its first release, on an image that cannot run its command, and every scheduled run
    // until that release failed (observed live on 2026-12-01). The schedule is created paused and the first
    // release switches it on. When cronPaused is true, or when resuming an already-released paused job,
    // OpenTofu owns the paused switch directly without ignore_changes.
    paused: schedulePolicy.paused,
    ...(schedulePolicy.ignorePausedChanges ? { lifecycle: [{ ignore_changes: ['paused'] }] } : {}),
  };
  jobIam[`${key}_invoker`] = {
    project: input.projectId,
    location: input.region,
    name: `\${google_cloud_run_v2_job.${key}.name}`,
    role: 'roles/run.invoker',
    member: `serviceAccount:${service.runtimeServiceAccountEmail}`,
  };
}

export function buildCloudRunConfiguration(given: GcpCloudRunEngineInput): EngineConfiguration {
  const input = workloadsOnNamedDatabase(given);
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(input.projectId)) throw new Error('GCP project id is invalid.');
  if (!/^[a-z]+-[a-z]+[0-9]$/.test(input.region)) throw new Error('GCP region is invalid.');
  const services: Record<string, unknown> = {};
  const iam: Record<string, unknown> = {};
  const resources: Record<string, EngineResourceMapping> = {};
  const warning = input.spendWarning;
  if (warning || input.retireSpendWarning) {
    const budget = budgetMapping(warning, 'in the billing account currency');
    resources['google_billing_budget.environment'] = budget;
    resources['google_monitoring_notification_channel.budget_owner'] = budget;
  }
  if (warning && !input.environmentId) throw new Error('The monthly warning requires an environment identity.');
  const seen = new Set<string>();
  const connection = input.workloadDatabase?.connection ?? dedicatedDatabaseConnection(input.projectId, input.database) ?? input.databaseConnection;
  if (connection?.hostEnvironment) {
    const { gcpProjectId, instanceName, region } = connection.hostEnvironment;
    if (gcpProjectId === input.projectId || region !== input.region || connection.connectionName !== [gcpProjectId, region, instanceName].join(':')
      || connection.workerQuery.projectId !== gcpProjectId || connection.workerQuery.instanceName !== instanceName
      || connection.workerQuery.databaseName === 'app' || connection.workerQuery.databaseName === 'postgres') {
      throw new Error('The workload socket and the worker query must target the same reviewed cross-project instance and the consumer database.');
    }
  }
  const onDemand = input.services.some((service) => service.workload === 'worker' && service.pendingWorkQuery);
  const jobs: Record<string, unknown> = {};
  const schedules: Record<string, unknown> = {};
  const jobIam: Record<string, unknown> = {};
  const workerPools: Record<string, unknown> = {};
  const workflows: Record<string, unknown> = {};
  const poolIam: Record<string, unknown> = {};
  const taskQueues: Record<string, unknown> = {};
  const taskQueueIam: Record<string, unknown> = {};
  const retainedQueueWorkers = new Set(input.retainedQueueWorkers ?? []);
  for (const name of new Set([...(input.retainedWebServices ?? []), ...input.services.filter(s => s.iap).map(s => s.logicalName)])) {
    resources['google_cloud_run_v2_service_iam_member.' + engineKey(name) + '_iap'] = {
      actionId: 'iap-invoker:' + name, kind: 'service', name: 'Google sign-in for ' + name, requiresConfirm: true,
    };
  }
  const scopedIdentityKeys = input.serviceIdentityAddresses
    ? [...new Set([...input.services.map((entry) => engineKey(entry.logicalName)), ...(input.retiredServices ?? []).map(engineKey)])]
    : [...new Set(input.services.filter((entry) => entry.runtimeServiceAccountEmail !== input.runtimeServiceAccountEmail).map((entry) => engineKey(entry.logicalName)))];
  for (const service of input.services) {
    const key = engineKey(service.logicalName);
    if (seen.has(key)) throw new Error(`Duplicate engine address for service ${service.logicalName}.`);
    if (service.iap && (service.workload !== 'web' || service.public !== false)) {
      throw new Error('Google browser access requires a private web service.');
    }
    seen.add(key);
    const mapping: EngineResourceMapping = {
      actionId: `service:${service.logicalName}`, kind: 'service', name: service.logicalName, billable: true,
      costAttributes: service.workload === 'job'
        ? ['template.*.template.*.containers.*.resources.*.limits.cpu', 'template.*.template.*.containers.*.resources.*.limits.memory']
        : ['template.*.containers.*.resources.*.limits.cpu', 'template.*.containers.*.resources.*.limits.memory',
          'template.*.containers.*.resources.*.cpu_idle', 'template.*.scaling.*.min_instance_count',
          'template.*.scaling.*.max_instance_count', 'scaling.*.manual_instance_count'],
    };
    if (service.workload === 'job') {
      addScheduledJob(input, service, key, jobs, schedules, jobIam, connection);
      for (const address of jobAddresses(key)) resources[address] = mapping;
      continue;
    }
    if (service.workload === 'worker') {
      if (service.queueOnDemand) {
        if (!input.runtimeServiceAccountEmail) throw new Error(`Queue-triggered worker ${service.logicalName} requires the environment runtime identity.`);
        services[key] = serviceResource(input, service, connection);
        iam[`${key}_invoker`] = {
          project: input.projectId,
          location: input.region,
          name: `\${google_cloud_run_v2_service.${key}.name}`,
          role: 'roles/run.invoker',
          member: `serviceAccount:${service.runtimeServiceAccountEmail}`,
        };
        taskQueues[`${key}_wake`] = {
          name: workerWakeQueueName(service.resourceName),
          project: input.projectId,
          location: input.region,
          rate_limits: [{ max_concurrent_dispatches: service.maxInstances ?? 1, max_dispatches_per_second: Math.max(1, service.maxInstances ?? 1) }],
          retry_config: [{ max_attempts: 3, min_backoff: '10s', max_backoff: '60s' }],
          http_target: [{
            http_method: 'POST',
            uri_override: [{
              scheme: 'HTTPS',
              host: `\${trimsuffix(trimprefix(google_cloud_run_v2_service.${key}.uri, "https://"), "/")}`,
              path_override: [{ path: WORKER_DRAIN_PATH }],
              uri_override_enforce_mode: 'ALWAYS',
            }],
            oidc_token: [{
              service_account_email: service.runtimeServiceAccountEmail,
              audience: `\${google_cloud_run_v2_service.${key}.uri}`,
            }],
          }],
        };
        taskQueueIam[`${key}_enqueuer_runtime`] = {
          project: input.projectId,
          location: input.region,
          name: `\${google_cloud_tasks_queue.${key}_wake.name}`,
          role: 'roles/cloudtasks.enqueuer',
          member: `serviceAccount:${input.runtimeServiceAccountEmail}`,
        };
        for (const caller of input.services) {
          if (caller.runtimeServiceAccountEmail === input.runtimeServiceAccountEmail) continue;
          const callerKey = engineKey(caller.logicalName);
          taskQueueIam[`${key}_enqueuer_service_${callerKey}`] = {
            project: input.projectId,
            location: input.region,
            name: `\${google_cloud_tasks_queue.${key}_wake.name}`,
            role: 'roles/cloudtasks.enqueuer',
            member: `serviceAccount:${caller.runtimeServiceAccountEmail}`,
          };
        }
        schedules[`${key}_fallback`] = {
          name: workerFallbackScheduleName(service.resourceName),
          project: input.projectId,
          region: input.region,
          schedule: WORKER_FALLBACK_SCHEDULE,
          time_zone: 'Etc/UTC',
          attempt_deadline: '60s',
          http_target: [{
            http_method: 'POST',
            uri: `https://cloudtasks.googleapis.com/v2beta3/projects/${input.projectId}/locations/${input.region}/queues/\${google_cloud_tasks_queue.${key}_wake.name}/tasks:buffer`,
            oauth_token: [{ service_account_email: input.runtimeServiceAccountEmail, scope: 'https://www.googleapis.com/auth/cloud-platform' }],
          }],
          // Paused on creation so the holding image is never called before the first release switches it on.
          paused: true,
          lifecycle: [{ ignore_changes: ['paused'] }],
        };
        for (const address of [...queueWorkerAddresses(key, scopedIdentityKeys), `google_cloud_run_v2_worker_pool.${key}`, ...wakerAddresses(key)]) {
          resources[address] = mapping;
        }
        continue;
      }
      workerPools[key] = workerPoolResource(input, service, connection);
      resources[`google_cloud_run_v2_worker_pool.${key}`] = mapping;
      for (const address of wakerAddresses(key)) resources[address] = mapping;
      if (retainedQueueWorkers.has(service.logicalName)) {
        for (const address of queueWorkerAddresses(key, scopedIdentityKeys)) resources[address] = mapping;
      }
      if (service.pendingWorkQuery) {
        if (!connection) throw new Error(`Worker ${service.logicalName} counts pending work in the database, so it needs one.`);
        // The waker acts as the pool's identity and reads the database as the shared identity's login.
        if (service.runtimeServiceAccountEmail !== input.runtimeServiceAccountEmail) throw new Error(`On-demand worker ${service.logicalName} must run as the shared runtime identity.`);
        workflows[`${key}_waker`] = {
          name: `${service.resourceName}-waker`.slice(0, 64),
          project: input.projectId,
          region: input.region,
          description: `Scales worker ${service.logicalName} between 0 and 1 instance from its pending work.`,
          service_account: service.runtimeServiceAccountEmail,
          deletion_protection: false,
          labels: { 'managed-by': 'hypervibe', ...(input.environmentId ? { 'hv-environment': input.environmentId.toLowerCase() } : {}) },
          // OpenTofu consumes the extra dollar; Google stores the original workflow expressions.
          source_contents: wakerWorkflow(input, service, key, connection.workerQuery).replaceAll('${', () => '$${'),
        };
        schedules[`${key}_waker`] = {
          name: `${service.resourceName}-waker`.slice(0, 500),
          project: input.projectId,
          region: input.region,
          schedule: '* * * * *',
          time_zone: 'Etc/UTC',
          attempt_deadline: '60s',
          http_target: [{
            http_method: 'POST',
            uri: `https://workflowexecutions.googleapis.com/v1/\${google_workflows_workflow.${key}_waker.id}/executions`,
            body: Buffer.from('{}').toString('base64'),
            headers: { 'Content-Type': 'application/json' },
            oauth_token: [{ service_account_email: input.schedulerServiceAccountEmail ?? service.runtimeServiceAccountEmail, scope: 'https://www.googleapis.com/auth/cloud-platform' }],
          }],
        };
        poolIam[`${key}_waker`] = {
          project: input.projectId,
          location: input.region,
          name: `\${google_cloud_run_v2_worker_pool.${key}.name}`,
          role: 'roles/run.developer',
          member: `serviceAccount:${service.runtimeServiceAccountEmail}`,
        };
      }
      continue;
    }
    const resolvedExtensions = resolveGcpServiceExtensions(input, service, key);
    if (resolvedExtensions.costAttributes.length > 0) {
      mapping.costAttributes = [...new Set([...(mapping.costAttributes ?? []), ...resolvedExtensions.costAttributes])];
    }
    services[key] = serviceResource(input, service, connection, resolvedExtensions);
    resources[`google_cloud_run_v2_service.${key}`] = mapping;
    for (const invoker of resolvedExtensions.invokers) {
      iam[invoker.iamKey] = {
        project: input.projectId,
        location: input.region,
        name: `\${google_cloud_run_v2_service.${key}.name}`,
        role: 'roles/run.invoker',
        member: invoker.member,
      };
      resources[`google_cloud_run_v2_service_iam_member.${invoker.iamKey}`] = {
        actionId: invoker.actionId,
        kind: 'service',
        name: invoker.displayName,
        requiresConfirm: true,
      };
    }
    if (service.iap) {
      iam[key + '_iap'] = {
        project: input.projectId, location: input.region, name: '${google_cloud_run_v2_service.' + key + '.name}',
        role: 'roles/run.invoker', member: 'serviceAccount:service-${data.google_project.iap.number}@gcp-sa-iap.iam.gserviceaccount.com',
      };
    }
    if (service.public && service.workload === 'web') {
      iam[`${key}_public`] = {
        project: input.projectId,
        location: input.region,
        name: `\${google_cloud_run_v2_service.${key}.name}`,
        role: 'roles/run.invoker',
        member: 'allUsers',
      };
      resources[`google_cloud_run_v2_service_iam_member.${key}_public`] = mapping;
    }
  }
  // The database's own resources come from its module; this generator only places them.
  const database = dedicatedDatabase({ projectId: input.projectId, region: input.region, environmentId: input.environmentId, database: input.database, adoptInstance: input.adopt?.databaseInstance,
    retired: input.retiredDatabase, workerLoginEmail: onDemand ? input.runtimeServiceAccountEmail ?? '' : undefined });
  Object.assign(resources, database.mappings);
  if (input.releaseJob) {
    addScheduledJob(input, { ...input.releaseJob, workload: 'worker' }, RELEASE_JOB_KEY, jobs, schedules, jobIam, connection);
  }
  if (input.releaseJob || input.retiredReleaseJob) {
    resources[`google_cloud_run_v2_job.${RELEASE_JOB_KEY}`] = { actionId: 'release-job:migrations', kind: 'service', name: 'release command' };
  }
  if (input.isolatedRuntime) {
    const workloads = new Map([...input.services.map(service => service.logicalName), ...input.retiredServices ?? []]
      .map(name => [engineKey(name), name]));
    for (const [type, entries, grants] of [
      ['service', services, iam], ['job', jobs, jobIam], ['worker_pool', workerPools, poolIam],
    ] as const) {
      const names = type === 'job' && (input.releaseJob || input.retiredReleaseJob)
        ? [...workloads, [RELEASE_JOB_KEY, 'release command'] as const] : workloads;
      for (const [key, name] of names) {
        const address = `google_cloud_run_v2_${type}`;
        const grantKey = `${key}_ci_release`;
        resources[`${address}_iam_member.${grantKey}`] = { actionId: `ci-workload:${key}`, kind: 'ci', name: `GitHub deploy access for ${name}` };
        if (entries[key] && input.ciReleaseAccount) {
          grants[grantKey] = { project: input.projectId, location: input.region, name: `\${${address}.${key}.name}`,
            role: 'roles/run.developer', member: `serviceAccount:${input.ciReleaseAccount}` };
        }
      }
    }
  }
  const redis: Record<string, unknown> = {};
  const cacheMapping: EngineResourceMapping = { actionId: 'cache:redis', kind: 'cache', name: 'redis', billable: true, dataBearing: true, costAttributes: ['memory_size_gb', 'tier'] };
  if (input.cache) {
    if (!/^[a-z][a-z0-9-]{0,38}[a-z0-9]$/.test(input.cache.instanceName)) throw new Error('Memorystore instance name is invalid.');
    if (!/^[a-z][a-z0-9-]{0,62}$/.test(input.cache.network) || !/^[a-z][a-z0-9-]{0,62}$/.test(input.cache.subnetwork)) throw new Error('Cache network names are invalid.');
    redis.cache = {
      name: input.cache.instanceName,
      project: input.projectId,
      region: input.region,
      tier: input.cache.tier,
      memory_size_gb: input.cache.memorySizeGb,
      redis_version: memorystoreVersionName(input.cache.redisVersion),
      authorized_network: `projects/${input.projectId}/global/networks/${input.cache.network}`,
      // AUTH stays on; the generated AUTH string lives only in encrypted engine state and in Secret Manager.
      auth_enabled: true,
      labels: { 'managed-by': 'hypervibe', ...(input.environmentId ? { 'hv-environment': input.environmentId.toLowerCase() } : {}) },
    };
  }
  if (input.cache || input.retiredCache) resources['google_redis_instance.cache'] = cacheMapping;
  const topics: Record<string, unknown> = {};
  const subscriptions: Record<string, unknown> = {};
  const topicIam: Record<string, unknown> = {};
  const subscriptionIam: Record<string, unknown> = {};
  for (const queue of input.queues ?? []) {
    if (!/^[a-z][a-z0-9-]{0,60}$/.test(queue.name) || !/^[A-Za-z][A-Za-z0-9._~%+-]{2,254}$/.test(queue.topicId)) throw new Error(`Queue ${queue.name} has an invalid name.`);
    if (!input.runtimeServiceAccountEmail) throw new Error('Queues require the runtime identity.');
    const key = queueEngineKey(queue.name);
    const labels = { 'managed-by': 'hypervibe', 'hv-queue': queue.name, ...(input.environmentId ? { 'hv-environment': input.environmentId.toLowerCase() } : {}) };
    topics[key] = { name: queue.topicId, project: input.projectId, labels };
    subscriptions[key] = {
      name: queue.topicId, project: input.projectId, topic: `\${google_pubsub_topic.${key}.id}`,
      ack_deadline_seconds: queue.ackDeadlineSeconds ?? 60, message_retention_duration: '604800s', labels,
    };
    if (input.isolatedRuntime) {
      const member = `serviceAccount:${input.runtimeServiceAccountEmail}`;
      topicIam[`${key}_publisher`] = { project: input.projectId, topic: `\${google_pubsub_topic.${key}.name}`, role: 'roles/pubsub.publisher', member };
      subscriptionIam[`${key}_subscriber`] = {
        project: input.projectId, subscription: `\${google_pubsub_subscription.${key}.name}`, role: 'roles/pubsub.subscriber', member,
      };
    }
  }
  for (const name of [...(input.queues ?? []).map((queue) => queue.name), ...(input.retiredQueues ?? [])]) {
    const key = queueEngineKey(name);
    // Deleting a queue discards messages still waiting in it.
    const mapping: EngineResourceMapping = { actionId: `queue:${name}`, kind: 'queue', name, dataBearing: true, billable: true };
    for (const address of [`google_pubsub_topic.${key}`, `google_pubsub_subscription.${key}`,
      // Older plans may still track these; mapping them lets their removal be reviewed.
      `google_pubsub_topic_iam_member.${key}_publisher`, `google_pubsub_subscription_iam_member.${key}_subscriber`]) resources[address] = mapping;
  }
  const buckets: Record<string, unknown> = {};
  const bucketIam: Record<string, unknown> = {};
  for (const bucket of input.storage ?? []) {
    if (!/^[a-z][a-z0-9-]{0,60}$/.test(bucket.name) || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket.bucketName)) {
      throw new Error(`Storage ${bucket.name} has an invalid name.`);
    }
    if (!input.runtimeServiceAccountEmail) throw new Error('Storage access requires the runtime identity.');
    const key = storageEngineKey(bucket.name);
    buckets[key] = {
      name: bucket.bucketName,
      project: input.projectId,
      location: bucket.location.toUpperCase(),
      uniform_bucket_level_access: true,
      public_access_prevention: 'enforced',
      // Never delete objects implicitly: a non-empty bucket blocks deletion until the user empties it.
      force_destroy: false,
      ...(bucket.versioning ? {
        versioning: [{ enabled: true }],
        lifecycle_rule: [{ action: [{ type: 'Delete' }], condition: [{ days_since_noncurrent_time: STORAGE_VERSION_RETENTION_DAYS, with_state: 'ARCHIVED' }] }],
      } : {}),
      // Autoclass is changed in place (the provider never recreates the bucket for it). Google allows it beside the
      // Delete rule above, and requires the bucket's default class to stay Standard, which it is when unset.
      // When the setting is absent the block is omitted: the provider then turns Autoclass off on a bucket that had it.
      ...(bucket.autoTiering ? { autoclass: [{ enabled: true, terminal_storage_class: STORAGE_AUTOCLASS_TERMINAL_CLASS }] } : {}),
      // Any origin may attempt an upload, but the bucket is private: a request succeeds only with
      // the one-time upload address (or signature) the app issued. CORS here is not access control.
      ...(bucket.browserUploads ? { cors: [{
        origin: ['*'], method: ['GET', 'HEAD', 'PUT', 'POST'],
        response_header: ['Content-Type', 'Content-Range', 'Range', 'ETag', 'Location', 'x-goog-resumable'],
        max_age_seconds: 3600,
      }] } : {}),
      labels: { 'managed-by': 'hypervibe', 'hv-storage': bucket.name, ...(input.environmentId ? { 'hv-environment': input.environmentId.toLowerCase() } : {}) },
    };
    bucketIam[`${key}_runtime`] = {
      bucket: `\${google_storage_bucket.${key}.name}`,
      role: 'roles/storage.objectUser',
      member: `serviceAccount:${input.runtimeServiceAccountEmail}`,
    };
    // A service with its own identity reaches only the buckets it is wired to.
    for (const service of input.services) {
      if (service.runtimeServiceAccountEmail === input.runtimeServiceAccountEmail || !bucket.injectInto.includes(service.logicalName)) continue;
      const address = `${key}_service_${engineKey(service.logicalName)}`;
      bucketIam[address] = {
        bucket: `\${google_storage_bucket.${key}.name}`,
        role: 'roles/storage.objectUser',
        member: `serviceAccount:${service.runtimeServiceAccountEmail}`,
      };
    }
  }
  for (const name of [...(input.storage ?? []).map((bucket) => bucket.name), ...(input.retiredStorage ?? [])]) {
    const key = storageEngineKey(name);
    const mapping: EngineResourceMapping = { actionId: `storage:${name}`, kind: 'storage', name, dataBearing: true, billable: true };
    resources[`google_storage_bucket.${key}`] = mapping;
    resources[`google_storage_bucket_iam_member.${key}_runtime`] = mapping;
    const own = input.services.filter((service) => service.runtimeServiceAccountEmail !== input.runtimeServiceAccountEmail).map((service) => service.logicalName);
    for (const service of input.serviceIdentityAddresses ? [...input.services.map((entry) => entry.logicalName), ...(input.retiredServices ?? [])] : own) {
      resources[`google_storage_bucket_iam_member.${key}_service_${engineKey(service)}`] = mapping;
    }
  }
  const domainMappings: Record<string, unknown> = {};
  for (const { domain, service } of input.domains ?? []) {
    if (!DOMAIN_PATTERN.test(domain)) throw new Error(`Domain ${domain} is invalid.`);
    const serviceKey = engineKey(service);
    if (!services[serviceKey]) throw new Error(`Domain ${domain} targets undeclared service ${service}.`);
    const key = domainEngineKey(domain, input.extraDomains?.includes(domain));
    domainMappings[key] = {
      location: input.region,
      name: domain,
      metadata: [{ namespace: input.projectId }],
      spec: [{ route_name: `\${google_cloud_run_v2_service.${serviceKey}.name}` }],
    };
    resources[`google_cloud_run_domain_mapping.${key}`] = { actionId: `domain:${domain}`, kind: 'domain', name: domain };
  }
  for (const domain of input.retiredDomains ?? []) {
    const key = domainEngineKey(domain, input.extraDomains?.includes(domain));
    resources[`google_cloud_run_domain_mapping.${key}`] ??= { actionId: `domain:${domain}`, kind: 'domain', name: domain };
  }
  for (const retired of input.retiredServices ?? []) {
    const key = engineKey(retired);
    if (seen.has(key)) continue;
    const mapping: EngineResourceMapping = { actionId: `service:${retired}`, kind: 'service', name: retired };
    resources[`google_cloud_run_v2_service.${key}`] = mapping;
    resources[`google_cloud_run_v2_service_iam_member.${key}_public`] = mapping;
    resources[`google_cloud_run_v2_worker_pool.${key}`] = mapping;
    for (const address of [...jobAddresses(key), ...wakerAddresses(key)]) resources[address] = mapping;
    if (retainedQueueWorkers.has(retired)) {
      for (const address of queueWorkerAddresses(key, scopedIdentityKeys)) resources[address] = mapping;
    }
  }
  // A worker that used to be a service moves to a worker pool; the old service is retired.
  for (const service of input.services) {
    if (service.workload !== 'worker') continue;
    const key = engineKey(service.logicalName);
    resources[`google_cloud_run_v2_service.${key}`] ??= { actionId: `service:${service.logicalName}`, kind: 'service', name: service.logicalName, billable: true };
  }
  const secretContainers: Record<string, unknown> = {};
  for (const secret of input.secrets ?? []) {
    if (!/^[A-Za-z0-9_-]{1,255}$/.test(secret.secretId)) throw new Error('Secret container id is invalid.');
    if (secret.labels['managed-by'] !== 'hypervibe' || !input.environmentId || secret.labels['hv-environment'] !== input.environmentId.toLowerCase()) throw new Error('Secret container ownership does not match the environment.');
    const key = secretEngineKey(secret.secretId);
    if (secretContainers[key]) throw new Error('Duplicate secret container.');
    secretContainers[key] = { project: input.projectId, secret_id: secret.secretId, labels: secret.labels,
      replication: [{ auto: [{}] }], deletion_protection: false };
    resources[`google_secret_manager_secret.${key}`] = { actionId: `secret-container:${secret.secretId}`, kind: 'secret', name: secret.secretId, dataBearing: true };
  }
  for (const secretId of input.retiredSecrets ?? []) {
    resources[`google_secret_manager_secret.${secretEngineKey(secretId)}`] ??= { actionId: `secret-container:${secretId}`, kind: 'secret', name: secretId, dataBearing: true };
  }
  const runtimeGrants: Record<string, unknown> = {};
  const accounts = new Map((input.dedicatedRuntimeAccounts ?? []).map(email => {
    const [account] = email.split('@');
    if (!account || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(account)
      || email !== `${account}@${input.projectId}.iam.gserviceaccount.com` || email === input.runtimeServiceAccountEmail) {
      throw new Error('The dedicated runtime account must belong to this Google project and differ from the shared account.');
    }
    return [email, account] as const;
  }));
  // Keep address mappings through de-selection, opt-out and container retirement.
  for (const id of [...(input.secrets ?? []).map(secret => secret.secretId), ...(input.retiredSecrets ?? [])]) {
    for (const account of [undefined, ...accounts.values()]) {
      const key = runtimeGrantKey(id, account);
      resources[`google_secret_manager_secret_iam_member.${secretEngineKey(key)}`] = {
        actionId: `secret-runtime-access:${key}`, kind: 'secret', name: id, requiresConfirm: true,
      };
    }
  }
  if (input.gcpRuntimeSecretGrants === 'per-secret') {
    const consumers = input.services.map(service => ({
      service, workload: service.workload === 'web' || (service.workload === 'worker' && service.queueOnDemand) ? services : service.workload === 'worker' ? workerPools : jobs, key: engineKey(service.logicalName),
    }));
    if (input.releaseJob) consumers.push({ service: input.releaseJob, workload: jobs, key: RELEASE_JOB_KEY });
    for (const { service, workload, key } of consumers) {
      const ids = [...new Set(Object.values(service.secretEnv ?? {}).map(ref => ref.secretId))].sort();
      if (!ids.length) continue;
      const account = accounts.get(service.runtimeServiceAccountEmail);
      if (!account && service.runtimeServiceAccountEmail !== input.runtimeServiceAccountEmail) throw new Error('The secret consumer must use the bound runtime identity.');
      const dependencies = ids.map(id => {
        const secretKey = secretEngineKey(id);
        if (!secretContainers[secretKey]) throw new Error('Runtime secret access requires a container owned by the same environment.');
        const key = secretEngineKey(runtimeGrantKey(id, account));
        runtimeGrants[key] = { project: input.projectId, secret_id: `\${google_secret_manager_secret.${secretKey}.secret_id}`,
          role: 'roles/secretmanager.secretAccessor', member: `serviceAccount:${service.runtimeServiceAccountEmail}` };
        return `google_secret_manager_secret_iam_member.${key}`;
      });
      Object.assign(workload[key] as object, { depends_on: dependencies });
    }
  }
  const imports: Record<string, string> = {};
  for (const secretId of input.adopt?.secrets ?? []) {
    if (!(input.secrets ?? []).some((entry) => entry.secretId === secretId)) throw new Error('Only a desired secret container can be adopted.');
    imports[`google_secret_manager_secret.${secretEngineKey(secretId)}`] = `projects/${input.projectId}/secrets/${secretId}`;
  }
  Object.assign(imports, dedicatedDatabaseImports(input.projectId, input.database, input.adopt?.databaseInstance));
  for (const name of input.adopt?.buckets ?? []) {
    const bucket = (input.storage ?? []).find((entry) => entry.name === name);
    if (!bucket) throw new Error(`Only desired storage can be adopted (${name}).`);
    imports[`google_storage_bucket.${storageEngineKey(name)}`] = bucket.bucketName;
  }
  const configuration: EngineConfiguration = {
    ...(Object.keys(imports).length ? { imports } : {}),
    files: {
      ...(Object.keys(imports).length ? { 'imports.tf.json': { import: Object.entries(imports).map(([to, id]) => ({ to, id })) } } : {}),
      ...(warning ? { 'budget.tf.json': {
        data: { google_project: { budget_scope: { project_id: input.projectId } } },
        resource: {
          google_monitoring_notification_channel: { budget_owner: { project: input.projectId, display_name: input.budgetDisplayName ?? `Hypervibe budget ${input.environmentId}`,
            type: 'email', labels: { email_address: warning.ownerEmail } } },
          google_billing_budget: { environment: {
            billing_account: '${data.google_project.budget_scope.billing_account}', display_name: input.budgetDisplayName ?? `Hypervibe ${input.environmentId}`,
            lifecycle: [{ precondition: [{ condition: '${try(length(data.google_project.budget_scope.billing_account), 0) > 0}',
              error_message: 'The linked Google billing account could not be verified. Review billing access for this project.' }] }],
            budget_filter: [{ projects: ['projects/${data.google_project.budget_scope.number}'], labels: { 'hv-environment': input.environmentId!.toLowerCase() }, calendar_period: 'MONTH' }],
            amount: [{ specified_amount: [{ units: String(warning.monthlyAmount) }] }],
            threshold_rules: [{ threshold_percent: 1, spend_basis: 'CURRENT_SPEND' }, { threshold_percent: 1, spend_basis: 'FORECASTED_SPEND' }],
            all_updates_rule: [{ monitoring_notification_channels: ['${google_monitoring_notification_channel.budget_owner.id}'], disable_default_iam_recipients: true }],
          } },
        },
      } } : {}),
      'secrets.tf.json': Object.keys(secretContainers).length ? { resource: { google_secret_manager_secret: secretContainers,
        ...(Object.keys(runtimeGrants).length ? { google_secret_manager_secret_iam_member: runtimeGrants } : {}) } } : {},
      'provider.tf.json': { provider: { google: [{ project: input.projectId, region: input.region }] } },
      // An environment with no services is valid desired state (teardown); OpenTofu rejects an empty resource block.
      'jobs.tf.json': Object.keys(jobs).length || Object.keys(schedules).length ? {
        resource: {
          ...(Object.keys(jobs).length ? { google_cloud_run_v2_job: jobs } : {}),
          ...(Object.keys(schedules).length ? { google_cloud_scheduler_job: schedules } : {}),
          ...(Object.keys(jobIam).length ? { google_cloud_run_v2_job_iam_member: jobIam } : {}),
        },
      } : {},
      'workerpools.tf.json': Object.keys(workerPools).length ? {
        resource: {
          google_cloud_run_v2_worker_pool: workerPools,
          ...(Object.keys(workflows).length ? { google_workflows_workflow: workflows } : {}),
          ...(Object.keys(poolIam).length ? { google_cloud_run_v2_worker_pool_iam_member: poolIam } : {}),
        },
      } : {},
      'cloudrun.tf.json': Object.keys(services).length ? {
        ...(input.services.some(s => s.iap) && { data: { google_project: { iap: { project_id: input.projectId } } } }),
        resource: {
          google_cloud_run_v2_service: services,
          ...(Object.keys(iam).length ? { google_cloud_run_v2_service_iam_member: iam } : {}),
          ...(Object.keys(domainMappings).length ? { google_cloud_run_domain_mapping: domainMappings } : {}),
        },
      } : {},
      ...(Object.keys(taskQueues).length ? {
        'cloudtasks.tf.json': {
          resource: {
            google_cloud_tasks_queue: taskQueues,
            ...(Object.keys(taskQueueIam).length ? { google_cloud_tasks_queue_iam_member: taskQueueIam } : {}),
          },
        },
      } : {}),
      'cloudsql.tf.json': Object.keys(database.resource).length ? { resource: database.resource } : {},
      'memorystore.tf.json': Object.keys(redis).length ? { resource: { google_redis_instance: redis } } : {},
      'pubsub.tf.json': Object.keys(topics).length ? { resource: { google_pubsub_topic: topics, google_pubsub_subscription: subscriptions,
        ...(input.isolatedRuntime && { google_pubsub_topic_iam_member: topicIam, google_pubsub_subscription_iam_member: subscriptionIam }),
      } } : {},
      'storage.tf.json': Object.keys(buckets).length ? {
        resource: { google_storage_bucket: buckets, google_storage_bucket_iam_member: bucketIam },
      } : {},
    },
    resources,
  };
  if (input.httpsLoadBalancer || input.retiredHttpsLoadBalancer) {
    const frontend = input.httpsLoadBalancer;
    const service = input.services.find(candidate => candidate.logicalName === frontend?.service && candidate.workload === 'web'
      && (candidate.public || (candidate.public === false && frontend?.phase === 'authorize')));
    if ((frontend?.loadBalancerOnly || frontend?.cloudArmorPreview) && frontend.phase !== 'serve') {
      throw new Error('Verify the live Google HTTPS route before changing web access.');
    }
    if (frontend && !service) throw new Error('A Google HTTPS frontend requires a public Cloud Run web service.');
    if (!input.environmentId) throw new Error('A Google HTTPS frontend requires a bound environment identity.');
    addGoogleHttpsLoadBalancer(configuration, input.environmentId, input.projectId, input.region,
      frontend?.hostname ?? input.retiredHttpsLoadBalancer!, service && engineKey(service.logicalName), frontend?.phase, frontend?.redirectHttp,
      frontend?.externalHostnames ?? input.retiredExternalHostnames, frontend?.cloudArmorPreview);
  }
  addGoogleRecoveryCopy(configuration, input.recoveryCopy);
  return configuration;
}

/** Builds engine process credentials from a saved GCP connection. */
export function gcpEngineAuthentication(connection: { projectId: string; credentials: string; operatorToken?: string }): EngineAuthentication {
  let parsed: { type?: string; private_key?: string; client_email?: string };
  try {
    parsed = JSON.parse(connection.credentials);
  } catch {
    throw new Error('The GCP connection credential is not valid JSON.');
  }
  if (connection.operatorToken && parsed.type === 'service_account' && parsed.client_email) {
    return { env: { GOOGLE_OAUTH_ACCESS_TOKEN: connection.operatorToken, GOOGLE_PROJECT: connection.projectId }, redact: [connection.operatorToken] };
  }
  if (parsed.type !== 'service_account' || !parsed.private_key || !parsed.client_email) {
    throw new Error('The GCP connection must hold a Hypervibe-generated deployment service account.');
  }
  return {
    env: { GOOGLE_CREDENTIALS: connection.credentials, GOOGLE_PROJECT: connection.projectId },
    redact: [connection.credentials, parsed.private_key],
  };
}

export const gcpEngineBackend: InfrastructureEngineBackend<GcpCloudRunEngineInput> = {
  provider: 'gcp',
  engine: 'opentofu',
  capabilities: ['hosting'],
  providerRequirements: {
    google: { source: 'hashicorp/google', version: GOOGLE_PROVIDER_VERSION, lockHashes: GOOGLE_PROVIDER_LOCK_HASHES },
  },
  buildConfiguration: buildCloudRunConfiguration,
  buildAuthenticationProbe: ({ projectId }) => ({
    files: {
      'provider.tf.json': { provider: { google: [{ project: projectId }] } },
      'probe.tf.json': {
        data: {
          google_client_openid_userinfo: { identity: {} },
          google_project: { target: { project_id: projectId } },
        },
        output: {
          identity: { value: '${data.google_client_openid_userinfo.identity.email}' },
          project_id: { value: '${data.google_project.target.project_id}' },
          project_number: { value: '${data.google_project.target.number}' },
        },
      },
    },
    resources: {},
  }),
};
