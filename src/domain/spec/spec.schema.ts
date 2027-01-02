import { allowedRegionIssues, googleHostingRegion } from '../services/scaling-availability.service.js';
import { recaptchaReservedNames, recaptchaSlotAvailable, recaptchaSpecSchema } from './recaptcha.js';
import { turnstileSpecSchema } from './turnstile.js';
import { domainRedirectSpecSchema, resolveDomainRedirectDns, servesHostname } from './domain-redirects.js';
import { billingExportSchema } from './billing-export.js';
import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { googleRoutingBudgetProblem } from './google-routing.js';
import { GCP_PROJECT_ID_PATTERN } from '../services/gcp-environment-target.js';
import { parse as parseDomain } from 'tldts';
import { isReservedRuntimeEnvKey, RESERVED_RUNTIME_ENV_ERROR } from '../services/runtime-env-policy.js';
import {
  GEMINI_VERTEX_DEFAULT_LOCATION,
  looksLikeStaticAiApiKey,
  OPENAI_WIF_DEFAULT_AUDIENCE,
  reservedFederatedRuntimeEnvKeys,
  WORKLOAD_IDENTITY_PROVIDERS,
  type CloudRuntimeHostingProvider,
} from '../services/workload-identity-federation.js';
import { SECRET_SERVICE_SCOPE_PROVIDERS } from '../services/secret-service-scope.js';
import {
  gcpAppSecretSelectionSchemaProblems,
  gcpDedicatedIdentitySchemaProblems,
  gcpFederatedServiceScopeProblems,
} from '../services/workload-access.js';
import { canonicalizeJson } from '../../lib/canonical-json.js';
import { nativeDatabaseProvider, sharedCloudSqlConnections, sharedDatabaseServerDefaults, withDefaultDatabaseProvider, withoutEngineFlag } from './database-defaults.js';
import { dnsHostnameBelongsToZone, dnsHostnameSchema, dnsSpecSchema } from './dns.schema.js';
import { HEALTH_CHECK_PATH_ERROR, HEALTH_CHECK_PATH_PATTERN } from './health-check-path.js';
export { dnsSpecSchema, dnsSecurityPolicySchema } from './dns.schema.js';
export type { DnsSpec, DnsSecurityPolicy } from './dns.schema.js';

/**
 * The canonical desired-state document ("spec") for a project — the single
 * source of truth that hv_plan diffs against observed infrastructure and
 * hv_apply converges toward.
 *
 * One spec per project, with a section per environment. Apply runs against
 * one environment at a time.
 */

const environmentVariableNameSchema = z.string().regex(
  /^[A-Za-z_][A-Za-z0-9_]*$/,
  'environment variable names must start with a letter or underscore and contain only letters, numbers, and underscores'
);
const applicationEnvVarNameSchema = environmentVariableNameSchema.refine(
  key => !isReservedRuntimeEnvKey(key), RESERVED_RUNTIME_ENV_ERROR
);

/**
 * A concrete Node release usable by both actions/setup-node and the official
 * Docker image tags Hypervibe generates. Ranges and expressions are rejected
 * because desired state must resolve to one reviewable runtime.
 */
export const nodeVersionSchema = z.string().regex(
  /^[1-9]\d*(?:\.\d+){0,2}$/,
  'Node versions must be a concrete major, major.minor, or major.minor.patch release such as 22 or 22.17.1'
);

export const pythonVersionSchema = z.string().regex(
  /^[1-9]\d*(?:\.\d+){0,2}$/,
  'Python versions must be a concrete major, major.minor, or major.minor.patch release such as 3.13 or 3.13.5'
);

export const projectRuntimeSpecSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('node'),
    version: nodeVersionSchema,
    installCommand: z.string().min(1).optional(),
    buildCommand: z.string().min(1).optional(),
  }).strict(),
  z.object({
    kind: z.literal('python'),
    version: pythonVersionSchema,
    installCommand: z.string().min(1).optional(),
    buildCommand: z.string().min(1).optional(),
  }).strict(),
]);

const DATABASE_ENV_ALIAS_SOURCES = [
  'DATABASE_URL',
  'DIRECT_URL',
] as const;

export const databaseEnvAliasSourceSchema = z.enum(DATABASE_ENV_ALIAS_SOURCES);

function keyRetiredAnywhere(environment: { removeEnvVars?: string[]; services: Record<string, { removeEnvVars?: string[] }> }, key: string): boolean {
  return Boolean(environment.removeEnvVars?.includes(key)) || Object.values(environment.services).some(service => service.removeEnvVars?.includes(key));
}

export const serviceSpecSchema = z.object({
  removeEnvVars: z.array(applicationEnvVarNameSchema).refine(keys => new Set(keys).size === keys.length,
    'Service removal keys must be unique.').optional(),
  /** Retained filesystem storage; not object/bucket storage. */
  volume: z.object({
    mountPath: z.string().regex(/^\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*)(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*$/, 'Use a canonical absolute mount path, for example /data'),
  }).strict().optional(),
  workloadKind: z.enum(['web', 'worker', 'cron'], {
    error: () => ({ message: "workloadKind 'job' was removed; use 'worker' (always-on) or 'cron' (scheduled, requires cronSchedule). See README migration notes." }),
  }).default('web'),
  gcpRuntimeIdentity: z.literal('dedicated').optional(),
  gcpIap: z.literal(true).optional(),
  gcpIapClients: z.object({
    clientId: z.string().max(255).regex(/^[0-9]+-[a-z0-9-]+\.apps\.googleusercontent\.com$/),
    worker: z.string().min(1),
  }).strict().optional(),
  /** Only these stored app secrets reach this account. Resource connections and federation have their own targets. */
  gcpRuntimeAppSecrets: z.array(applicationEnvVarNameSchema).refine(keys => new Set(keys).size === keys.length,
    'Each app secret may be selected only once.').optional(),
  startCommand: z.string().min(1).optional(),
  releaseCommand: z.string().min(1).optional(),
  healthCheckPath: z.string().regex(HEALTH_CHECK_PATH_PATTERN, HEALTH_CHECK_PATH_ERROR).optional(),
  cronSchedule: z.string().min(1).optional(),
  timeZone: z.string().min(1).optional(),
  public: z.boolean().optional(),
  /** vCPU per instance, for example "0.5" or "1" (provider limits apply). */
  cpu: z.string().regex(/^(0\.\d{1,2}|[1-8])$/, 'Use a vCPU count such as "0.5", "1" or "2".').optional(),
  /** Memory per instance, for example "512Mi" or "1Gi". */
  memory: z.string().regex(/^[1-9]\d*(Mi|Gi)$/, 'Use a memory size such as "512Mi" or "1Gi".').optional(),
  /**
   * Web services: keep one instance running with its CPU available between
   * requests, for apps that work in the background of the web process or must
   * never start cold. Costs a full instance around the clock. Background
   * workers are already always on unless onDemand is set.
   */
  alwaysOn: z.boolean().optional(),
  /**
   * Minimum warm instances to keep running (0 = scale to zero where supported).
   * Warm instances incur continuous compute charges; omit to use the cloud default.
   */
  minInstances: z.number().int().min(0).max(100).optional(),
  /** Upper autoscaling ceiling for instances/tasks/replicas. */
  maxInstances: z.number().int().min(1).max(1000).optional(),
  /** Maximum concurrent requests handled by a single web instance. */
  concurrency: z.number().int().min(1).max(1000).optional(),
  /**
   * Background workers on Google Cloud, AWS and Azure: "on-demand" scales to
   * zero when idle; "continuous" keeps one worker running around the clock.
   * Omitting mode preserves existing behavior (continuous unless onDemand is set).
   */
  mode: z.enum(['on-demand', 'continuous']).optional(),
  /** Hold a fixed-size Cloud Run worker pool or ECS worker service at zero configured instances. */
  workerPaused: z.boolean().optional(),
  /** Hold a Google Cloud or AWS scheduled job's schedule paused, including across releases. */
  cronPaused: z.boolean().optional(),
  /**
   * Run a background worker only while it has work: it scales to zero when
   * idle and starts within about a minute of new work. pendingWorkQuery is one
   * read-only SELECT against the app database that returns a single count of
   * queued plus in-progress work. nextWorkAtQuery returns the single earliest
   * time future work becomes due (or NULL); databases that pause when idle
   * need it, so work scheduled for later starts on time without keeping the
   * database awake.
   */
  onDemand: z.object({
    pendingWorkQuery: z.string().min(1).max(2000)
      .regex(/^\s*(select|with)\b[^;]*;?\s*$/i, 'Use one SELECT statement that returns a single count, for example SELECT count(*) FROM jobs WHERE status IN (\'queued\', \'running\').'),
    nextWorkAtQuery: z.string().min(1).max(2000)
      .regex(/^\s*(select|with)\b[^;]*;?\s*$/i, 'Use one SELECT statement that returns a single timestamp, for example SELECT min(run_at) FROM jobs WHERE status = \'queued\'.').optional(),
  }).strict().optional(),
  /**
   * Per-service compatibility aliases for Hypervibe-managed database URLs.
   * Only names and canonical sources are persisted; resolved values remain
   * inside the encrypted plan/provider boundary.
   */
  databaseEnvAliases: z.record(
    applicationEnvVarNameSchema,
    databaseEnvAliasSourceSchema
  ).optional(),
  /**
   * Declarative service extensions provided by installed Hypervibe plugins
   * (for example `{ "gcp-gpu": { "accelerator": "nvidia-l4" } }`).
   * Validated fail-closed against installed plugins before plan, apply, or deploy.
   */
  extensions: z.record(
    z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, 'Extension names must be lowercase letters, numbers, and hyphens starting with a letter.'),
    z.record(z.string(), z.unknown())
  ).optional(),
}).strict().superRefine((service, ctx) => {
  if (service.workloadKind === 'cron' && !service.cronSchedule) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'cron services require cronSchedule',
      path: ['cronSchedule'],
    });
  }
  if (service.alwaysOn && service.workloadKind !== 'web') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'alwaysOn applies only to web services; background workers are always on unless onDemand is set',
      path: ['alwaysOn'],
    });
  }
  if (service.onDemand && service.workloadKind !== 'worker') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'onDemand applies only to background workers (workloadKind "worker")',
      path: ['onDemand'],
    });
  }
  if (service.mode !== undefined && service.workloadKind !== 'worker') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'mode applies only to background workers (workloadKind "worker")',
      path: ['mode'],
    });
  }
  if (service.mode === 'continuous' && service.onDemand) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'mode "continuous" cannot be combined with onDemand',
      path: ['mode'],
    });
  }
  if (service.workloadKind === 'cron' && !service.startCommand) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'cron services require an explicit startCommand; Hypervibe never guesses which application task to run',
      path: ['startCommand'],
    });
  }
  if (service.workloadKind === 'cron' && (service.minInstances !== undefined || service.maxInstances !== undefined || service.concurrency !== undefined)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'cron services do not accept minInstances, maxInstances, or concurrency',
      path: [service.minInstances !== undefined ? 'minInstances' : service.maxInstances !== undefined ? 'maxInstances' : 'concurrency'],
    });
  }
  if (service.concurrency !== undefined && service.workloadKind !== 'web') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'concurrency applies only to web services',
      path: ['concurrency'],
    });
  }
  if (service.minInstances !== undefined && service.maxInstances !== undefined && service.minInstances > service.maxInstances) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'minInstances cannot be greater than maxInstances',
      path: ['minInstances'],
    });
  }
  if (service.alwaysOn === false && service.minInstances !== undefined && service.minInstances > 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'minInstances > 0 conflicts with alwaysOn: false; omit alwaysOn or set alwaysOn: true',
      path: ['minInstances'],
    });
  }
  if (service.alwaysOn === true && service.minInstances === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'minInstances: 0 conflicts with alwaysOn: true; set alwaysOn: false or omit alwaysOn to scale to zero',
      path: ['minInstances'],
    });
  }
  if (service.workerPaused === true && service.minInstances !== undefined && service.minInstances > 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'minInstances > 0 conflicts with workerPaused: true',
      path: ['minInstances'],
    });
  }
  if ((service.onDemand || service.mode === 'on-demand') && service.minInstances !== undefined && service.minInstances > 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'on-demand workers scale to zero and cannot set minInstances > 0',
      path: ['minInstances'],
    });
  }
  if (service.workloadKind === 'worker' && !service.workerPaused && !service.onDemand && service.mode !== 'on-demand' && service.minInstances === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'continuous workers require minInstances >= 1; use mode "on-demand" to scale to zero or workerPaused: true to pause',
      path: ['minInstances'],
    });
  }
});

export const providerIdSchema = z.string().regex(
  /^[a-z][a-z0-9-]*$/,
  'provider ids must be lowercase slugs starting with a letter'
);

const fiveFieldCronSchema = z.string().superRefine((value, ctx) => {
  const fields = value.trim().split(/\s+/);
  if (fields.length !== 5) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'schedule.cron must use five-field POSIX cron: minute hour day-of-month month day-of-week',
    });
    return;
  }
  const allowed = /^[0-9A-Za-z*?,\/-]+$/;
  if (fields.some((field) => !allowed.test(field)) || fields.some((field) => /[?]/.test(field))) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'schedule.cron contains syntax GitHub Actions does not support; use POSIX numbers/names with *, comma, dash, and slash',
    });
  }
  if (/^@(yearly|monthly|weekly|daily|hourly|reboot)$/i.test(value.trim())) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'GitHub Actions does not support cron aliases such as @daily; use five fields',
    });
  }
});

const ianaTimezoneSchema = z.string().min(1).superRefine((value, ctx) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value }).format();
  } catch {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'schedule.timezone must be a valid IANA timezone such as UTC or America/Vancouver',
    });
  }
});

export const githubScheduleSpecSchema = z.object({
  /** GitHub Actions uses five-field POSIX cron. */
  cron: fiveFieldCronSchema,
  /** GitHub Actions evaluates this IANA timezone natively. Defaults to UTC. */
  timezone: ianaTimezoneSchema.default('UTC'),
}).strict();

const databaseReplicaNameSchema = z.string().regex(
  /^[a-z][a-z0-9-]{0,30}$/,
  'replica names must be lowercase slugs starting with a letter (maximum 31 characters)'
);

const databaseBackupPolicySchema = z.object({
  retainedBackups: z.number().int().min(1).max(365).default(8),
  pitrRetentionDays: z.number().int().min(1).max(35).default(7),
}).strict().superRefine((policy, ctx) => {
  if (policy.retainedBackups <= policy.pitrRetentionDays) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'retainedBackups must be greater than pitrRetentionDays so a daily backup remains outside the PITR window',
      path: ['retainedBackups'],
    });
  }
});

const databaseResilienceSchema = z.object({
  /** Removed: legacy Railway one-use checkpoint snapshots. */
  checkpoint: z.unknown().optional(),
  /** Zonal uses one zone; regional provisions a synchronous standby. */
  availability: z.enum(['zonal', 'regional']).optional(),
  /** Provider-managed backups and point-in-time recovery retention. */
  backups: databaseBackupPolicySchema.optional(),
  /** Provider-managed asynchronous read replicas keyed by stable logical name. */
  replicas: z.record(
    databaseReplicaNameSchema,
    z.object({
      region: z.string().min(1).optional(),
      tier: z.string().min(1).optional(),
    }).strict()
  ).optional(),
  /** Removed: scheduled GitHub Actions restore drills. Use database.automatedBackups and database.restoreCopy. */
  restoreDrill: z.unknown().optional(),
}).strict().superRefine((resilience, ctx) => {
  if (resilience.checkpoint !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'database.resilience.checkpoint has been removed. Use native database.automatedBackups: true on GCP, AWS, or Azure, or create a manual snapshot directly in the provider console.',
      path: ['checkpoint'],
    });
  }
  if (resilience.restoreDrill !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Scheduled database restoreDrill workflows were removed. Use database.automatedBackups: true and database.restoreCopy for native cloud backups and restores, and delete any .github/workflows/hypervibe-restore-drill-*.yml files.',
      path: ['restoreDrill'],
    });
  }
});

const databaseRestoreCopySchema = z.union([
  z.object({ at: z.iso.datetime({ offset: true }).refine(at => Date.parse(at) <= Date.now(), 'Choose a recovery time in the past.') }).strict(),
  z.object({ backupRunId: z.string().regex(/^[1-9]\d{0,18}$/).refine(id => id.length < 19 || (id.length === 19 && id <= '9223372036854775807'), 'Choose a valid Cloud SQL backup run ID.') }).strict(),
]);
export type DatabaseRestoreCopy = z.infer<typeof databaseRestoreCopySchema>;

const awsDatabaseServerSchema = z.object({
  minCapacity: z.number().min(0).max(256).multipleOf(0.5).optional(),
  maxCapacity: z.number().min(0.5).max(256).multipleOf(0.5).optional(),
  pauseAfterSeconds: z.number().int().min(300).max(86400).optional(),
  deletionProtection: z.literal(false, { error: "Hypervibe currently supports Aurora deletion protection off. Removing the server requires a final snapshot." }).optional(),
}).strict().refine(s => (s.minCapacity ?? sharedDatabaseServerDefaults.aws.minCapacity) <= (s.maxCapacity ?? sharedDatabaseServerDefaults.aws.maxCapacity),
  { message: 'Aurora minimum capacity must be at most its maximum capacity.' });
const azureDatabaseServerSchema = z.object({
  skuName: z.string().regex(/^(B|GP|MO)_Standard_[A-Za-z0-9_]+$/, 'Use an Azure PostgreSQL server SKU such as B_Standard_B1ms.').optional(),
  storageMb: z.number().int().min(32768).max(67108864).optional(),
}).strict();

export const databaseSpecSchema = z.object({
  provider: providerIdSchema,
  engine: z.literal('postgres').default('postgres'),
  /** Request the cloud's own automated PostgreSQL backups. Omit to preserve the provider's policy. */
  automatedBackups: z.literal(true).optional(),
  /** A separately billed PostgreSQL copy. The app keeps its current connection. */
  restoreCopy: databaseRestoreCopySchema.optional(),
  /**
   * Optional one-shot bootstrap/seed command. hv_plan emits a visible database
   * seed action. hv_apply runs it inside the deployed service environment and
   * records the successful command hash in the database component bindings so
   * it does not run again unless changed.
   */
  seedCommand: z.string().min(1).optional(),
  resilience: databaseResilienceSchema.optional(),
  /** Removed: accepted transiently so spec validation emits an upgrade message. */
  credentialAliases: z.unknown().optional(),
  /** Removed: accepted transiently so spec validation emits an upgrade message. */
  freshInitialization: z.unknown().optional(),
  /** Scope the two application logins on a dedicated Cloud SQL instance to the app database. */
  appAccess: z.literal('database-only').optional(),
  /** OpenTofu-managed databases: PostgreSQL major version. Never lower than a migration source. */
  version: z.number().int().min(13).optional(),
  /**
   * Cloud SQL capacity: micro uses shared CPU, small has one dedicated vCPU, medium two and large four.
   * New standalone databases record micro unless the owner selects a size.
   */
  size: z.enum(['micro', 'small', 'medium', 'large']).optional(),
  server: z.union([awsDatabaseServerSchema, azureDatabaseServerSchema]).optional(),
  /**
   * Refuse to delete the database until this is turned off in its own reviewed
   * change. New standalone Cloud SQL declarations record this as enabled.
   */
  deletionProtection: z.boolean().optional(),
  /**
   * 'dedicated' gives an environment its own Cloud SQL instance. 'app' puts its
   * database on a project server. New dedicated databases retain per-environment settings.
   */
  placement: z.enum(['app', 'dedicated']).optional(),
  /**
   * How many connections this environment's database on a shared Cloud SQL server accepts at once
   * (default 5). An app with a web service, a worker and scheduled jobs usually needs more.
   */
  connections: z.number().int().min(1).max(sharedCloudSqlConnections.max).optional(),
  /** Use this app environment's existing dedicated Cloud SQL instance for a new isolated tenant. */
  hostEnvironment: z.string().min(1).optional(),
  /** Enable IAM-authenticated Data API queries on an existing dedicated Cloud SQL host. */
  allowWorkerQueries: z.literal(true).optional(),
}).strict();

export const cacheSpecSchema = z.object({
  provider: providerIdSchema,
  engine: z.literal('redis').default('redis'),
  /** Redis version, for example "7.2". No default: a new cache needs one, and an existing cache keeps what it runs. */
  version: z.string().regex(/^\d+\.(?:\d+|x)$/, 'Use a Redis version such as "7.2".').optional(),
  /** Provider-native placement. Omitted values preserve an existing cache. */
  region: z.string().trim().min(1).optional(),
  /** Existing provider-native network name or full resource id. */
  network: z.string().trim().min(1).optional(),
  /** Existing provider-native subnet name or full resource id. */
  subnetwork: z.string().trim().min(1).optional(),
  /** Provider-native service tier, for example BASIC or STANDARD_HA. */
  tier: z.string().trim().min(1).optional(),
  /** Provider-native capacity string, for example 1gb. */
  size: z.string().trim().min(1).optional(),
}).strict();

export const deploySpecSchema = z.object({
  strategy: z.enum(['branch', 'manual']).default('manual'),
  trigger: z.enum(['ci', 'native']).optional(),
  /** The owner declares this release reads and writes no persistent application data, including external stores. */
  statelessRollback: z.literal(true).optional(),
  /** Git branch used as the source ref. Defaults to main. */
  branch: z.string().min(1).optional(),
  /** Managed CI defaults to automatic for previews and manual for live sites.
   * An explicit value also controls the switch on a supported native branch connection. */
  autoDeploy: z.boolean().optional(),
  /** Environment whose verified exact-SHA release is required before this manual deployment. */
  promoteFrom: z.string().min(1).optional(),
  /** Same-repository reusable full-test workflow required before promotion. */
  promotionTests: z.object({
    workflow: z.string().regex(
      /^\.github\/workflows\/[A-Za-z0-9_-]+\.ya?ml$/,
      'promotionTests.workflow must be a literal .github/workflows/filename.yml or .yaml path'
    ),
    /** Forward NODE_AUTH_TOKEN only when the test workflow installs private packages. */
    packageReadToken: z.boolean().optional(),
  }).strict().optional(),
}).strict();

export function effectiveBranchCiAutoDeploy(
  configured: boolean | undefined,
  production?: boolean
): boolean {
  return configured ?? production === false;
}

export const collaborationLabelSpecSchema = z.object({
  name: z.string().min(1),
  color: z.string().regex(/^[0-9a-fA-F]{6}$/, 'label color must be a 6-character hex value without #').optional(),
  description: z.string().max(100).optional(),
}).strict();

// Parse object default templates so their nested defaults retain the existing
// desired-state contract. Zod 4 .default() would return an unparsed template.
export const collaborationSpecSchema = z.object({
  provider: z.literal('github').default('github'),
  enabled: z.boolean().default(true),
  /** GitHub repository owner/name. Defaults to the project gitRemoteUrl. */
  repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'repository must be owner/name').optional(),
  /** Environment whose hv_plan should include project-level repo collaboration actions. */
  canonicalEnvironment: z.string().min(1).optional(),
  issues: z.object({
    enabled: z.boolean().default(true),
    labels: z.array(collaborationLabelSpecSchema).default([]),
    templates: z.boolean().default(true),
  }).strict().prefault({}),
  pullRequests: z.object({
    targetBranch: z.string().min(1).default('main'),
    requirePr: z.boolean().default(true),
    requireReview: z.boolean().default(false),
    requiredReviewers: z.number().int().min(1).max(6).default(1),
    dismissStaleReviews: z.boolean().default(false),
    requireCodeOwnerReviews: z.boolean().default(false),
    requireStatusChecks: z.boolean().default(false),
    statusChecks: z.array(z.string().min(1)).default([]),
    strictStatusChecks: z.boolean().default(true),
    enforceAdmins: z.boolean().default(false),
  }).strict().prefault({}),
  collaborators: z.array(z.object({
    username: z.string().min(1),
    permission: z.enum(['pull', 'triage', 'push', 'maintain', 'admin']).default('push'),
  }).strict()).default([]),
}).strict().prefault({});

const automationIdSchema = z.string().regex(
  /^[a-z][a-z0-9-]{0,62}$/,
  'automation ids must be lowercase slugs starting with a letter'
);

const githubAutomationTriggersSchema = z.object({
  pullRequest: z.boolean().default(false),
  push: z.array(z.string().min(1)).default([]),
  schedule: githubScheduleSpecSchema.optional(),
  manual: z.boolean().default(true),
}).strict().prefault({});

const githubAutomationRuntimeSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('node'),
    /** Explicit check override; otherwise the project Node runtime is used. */
    version: z.string().min(1).optional(),
    /** Explicit check install command; otherwise a matching project runtime installCommand is inherited. */
    installCommand: z.string().min(1).optional(),
  }).strict(),
  z.object({
    kind: z.literal('python'),
    version: z.string().min(1).optional(),
    /** Explicit check install command; otherwise a matching project runtime installCommand is inherited. */
    installCommand: z.string().min(1).optional(),
  }).strict(),
]);

const githubFailureArtifactPathSchema = z.string().min(1).superRefine((value, ctx) => {
  const unsafe = value.trim() !== value
    || /[\r\n\0]/.test(value)
    || value.startsWith('/')
    || value.split('/').includes('..')
    || /(^|\/)\.git(?:\/|$)/i.test(value)
    || /(^|\/)\.env(?:\.|\/|$)/i.test(value)
    || /(^|\/)(?:secret|secrets|credentials)(?:\.|\/|$)/i.test(value)
    || ['.', '*', '**', '**/*'].includes(value);
  if (unsafe) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'failure artifact paths must be narrow relative result paths and cannot target credentials, .env, .git, or the whole workspace',
    });
  }
});

const githubFailureArtifactPatternSchema = z.string().min(1).superRefine((value, ctx) => {
  const literalPrefix = value.endsWith('*') ? value.slice(0, -1) : value;
  const unsafe = value.trim() !== value
    || /[\r\n\0/\\]/.test(value)
    || value.includes('${{')
    || literalPrefix.length < 3
    || !/^[A-Za-z0-9][A-Za-z0-9._-]*(?:\*)?$/.test(value);
  if (unsafe) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'failure artifact patterns must be a narrow artifact name or identifier-shaped prefix ending in *',
    });
  }
});

const githubAiAgentSchema = z.object({
  provider: z.literal('openai').default('openai'),
  model: z.literal('gpt-5.6-sol').default('gpt-5.6-sol'),
  effort: z.enum(['low', 'medium', 'high', 'xhigh']).default('high'),
}).strict().prefault({});

const githubAuditInstructionsSchema = z.string().min(1).max(12_000).superRefine((value, ctx) => {
  if (value.includes('${{') || /[\0]/.test(value)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'code-audit instructions cannot contain GitHub expressions or null bytes',
    });
  }
});

const githubAuditDocumentationDomainSchema = z.string().min(1).max(253).superRefine((value, ctx) => {
  const labels = value.split('.');
  const parsed = parseDomain(value, { detectSpecialUse: true });
  const unsafe = value !== value.trim().toLowerCase()
    || value.includes('${{')
    || value.includes('*')
    || labels.length < 2
    || labels.some((label) => (
      label.length === 0
      || label.length > 63
      || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)
    ))
    || parsed.hostname !== value
    || parsed.isIp
    || parsed.isSpecialUse
    || parsed.isIcann !== true;
  if (unsafe) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'code-audit documentationDomains must contain exact lowercase public hostnames without schemes, paths, credentials, expressions, wildcards, or local/private suffixes',
    });
  }
});

const githubAuditDocumentationDomainsSchema = z.array(githubAuditDocumentationDomainSchema)
  .max(32)
  .superRefine((domains, ctx) => {
    if (new Set(domains).size !== domains.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'code-audit documentationDomains cannot contain duplicate hostnames',
      });
    }
  });

const githubAuditShardsSchema = z.array(z.object({
  id: automationIdSchema,
  /** The complete, non-overlapping audit scope assigned to this shard. */
  instructions: githubAuditInstructionsSchema,
}).strict())
  .max(8)
  .superRefine((shards, ctx) => {
    if (shards.length === 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'code-audit shards must contain at least two scopes when configured',
      });
    }
    const ids = shards.map((shard) => shard.id);
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'code-audit shard ids must be unique',
      });
    }
  });

const githubCheckCacheSpecSchema = z.object({
  name: z.string().trim().min(1).max(80).refine(
    (value) => !/[\r\n\0]/.test(value),
    'check cache name must be a single line'
  ),
  path: githubFailureArtifactPathSchema,
  hashFiles: z.array(githubFailureArtifactPathSchema).min(1).max(8),
}).strict();

export const githubCheckAutomationSpecSchema = z.object({
  kind: z.literal('check'),
  enabled: z.boolean().default(true),
  category: z.enum([
    'test',
    'lint',
    'typecheck',
    'build',
    'dependency-audit',
    'performance',
    'accessibility',
  ]),
  triggers: githubAutomationTriggersSchema,
  runtime: githubAutomationRuntimeSchema,
  /** Hosted operating system for this check; Linux remains the default. */
  runner: z.enum(['ubuntu-latest', 'macos-latest']).optional(),
  /**
   * Application checks skip expensive steps for Hypervibe-only PRs while
   * retaining a successful required check. Use "all" for infrastructure
   * validators that intentionally inspect those files.
   */
  changeScope: z.enum(['application', 'all']).default('application'),
  commands: z.array(z.string().min(1)).min(1),
  caches: z.array(githubCheckCacheSpecSchema).max(8).default([]),
  failureArtifacts: z.array(githubFailureArtifactPathSchema).default([]),
}).strict();

export const githubAutofixAutomationSpecSchema = z.object({
  kind: z.literal('autofix'),
  enabled: z.boolean().default(true),
  /** Check automation ids whose completed failed runs may produce a patch. */
  sources: z.array(automationIdSchema).min(1),
  agent: githubAiAgentSchema,
  draftPullRequest: z.literal(true).default(true),
}).strict();

export const githubPullRequestReviewAutomationSpecSchema = z.object({
  kind: z.literal('pull-request-review'),
  enabled: z.boolean().default(true),
  agent: githubAiAgentSchema,
}).strict();

export const githubCodeAuditAutomationSpecSchema = z.object({
  kind: z.literal('code-audit'),
  enabled: z.boolean().default(true),
  schedule: githubScheduleSpecSchema,
  agent: githubAiAgentSchema,
  /** Additional reviewed audit rules. Repository and fetched content remain untrusted evidence. */
  instructions: githubAuditInstructionsSchema.optional(),
  /** Independent bounded scopes that run in parallel and combine only after every report exists. */
  shards: githubAuditShardsSchema.default([]),
  /** Exact public documentation hosts available to the read-only Codex network profile. */
  documentationDomains: githubAuditDocumentationDomainsSchema.default([]),
  /** Stable issue-per-finding lifecycle; line numbers are deliberately excluded from fingerprints. */
  findings: z.object({
    createIssues: z.literal(true).default(true),
    closeAfterCleanRuns: z.literal(1).default(1),
  }).strict().prefault({}),
}).strict();

export const githubAutomationSpecSchema = z.discriminatedUnion('kind', [
  githubCheckAutomationSpecSchema,
  githubAutofixAutomationSpecSchema,
  githubPullRequestReviewAutomationSpecSchema,
  githubCodeAuditAutomationSpecSchema,
]);

const githubCollaborationSpecSchema = z.object({
  issues: z.object({
    enabled: z.boolean().default(true),
    labels: z.array(collaborationLabelSpecSchema).default([]),
    templates: z.boolean().default(true),
  }).strict().prefault({}),
  pullRequests: z.object({
    targetBranch: z.string().min(1).default('main'),
    deleteBranchOnMerge: z.boolean().optional(),
    requirePr: z.boolean().default(true),
    requireReview: z.boolean().default(false),
    requiredReviewers: z.number().int().min(1).max(6).default(1),
    dismissStaleReviews: z.boolean().default(false),
    requireCodeOwnerReviews: z.boolean().default(false),
    requireStatusChecks: z.boolean().default(false),
    statusChecks: z.array(z.string().min(1)).default([]),
    strictStatusChecks: z.boolean().default(true),
    enforceAdmins: z.boolean().default(false),
  }).strict().prefault({}),
  collaborators: z.array(z.object({
    username: z.string().min(1),
    permission: z.enum(['pull', 'triage', 'push', 'maintain', 'admin']).default('push'),
  }).strict()).default([]),
}).strict().prefault({});

export const githubSpecSchema = z.object({
  enabled: z.boolean().default(true),
  /** GitHub repository owner/name. Defaults to the project gitRemoteUrl. */
  repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'repository must be owner/name').optional(),
  /** Run autonomous daily issue and pull request maintenance. */
  backlogReview: z.boolean().optional(),
  /** Environment whose hv_plan owns project-level GitHub infrastructure. */
  canonicalEnvironment: z.string().min(1).optional(),
  collaboration: githubCollaborationSpecSchema,
  actions: z.record(automationIdSchema, githubAutomationSpecSchema).default({}),
  /** Existing workflow names that autofix may consume but Hypervibe does not own. */
  externalWorkflows: z.record(automationIdSchema, z.object({
    workflowName: z.string().min(1),
    /** Exact artifact name or narrow trailing-wildcard pattern. Optional only for legacy spec readability. */
    failureArtifactPattern: githubFailureArtifactPatternSchema.optional(),
    failureArtifacts: z.array(githubFailureArtifactPathSchema).default([]),
  }).strict()).default({}),
  dependencies: z.object({
    alerts: z.boolean().default(false),
    securityUpdates: z.boolean().default(false),
    autoMergePatches: z.boolean().optional(),
    majorVersionUpdates: z.boolean().optional(),
    versionUpdates: z.array(z.object({
      ecosystem: z.string().min(1),
      directory: z.string().startsWith('/').default('/'),
      interval: z.enum(['daily', 'weekly', 'monthly']).default('weekly'),
      targetBranch: z.string().min(1).optional(),
    }).strict()).default([]),
  }).strict().prefault({}),
  security: z.object({
    codeScanning: z.union([z.boolean(), z.literal('whenAvailable')]).default(false),
    secretScanning: z.union([z.boolean(), z.literal('whenAvailable')]).default(false),
    pushProtection: z.union([z.boolean(), z.literal('whenAvailable')]).default(false),
  }).strict().prefault({}),
}).strict().superRefine((github, ctx) => {
  for (const [id, automation] of Object.entries(github.actions)) {
    if (automation.kind === 'check') {
      const triggers = automation.triggers;
      if (!triggers.manual && !triggers.pullRequest && triggers.push.length === 0 && !triggers.schedule) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'check automation requires at least one trigger',
          path: ['actions', id, 'triggers'],
        });
      }
    }
    if (automation.kind !== 'autofix') continue;
    const seen = new Set<string>();
    for (const source of automation.sources) {
      if (seen.has(source)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `autofix source "${source}" is listed more than once`,
          path: ['actions', id, 'sources'],
        });
      }
      seen.add(source);
      const managed = github.actions[source];
      const external = github.externalWorkflows[source];
      if (!managed && !external) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `autofix source "${source}" is not a managed check or external workflow`,
          path: ['actions', id, 'sources'],
        });
      } else if (managed && managed.kind !== 'check') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `autofix source "${source}" must reference a check automation`,
          path: ['actions', id, 'sources'],
        });
      } else if (automation.enabled && managed?.kind === 'check' && !managed.enabled) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `enabled autofix source "${source}" references a disabled check`,
          path: ['actions', id, 'sources'],
        });
      } else if (automation.enabled && external && external.failureArtifacts.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `external workflow "${source}" must declare at least one failure artifact before autofix can consume it`,
          path: ['externalWorkflows', source, 'failureArtifacts'],
        });
      }
    }
  }
  if (github.dependencies.autoMergePatches && github.actions['dependabot-patches']?.enabled) {
    ctx.addIssue({ code: 'custom', path: ['actions', 'dependabot-patches'],
      message: 'The Dependabot patch workflow already owns this file name. Choose another action name or disable autoMergePatches.' });
  }
  if (github.security.pushProtection && !github.security.secretScanning) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'pushProtection requires secretScanning',
      path: ['security', 'pushProtection'],
    });
  }
});

/**
 * Provider-neutral repository and primary application-CI selection.
 * Project-level GitHub feature desired state remains on the legacy `github`
 * block during the compatibility slice; new providers must not introduce a
 * parallel top-level block.
 */
const devopsScopeSchema = z.string().trim().min(1).max(2_048).superRefine((scope, ctx) => {
  if (/[\0\r\n]/.test(scope)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'devops.code.scope cannot contain control characters' });
    return;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(scope)) {
    try {
      const url = new URL(scope);
      if (url.username || url.password || url.search || url.hash) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'devops.code.scope cannot contain credentials, query parameters, or fragments',
        });
      }
    } catch {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'devops.code.scope URL is invalid' });
    }
  }
});

export const devopsSpecSchema = z.object({
  code: z.object({
    provider: providerIdSchema,
    /** Provider-owned canonical repository scope (owner/repo for GitHub). */
    scope: devopsScopeSchema,
    /**
     * Repository lifecycle is explicit. The default preserves the existing
     * repository contract; managed creation and deletion are never inferred
     * from a missing project or from repository file writes.
     */
    repository: z.object({
      state: z.literal('present').default('present'),
      /** Hypervibe never creates or deletes code repositories. */
      management: z.literal('external').default('external'),
      visibility: z.enum(['private', 'internal', 'public']).default('private'),
      defaultBranch: z.string().min(1).max(255).superRefine((branch, ctx) => {
        const components = branch.split('/');
        if (
          branch === '@'
          || /[\x00-\x20\x7f~^:?*\[\\]/.test(branch)
          || branch.includes('..')
          || branch.includes('@{')
          || components.some((component) => (
            component.length === 0
            || component.startsWith('.')
            || component.endsWith('.')
            || component.endsWith('.lock')
          ))
        ) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'defaultBranch must be a safe Git ref name' });
        }
      })
        .default('main'),
    }).strict().prefault({}),
  }).strict(),
  ci: z.object({
    provider: providerIdSchema,
    /** Removed: non-secret GitHub Actions repository variables journal. */
    repositoryVariables: z.unknown().optional(),
    runner: z.object({
      mode: z.literal('provider-hosted'),
    }).strict().default({ mode: 'provider-hosted' }),
  }).strict().superRefine((ci, ctx) => {
    if (ci.repositoryVariables !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['repositoryVariables'],
        message: 'devops.ci.repositoryVariables has been removed. Store non-secret flags directly in your workflow YAML (env:) or repo config in git, or set them directly with gh variable set.',
      });
    }
  }).optional(),
  /** Environment that owns project-level DevOps lifecycle actions. */
  canonicalEnvironment: z.string().min(1).optional(),
}).strict();

export const envFileSpecSchema = z.object({
  /**
   * runtime: include high-confidence app runtime keys from .env (default).
   * all: include every non-provider key from .env.
   * explicit: include only keys listed in include.
   * off: never load .env for deploy planning/apply.
   */
  mode: z.enum(['runtime', 'all', 'explicit', 'off']).default('runtime'),
  /** Exact .env keys to include in addition to the mode's defaults. */
  include: z.array(z.string().min(1)).default([]),
  /** Exact .env keys to omit even if the mode or include list would select them. */
  exclude: z.array(z.string().min(1)).default([]),
}).strict().prefault({});

/**
 * Services that receive the secret, in every environment it targets. Omitted:
 * every service of each environment. Named: those services only.
 */
const secretServicesSchema = z.array(z.string().min(1)).min(1, 'services must name at least one service; omit it to target every service')
  .refine(names => new Set(names).size === names.length, 'services cannot contain duplicates');

const REMOVED_CREDENTIAL_TRACKING_MESSAGE =
  'Legacy secrets.*.credential role tracking was removed. Remove credential from the secret declaration. Use hv_secrets action="collect" to supply an outside key.';

export const delegatedSecretSpecSchema = z.object({
  /** Removed: legacy credential role tracking (DG-137 rejected with upgrade guidance). */
  credential: z.unknown().optional(),
  /** Delegated values are supplied explicitly at plan time and never stored in the spec. */
  ownership: z.literal('delegated').default('delegated'),
  /** Non-secret identity that documents who is responsible for supplying and rotating the value. */
  principal: z.string().min(1),
  /** Runtime environments in which this secret must be injected. */
  environments: z.array(z.string().min(1)).default([]),
  /** Limit the secret to these services instead of every service in each environment. */
  services: secretServicesSchema.optional(),
  /** Optional GitHub Actions destinations managed by the canonical GitHub environment plan. */
  githubActions: z.object({
    repository: z.boolean().default(false),
    environments: z.array(z.string().min(1)).default([]),
  }).strict().optional(),
  /** Missing or unaccepted values block convergence until the principal supplies a secretRef. */
  required: z.boolean().default(true),
  /** Never replace an accepted live value from a local env file or ordinary envVars input. */
  driftPolicy: z.literal('preserve').default('preserve'),
}).strict().superRefine((secret, ctx) => {
  if (secret.credential !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: REMOVED_CREDENTIAL_TRACKING_MESSAGE,
      path: ['credential'],
    });
  }
  if (
    secret.environments.length === 0
    && !secret.githubActions?.repository
    && (secret.githubActions?.environments.length ?? 0) === 0
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'delegated secrets require at least one runtime or GitHub Actions destination',
      path: ['environments'],
    });
  }
  if (secret.services && secret.environments.length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'services limits runtime injection and requires at least one runtime environment',
      path: ['services'],
    });
  }
  const githubEnvironments = secret.githubActions?.environments ?? [];
  if (new Set(githubEnvironments).size !== githubEnvironments.length) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'GitHub Actions environment destinations cannot contain duplicates',
      path: ['githubActions', 'environments'],
    });
  }
});

const generatedSecretConflictsSchema = z.array(environmentVariableNameSchema)
  .superRefine((keys, ctx) => {
    if (new Set(keys).size !== keys.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'generated secret conflicts cannot contain duplicates',
      });
    }
  })
  .transform((keys) => [...keys].sort());

export const hypervibeRandomSecretSpecSchema = z.object({
  /** Removed: legacy credential role tracking (DG-137 rejected with upgrade guidance). */
  credential: z.unknown().optional(),
  /** Hypervibe generates and owns this value; users never supply it. */
  ownership: z.literal('hypervibe'),
  /** Stable, opinionated generation contract. */
  generator: z.literal('random-base64url-32-v1'),
  /** Incrementing this value requests a reviewed rotation. */
  generation: z.number().int().positive().default(1),
  /** Prevent replacement after the first verified install. */
  replacementPolicy: z.literal('immutable').optional(),
  /** Exact legacy or alternate runtime keys that must be verified absent. */
  conflictsWith: generatedSecretConflictsSchema.optional(),
  /** Runtime environments in which this secret must be injected. */
  environments: z.array(z.string().min(1)).min(
    1,
    'Hypervibe-owned secrets require at least one runtime environment'
  ),
  /** Limit the secret to these services instead of every service in each environment. */
  services: secretServicesSchema.optional(),
}).strict().superRefine((secret, ctx) => {
  if (secret.credential !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: REMOVED_CREDENTIAL_TRACKING_MESSAGE,
      path: ['credential'],
    });
  }
  if (secret.conflictsWith !== undefined && secret.replacementPolicy !== 'immutable') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'generated secret conflictsWith requires replacementPolicy="immutable"',
      path: ['conflictsWith'],
    });
  }
});

export const hypervibeSecretSpecSchema = hypervibeRandomSecretSpecSchema;

const nonSecretFederationIdSchema = z.string().trim().min(1)
  .refine((value) => !/\s/.test(value), 'federation identifier cannot contain whitespace')
  .refine(
    (value) => !looksLikeStaticAiApiKey(value),
    'Static API keys cannot be stored in federated identifier fields; enter the non-secret provider, rule, or service account ID instead.'
  );

const openaiFederationConfigSchema = z.object({
  identityProviderId: nonSecretFederationIdSchema,
  serviceAccountId: nonSecretFederationIdSchema,
  audience: nonSecretFederationIdSchema.default(OPENAI_WIF_DEFAULT_AUDIENCE),
}).strict();

const anthropicFederationConfigSchema = z.object({
  federationRuleId: nonSecretFederationIdSchema.refine(
    (value) => value.startsWith('fdrl_'),
    'Anthropic federationRuleId must start with "fdrl_"'
  ),
  organizationId: nonSecretFederationIdSchema,
  serviceAccountId: nonSecretFederationIdSchema.refine(
    (value) => value.startsWith('svac_'),
    'Anthropic serviceAccountId must start with "svac_"'
  ).optional(),
  workspaceId: nonSecretFederationIdSchema.refine(
    (value) => value.startsWith('wrkspc_'),
    'Anthropic workspaceId must start with "wrkspc_"'
  ).optional(),
  audience: nonSecretFederationIdSchema.optional(),
}).strict();

const geminiFederationConfigSchema = z.object({
  projectId: nonSecretFederationIdSchema.refine(
    (value) => GCP_PROJECT_ID_PATTERN.test(value),
    'Gemini (Vertex AI) projectId must be a valid Google Cloud project ID (6-30 lowercase letters, digits, or hyphens)'
  ).optional(),
  location: nonSecretFederationIdSchema.refine(
    (value) => /^(?:global|[a-z]+-[a-z]+[0-9]+)$/.test(value),
    'Gemini (Vertex AI) location must be "global" or a Google Cloud region such as "us-central1"'
  ).default(GEMINI_VERTEX_DEFAULT_LOCATION),
}).strict();

const federatedCommonFields = {
  /** Non-secret OIDC federation identifiers; injected as non-secret env vars (cloud runtime) or Actions variables (GitHub). */
  ownership: z.literal('federated'),
  /** Cloud runtime environments (Google Cloud, AWS, or Azure; not Railway) that receive these non-secret federation env vars. */
  environments: z.array(z.string().min(1)).default([]),
  /** Limit runtime injection to named services instead of every service in each environment. */
  services: secretServicesSchema.optional(),
  /** Optional GitHub Actions destinations managed by the canonical GitHub environment plan. */
  githubActions: z.object({
    repository: z.boolean().default(false),
    environments: z.array(z.string().min(1)).default([]),
  }).strict().optional(),
};

export const federatedSecretSpecSchema = z.discriminatedUnion('provider', [
  z.object({
    ...federatedCommonFields,
    provider: z.literal('openai'),
    federation: openaiFederationConfigSchema,
  }).strict(),
  z.object({
    ...federatedCommonFields,
    provider: z.literal('anthropic'),
    federation: anthropicFederationConfigSchema,
  }).strict(),
  z.object({
    ...federatedCommonFields,
    provider: z.literal('gemini'),
    federation: geminiFederationConfigSchema.default({ location: GEMINI_VERTEX_DEFAULT_LOCATION }),
  }).strict(),
]).superRefine((secret, ctx) => {
  const hasGitHubTarget = Boolean(
    secret.githubActions?.repository || (secret.githubActions?.environments.length ?? 0) > 0
  );
  if (secret.environments.length === 0 && !hasGitHubTarget) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'federated credentials require at least one cloud runtime environment or GitHub Actions destination',
      path: ['environments'],
    });
  }
  if (secret.provider === 'gemini' && hasGitHubTarget) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Keyless Gemini (Vertex AI) currently supports Google Cloud (Cloud Run) runtime environments only, not GitHub Actions.',
      path: ['githubActions'],
    });
  }
  if (secret.services && secret.environments.length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'services limits runtime injection and requires at least one runtime environment',
      path: ['services'],
    });
  }
  if (new Set(secret.environments).size !== secret.environments.length) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'federated credential environments cannot contain duplicates',
      path: ['environments'],
    });
  }
  const githubEnvironments = secret.githubActions?.environments ?? [];
  if (new Set(githubEnvironments).size !== githubEnvironments.length) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'GitHub Actions environment destinations cannot contain duplicates',
      path: ['githubActions', 'environments'],
    });
  }
});

/** Existing specs default to delegated; Hypervibe and federated ownership are always explicit. */
export const projectSecretSpecSchema = z.union([
  delegatedSecretSpecSchema,
  hypervibeSecretSpecSchema,
  federatedSecretSpecSchema,
]);

export const migrationsSpecSchema = z.object({
  mode: z.enum(['none', 'releaseCommand', 'tool']),
  runInDeploy: z.boolean().optional(),
  command: z.string().min(1).optional(),
}).strict();

export const domainRegistrationSpecSchema = z.object({
  provider: z.literal('cloudflare').default('cloudflare'),
  register: z.boolean().default(true),
  accountId: z.string().min(1).optional(),
  years: z.number().int().min(1).max(10).optional(),
  autoRenew: z.boolean().optional(),
  privacyMode: z.enum(['redaction', 'off']).optional(),
}).strict();

export const iosTestflightGroupSpecSchema = z.object({
  internal: z.boolean().default(false),
  publicLinkEnabled: z.boolean().optional(),
  publicLinkLimit: z.number().int().min(1).max(10000).optional(),
  feedbackEnabled: z.boolean().optional(),
  hasAccessToAllBuilds: z.boolean().optional(),
  testers: z.array(z.string().email()).default([]),
}).strict();

const runtimeEnvVarNameSchema = z.string().regex(
  /^[A-Za-z_][A-Za-z0-9_]*$/,
  'runtime environment variable names must start with a letter or underscore and contain only letters, numbers, and underscores'
);

const repositoryRelativePathSchema = z.string().min(1).refine(
  (value) => (
    !value.startsWith('/')
    && !value.startsWith('\\')
    && !value.split(/[\\/]/).includes('..')
  ),
  'must be a repository-relative path without parent-directory traversal'
);

/** Literal tracked inputs, never shell globs or paths outside the repository. */
const releaseInputPathSchema = repositoryRelativePathSchema.refine(
  (value) => value === '.' || (/^[A-Za-z0-9_.@/-]+$/.test(value)
    && !value.split('/').some((part) => part === '' || part === '.' || part === '..')),
  'must be a literal repository-relative file or directory, without globs'
);
const releaseCommandSchema = z.string().trim().min(1).refine(
  value => !value.includes('${{'), 'release command cannot contain GitHub expression interpolation'
);

export const apiReleaseSpecSchema = z.object({
  service: z.string().min(1),
  versions: z.record(z.string().regex(/^v[1-9][0-9]*$/), z.object({
    path: z.string().regex(/^\/v[1-9][0-9]*$/, 'API routes must use an explicit major version such as /v1'),
    contract: releaseInputPathSchema.refine(value => value.endsWith('.json'), 'API contracts must be self-contained JSON files'),
    status: z.enum(['supported', 'deprecated', 'retired']).default('supported'),
    retirement: z.object({ id: z.string().trim().min(1).max(100), reason: z.string().trim().min(1).max(500) }).strict().optional(),
  }).strict()).refine(value => Object.keys(value).length > 0 && Object.keys(value).length <= 32, 'declare between 1 and 32 API versions'),
  consumers: z.record(z.string().regex(/^[a-z][a-z0-9-]*$/), z.object({
    versions: z.array(z.string().regex(/^v[1-9][0-9]*$/)).min(1),
  }).strict()).default({}),
  compatibility: z.object({
    command: releaseCommandSchema,
    workingDirectory: releaseInputPathSchema.default('.'),
    installCommand: releaseCommandSchema.optional(),
  }).strict(),
}).strict().superRefine((api, ctx) => {
  for (const [name, version] of Object.entries(api.versions)) {
    if (version.path !== '/' + name) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'API path must match its version name', path: ['versions', name, 'path'] });
    if ((version.status === 'retired') !== Boolean(version.retirement)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Only retired API versions require an explicit retirement id and reason', path: ['versions', name, 'retirement'] });
  }
  for (const [name, consumer] of Object.entries(api.consumers)) {
    for (const version of consumer.versions) {
      if (!api.versions[version] || api.versions[version].status === 'retired') ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'API consumers must name supported or deprecated versions', path: ['consumers', name, 'versions'] });
    }
  }
});

export const iosReleaseSigningSpecSchema = z.discriminatedUnion('provider', [
  z.object({
    /** The project build command owns signing and explicitly names any secrets it needs. */
    provider: z.literal('project'),
  }).strict(),
  z.object({
    /** Hypervibe installs existing Match assets read-only before invoking the project build. */
    provider: z.literal('match'),
    gitBranch: z.string().min(1).regex(
      /^[A-Za-z0-9._/-]+$/,
      'gitBranch contains unsupported characters'
    ).default('main'),
  }).strict(),
]);

const appStoreReleaseSecretNames = [
  'APP_STORE_CONNECT_KEY_ID',
  'APP_STORE_CONNECT_ISSUER_ID',
  'APP_STORE_CONNECT_PRIVATE_KEY',
];

const matchSigningSecretNames = [
  'MATCH_GIT_URL',
  'MATCH_PASSWORD',
  'MATCH_GIT_BASIC_AUTHORIZATION',
];

export const iosReleaseSpecSchema = z.object({
  /** A different environment can host the released backend while this environment retains its mobile identity and signing credentials. */
  serverEnvironment: z.string().regex(/^[A-Za-z0-9_-]+$/).optional(),
  /** Server services whose successful deployment evidence gates this mobile release. */
  services: z.array(z.string().min(1)).min(1),
  trigger: z.enum(['manual', 'after-server-deploy']).default('after-server-deploy'),
  /** Promote an already tested binary from this environment; never rebuild it for submission. */
  promoteFrom: z.string().min(1).optional(),
  apiVersion: z.string().regex(/^v[1-9][0-9]*$/).optional(),
  build: z.object({
    workingDirectory: repositoryRelativePathSchema.default('.'),
    inputs: z.array(releaseInputPathSchema).min(1).optional(),
    command: z.string().min(1).refine(
      (value) => !value.includes('${{'),
      'build command cannot contain GitHub expression interpolation'
    ),
    ipaPath: repositoryRelativePathSchema.refine(
      (value) => value.toLowerCase().endsWith('.ipa'),
      'ipaPath must end in .ipa'
    ),
    /** Exact public top-level metadata required in the finished IPA; never secret values. */
    expectedInfoPlist: z.record(
      z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/, 'expectedInfoPlist keys must be literal top-level Info.plist names')
        .refine((key) => key !== 'CFBundleIdentifier' && key !== 'CFBundleVersion',
          'bundle ID and build number are already validated by the managed release boundary'),
      z.string().min(1).max(2048)
        .refine((value) => value.trim().length > 0, 'expectedInfoPlist values must be nonempty strings')
        .refine((value) => !/[\u0000-\u001f\u007f-\u009f]/.test(value), 'expectedInfoPlist values cannot contain control characters')
        .refine((value) => !/\$[({]/.test(value), 'expectedInfoPlist values must be resolved literals without interpolation')
    ).refine((value) => Object.keys(value).length >= 1 && Object.keys(value).length <= 32,
      'declare between 1 and 32 expectedInfoPlist entries').optional(),
    /** Existing GitHub environment secret names needed only by the project build command. */
    requiredSecrets: z.array(runtimeEnvVarNameSchema).default([]),
    /** Existing GitHub environment used only by the build job for its declared credentials. */
    credentialsEnvironment: z.string().min(1).max(255).refine(
      (value) => value.trim().length > 0 && value === value.trim() && !/[\u0000-\u001f\u007f-\u009f]/.test(value) && !value.includes('${{'),
      'credentialsEnvironment must be a nonblank static name without outer whitespace, control characters or GitHub expressions'
    ).optional(),
  }).strict(),
  signing: iosReleaseSigningSpecSchema.default({ provider: 'project' }),
  testflight: z.object({
    /** Names declared under ios.testflight.groups. */
    groups: z.array(z.string().min(1)).min(1),
    usesNonExemptEncryption: z.boolean().default(false),
    submitForBetaReview: z.boolean().default(false),
    /** Accepted only while existing specs migrate to Hypervibe's managed release runtime. */
    scriptPath: repositoryRelativePathSchema.refine(
      (value) => value === 'scripts/hypervibe-ios-release.mjs',
      'TestFlight submission is managed by Hypervibe; custom scriptPath values are not supported'
    ).optional(),
  }).strict(),
}).strict();

/**
 * iOS identity + TestFlight desired state. Capabilities and tester
 * membership converge additively (never disabled/removed); extras on the
 * live side are reported as unmanaged. Release builds/uploads/distribution
 * run in isolated build/release jobs tied to server deploy evidence.
 * Hypervibe owns signing preparation and TestFlight submission when their
 * managed providers are selected; projects retain build commands and metadata.
 * Final App Store review remains an explicit, release-gated Hypervibe command.
 */
export const iosSpecSchema = z.object({
  bundleId: z.string().min(1).regex(/^[A-Za-z0-9][A-Za-z0-9.-]*$/, 'bundleId must be a reverse-DNS identifier'),
  /** Name used when registering the bundle ID; defaults to the project name at plan time. */
  appName: z.string().min(1).optional(),
  platform: z.enum(['IOS', 'MAC_OS']).default('IOS'),
  /** ASC capability types, e.g. PUSH_NOTIFICATIONS, ICLOUD, SIGN_IN_WITH_APPLE. */
  capabilities: z.array(z.string().min(1)).default([]),
  testflight: z.object({
    groups: z.record(z.string().min(1), iosTestflightGroupSpecSchema).default({}),
  }).strict().optional(),
  release: iosReleaseSpecSchema.optional(),
}).strict().superRefine((ios, ctx) => {
  for (const [name, group] of Object.entries(ios.testflight?.groups ?? {})) {
    if (group.publicLinkLimit !== undefined && !group.publicLinkEnabled) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'publicLinkLimit requires publicLinkEnabled',
        path: ['testflight', 'groups', name, 'publicLinkLimit'],
      });
    }
    if (group.internal && group.publicLinkEnabled) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'internal groups cannot have a public link',
        path: ['testflight', 'groups', name, 'publicLinkEnabled'],
      });
    }
  }
  for (const [index, groupName] of (ios.release?.testflight.groups ?? []).entries()) {
    if (!ios.testflight?.groups[groupName]) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `release TestFlight group "${groupName}" is not declared under ios.testflight.groups`,
        path: ['release', 'testflight', 'groups', index],
      });
    }
  }

  const buildSecretNames = new Set((ios.release?.build.requiredSecrets ?? []).map(name => name.toUpperCase()));
  const reservedSecretNames = [
    ...appStoreReleaseSecretNames,
    'HYPERVIBE_BUILD_NUMBER',
    ...(ios.release?.signing.provider === 'match' ? matchSigningSecretNames : []),
  ];
  for (const name of reservedSecretNames) {
    if (!buildSecretNames.has(name)) continue;
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `${name} is reserved for the Hypervibe-managed release boundary`,
      path: ['release', 'build', 'requiredSecrets'],
    });
  }
});

/**
 * A named message queue. Backend follows the hosting provider: Cloud Run
 * environments get real Pub/Sub topics + subscriptions; Railway environments
 * are postgres-backed (pg-boss model — queues ride the declared database,
 * hypervibe wires env vars and apps own the tables).
 */
export const queueSpecSchema = z.object({
  /** Subscriber ack deadline in seconds. Provider capability validation limits this to managed Pub/Sub queues. */
  ackDeadlineSeconds: z.number().int().min(10).max(600).optional(),
}).strict();

/**
 * Named, durable object storage. Provider adapters own provisioning and data
 * plane translation; services receive the selected provider's explicit native
 * runtime contract, plus provider-neutral bucket/provider identifiers.
 */
export const storageSpecSchema = z.object({
  provider: providerIdSchema,
  type: z.literal('bucket'),
  /** Provider-native region identifier. Bucket regions are treated as immutable. */
  region: z.string().min(1),
  /** Services that receive this bucket's generated runtime variables. */
  injectInto: z.array(z.string().min(1)),
  /** A retained backup destination is never wired into application services. */
  purpose: z.literal('backup').optional(),
  /** "s3": also give services S3-compatible variables (AWS_*), for apps written against S3 APIs. */
  access: z.enum(['native', 's3']).optional(),
  /** Keep replaced and deleted files recoverable for 30 days. */
  versioning: z.boolean().optional(),
  /** Copy this bucket to a separate archive on its hosting cloud each day. */
  automatedBackups: z.literal(true).optional(),
  /**
   * Let browsers send files straight to the bucket with a one-time upload address
   * the app hands out, instead of through the app (which caps request size).
   * The bucket stays private: every request still needs that address.
   */
  browserUploads: z.boolean().optional(),
  /**
   * Let the cloud move files that have not been read for a while to cheaper storage,
   * and back when they are read. Files stay instantly readable. Off unless set.
   * Google Cloud ("gcs"): Autoclass, down to Nearline. AWS ("s3"): S3 Intelligent-Tiering.
   */
  autoTiering: z.boolean().optional(),
}).strict().superRefine((storage, ctx) => {
  if (storage.purpose === 'backup' && storage.injectInto.length) ctx.addIssue({ code: z.ZodIssueCode.custom,
    path: ['injectInto'], message: 'Backup storage cannot be injected into application services.' });
  const railwayRegions = ['sjc', 'iad', 'ams', 'sin'];
  if (storage.provider === 'railway' && !railwayRegions.includes(storage.region)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Railway bucket region must be one of: ${railwayRegions.join(', ')}`,
      path: ['region'],
    });
  }
});

/** Hosting whose managed engine applies auto-tiering to each storage provider. Anything else would ignore the setting. */
const AUTO_TIERING_HOSTING: Record<string, { hosting: string; cloud: string }> = {
  gcs: { hosting: 'cloudrun', cloud: 'Google Cloud' },
  s3: { hosting: 'aws', cloud: 'AWS' },
};

/** Why autoTiering cannot be honored for this bucket; undefined when it can. A declared setting is never silently dropped. */
export function autoTieringProblem(storageProvider: string, hostingProvider: string): string | undefined {
  if (storageProvider === 'azureblob') {
    return 'Azure Smart tier sets the default for the whole storage account, including other containers. Remove autoTiering from this container.';
  }
  const supported = AUTO_TIERING_HOSTING[storageProvider];
  if (!supported) return 'autoTiering is available only for Google Cloud Storage ("gcs") and Amazon S3 ("s3") buckets. Remove autoTiering.';
  if (hostingProvider !== supported.hosting) {
    return `autoTiering needs the environment to be hosted on ${supported.cloud} (hosting.provider "${supported.hosting}"), where Hypervibe manages this bucket's settings. Remove autoTiering.`;
  }
  return undefined;
}

/**
 * One reviewed, one-use copy of durable environment data. The target database
 * and storage providers remain declared on the target environment; the source
 * providers are resolved from fromEnvironment. V1 deliberately supports only
 * whole-resource replacement, never application-specific row merging.
 */
export const dataMigrationSpecSchema = z.object({
  id: z.string()
    .regex(/^[a-z][a-z0-9-]{0,62}$/, 'data migration ids must be lowercase slugs starting with a letter'),
  fromEnvironment: z.string().min(1),
  include: z.object({
    database: z.boolean().default(false),
    storage: z.array(
      z.string().regex(/^[a-z][a-z0-9-]{0,60}$/, 'storage names: lowercase alphanumeric and dashes, starting with a letter')
    ).default([]),
  }).strict().superRefine((include, ctx) => {
    if (!include.database && include.storage.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'dataMigration.include must select the database or at least one storage resource',
        path: [],
      });
    }
    const duplicates = include.storage.filter((name, index) => include.storage.indexOf(name) !== index);
    if (duplicates.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `dataMigration.include.storage contains duplicate names: ${[...new Set(duplicates)].join(', ')}`,
        path: ['storage'],
      });
    }
  }),
}).strict();

/**
 * Provider-owned whole-environment maintenance. V1 deliberately exposes one
 * safe switch instead of application-specific read-only or bypass behavior.
 */
export const maintenanceSpecSchema = z.object({
  enabled: z.boolean(),
  /** Application pause leaves databases and buckets available for manual work. Omitted preserves legacy data maintenance. */
  mode: z.enum(['application', 'data']).optional(),
  /** Keep the page up while paused, or send public traffic to the separately prepared domainTarget. */
  page: z.enum(['active', 'off']).optional(),
}).strict();

export const stripePriceEnvBindingSpecSchema = z.object({
  /**
   * Stripe product id (prod_...) or product name. Name matching is exact
   * unless match="contains" is explicitly selected for legacy catalogs.
   */
  product: z.string().min(1),
  match: z.enum(['exact', 'contains']).default('exact'),
  interval: z.enum(['day', 'week', 'month', 'year']),
  currency: z.string().regex(/^[A-Za-z]{3}$/, 'currency must be a three-letter code').transform((value) => value.toLowerCase()).optional(),
  nickname: z.string().min(1).optional(),
  lookupKey: z.string().min(1).optional(),
}).strict();

const stripeCatalogIdSchema = z.string().regex(
  /^[a-z][a-z0-9-]{0,62}$/,
  'Stripe catalog ids must be lowercase slugs starting with a letter'
);

export const stripeCatalogPriceSpecSchema = z.object({
  /** Integer amount in the currency's minor unit (for example cents). */
  unitAmount: z.number().int().nonnegative(),
  currency: z.string()
    .regex(/^[A-Za-z]{3}$/, 'currency must be a three-letter code')
    .transform((value) => value.toLowerCase())
    .default('usd'),
  interval: z.enum(['month', 'year']),
  /** Hosting variable receiving this environment's provider price id. */
  envVar: applicationEnvVarNameSchema,
}).strict();

export const stripeCatalogProductSpecSchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1).optional(),
  /** Stripe Tax Code id used to classify this product for tax calculation. */
  taxCode: z.string()
    .regex(
      /^txcd_[0-9]{8}$/,
      'taxCode must be a Stripe tax code id such as txcd_10103001'
    )
    .optional(),
  prices: z.record(stripeCatalogIdSchema, stripeCatalogPriceSpecSchema),
}).strict().superRefine((product, ctx) => {
  if (Object.keys(product.prices).length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Stripe catalog products require at least one recurring price',
      path: ['prices'],
    });
  }
});

export const stripeCatalogSpecSchema = z.object({
  products: z.record(stripeCatalogIdSchema, stripeCatalogProductSpecSchema),
}).strict().superRefine((catalog, ctx) => {
  if (Object.keys(catalog.products).length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Stripe catalog requires at least one product',
      path: ['products'],
    });
  }
  const envVars = new Map<string, string>();
  for (const [productId, product] of Object.entries(catalog.products)) {
    for (const [priceId, price] of Object.entries(product.prices)) {
      const owner = `${productId}.${priceId}`;
      const existing = envVars.get(price.envVar);
      if (existing) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Stripe catalog prices "${existing}" and "${owner}" both manage ${price.envVar}`,
          path: ['products', productId, 'prices', priceId, 'envVar'],
        });
      } else {
        envVars.set(price.envVar, owner);
      }
    }
  }
});

export const STRIPE_DEFAULT_WEBHOOK_EVENTS = [
  'checkout.session.completed',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'invoice.paid',
  'invoice.payment_failed',
  'customer.created',
  'customer.updated',
  'payment_intent.succeeded',
  'payment_intent.payment_failed',
] as const;

export const stripeWebhookSpecSchema = z.object({
  /** Public HTTPS endpoint that receives Stripe events. */
  url: z.string().url().refine(
    (value) => value.toLowerCase().startsWith('https://'),
    'Stripe webhook URLs must use HTTPS'
  ),
  /** Exactly one service receives this endpoint's signing value. */
  service: z.string().min(1),
  /** Hosting variable that receives the signing value returned at endpoint creation. */
  envVar: applicationEnvVarNameSchema.default('STRIPE_WEBHOOK_SECRET'),
  /** Stripe events delivered to this endpoint. */
  events: z.array(z.string().min(1)).min(1).default([...STRIPE_DEFAULT_WEBHOOK_EVENTS]),
}).strict().superRefine((webhook, ctx) => {
  const seen = new Set<string>();
  for (const [index, event] of webhook.events.entries()) {
    if (seen.has(event)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Stripe webhook event "${event}" is listed more than once`,
        path: ['events', index],
      });
    }
    seen.add(event);
  }
});

export const stripeEnvironmentSyncSpecSchema = z.object({
  /** Required for shared credentials when no accepted payment mode is recorded. */
  mode: z.enum(['sandbox', 'live']).optional(),
  /**
   * Stripe connection scope. Defaults to this Hypervibe environment name,
   * allowing development/staging/production to use isolated Stripe sandboxes.
   */
  environment: z.string().min(1).optional(),
  /** Services receiving the managed Stripe variables. Defaults to every service. */
  services: z.array(z.string().min(1)).min(1).optional(),
  /**
   * Opt-in runtime credential projection. Values come from the encrypted
   * scoped Stripe connection and never enter the committed spec or plan.
   */
  credentials: z.object({
    secretKeyEnvVar: applicationEnvVarNameSchema.default('STRIPE_SECRET_KEY'),
    publishableKeyEnvVar: applicationEnvVarNameSchema.optional(),
  }).strict().optional(),
  /** Hypervibe-owned SaaS product and recurring-price catalog for this environment. */
  catalog: stripeCatalogSpecSchema.optional(),
  /**
   * Removed compatibility field. It remains in the parser only so old specs
   * receive an actionable migration error instead of an unknown-key message.
   */
  prices: z.record(applicationEnvVarNameSchema, stripePriceEnvBindingSpecSchema).optional(),
  /**
   * Named Stripe webhook endpoints. Hypervibe owns each endpoint lifecycle,
   * projects its creation-only signing value to one service, and records only
   * provider identity plus a value hash in bindings.
   */
  webhooks: z.record(z.string().min(1), stripeWebhookSpecSchema).default({}),
}).strict().superRefine((stripe, ctx) => {
  if (
    !stripe.credentials
    && !stripe.catalog
    && Object.keys(stripe.webhooks).length === 0
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Stripe environment sync requires credentials, a price binding, and/or a webhook',
    });
  }
  if (stripe.prices !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'payments.stripe.prices selectors have been removed. Declare owned recurring prices under payments.stripe.catalog.products and put envVar on each price.',
      path: ['prices'],
    });
  }
  if (
    stripe.credentials?.publishableKeyEnvVar
    && stripe.credentials.publishableKeyEnvVar === stripe.credentials.secretKeyEnvVar
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Stripe secret and publishable keys must use different runtime environment variable names',
      path: ['credentials'],
    });
  }
  if (stripe.credentials) {
    for (const key of [
      stripe.credentials.secretKeyEnvVar,
      ...(stripe.credentials.publishableKeyEnvVar ? [stripe.credentials.publishableKeyEnvVar] : []),
    ]) {
      const catalogEnvVars = new Set(
        Object.values(stripe.catalog?.products ?? {})
          .flatMap((product) => Object.values(product.prices).map((price) => price.envVar))
      );
      if (catalogEnvVars.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Stripe runtime credential variable "${key}" cannot also be a catalog price binding`,
          path: ['catalog'],
        });
      }
    }
  }

  const webhookUrls = new Map<string, string>();
  const webhookSlots = new Map<string, string>();
  for (const [name, webhook] of Object.entries(stripe.webhooks)) {
    const existingUrl = webhookUrls.get(webhook.url);
    if (existingUrl) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Stripe webhooks "${existingUrl}" and "${name}" use the same URL`,
        path: ['webhooks', name, 'url'],
      });
    } else {
      webhookUrls.set(webhook.url, name);
    }

    const slot = `${webhook.service}\0${webhook.envVar}`;
    const existingSlot = webhookSlots.get(slot);
    if (existingSlot) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Stripe webhooks "${existingSlot}" and "${name}" both manage ${webhook.envVar} on service "${webhook.service}"`,
        path: ['webhooks', name, 'envVar'],
      });
    } else {
      webhookSlots.set(slot, name);
    }
  }
});

export const paymentsSpecSchema = z.object({
  stripe: stripeEnvironmentSyncSpecSchema.optional(),
}).strict();

const emailAddressSchema = z.string().email('email addresses must be valid RFC-style addresses');

const emailHostnameSchema = z.string().regex(
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i,
  'email hostnames must be fully-qualified DNS names such as inbound.example.com'
);

const emailAliasSchema = z.string().regex(
  /^[a-z0-9](?:[a-z0-9.!#$%&'*+/=?^_`{|}~-]{0,62}[a-z0-9])?$/i,
  'email aliases must be local parts such as support or replies'
);

export const emailSenderSpecSchema = z.object({
  address: emailAddressSchema,
  name: z.string().trim().min(1).max(128).optional(),
  replyTo: emailAddressSchema.optional(),
}).strict();

export const emailInboundSpecSchema = z.object({
  /** Manage an already attached signing policy; unsupported creation/removal block. */
  signatureVerification: z.boolean().optional(),
  hostname: emailHostnameSchema,
  service: z.string().min(1),
  path: z.string()
    .regex(/^\/(?!\/)[^?#\s]*$/, 'inbound email paths must begin with one slash and cannot contain a query or fragment')
    .default('/webhooks/sendgrid/inbound'),
  aliases: z.array(emailAliasSchema).default([]),
  spamCheck: z.boolean().default(true),
  sendRaw: z.boolean().default(false),
}).strict();

export const SENDGRID_DELIVERY_EVENTS = [
  'bounce',
  'click',
  'deferred',
  'delivered',
  'dropped',
  'group_resubscribe',
  'group_unsubscribe',
  'open',
  'processed',
  'spam_report',
  'unsubscribe',
] as const;

export const SENDGRID_INBOUND_PUBLIC_KEY = 'SENDGRID_INBOUND_WEBHOOK_PUBLIC_KEY';

export const SENDGRID_EVENT_PUBLIC_KEY = 'SENDGRID_EVENT_WEBHOOK_PUBLIC_KEY';

export const emailDeliveryEventsSpecSchema = z.object({
  /** Omitted preserves unmanaged signing; false explicitly disables signing. */
  signatureVerification: z.boolean().optional(),
  service: z.string().min(1),
  path: z.string()
    .regex(/^\/(?!\/)[^?#\s]*$/, 'delivery-event paths must begin with one slash and cannot contain a query or fragment')
    .default('/webhooks/sendgrid/events'),
  events: z.array(z.enum(SENDGRID_DELIVERY_EVENTS)).min(1).default([...SENDGRID_DELIVERY_EVENTS]),
}).strict();

export const emailForwardingSpecSchema = z.object({
  /** Local-part to destination mailbox, for example { support: "owner@example.net" }. */
  aliases: z.record(emailAliasSchema, emailAddressSchema).default({}),
  catchAll: z.discriminatedUnion('action', [
    z.object({ action: z.literal('forward'), destination: emailAddressSchema }).strict(),
    z.object({ action: z.literal('drop') }).strict(),
  ]).default({ action: 'drop' }),
}).strict();

export const emailSpecSchema = z.object({
  enabled: z.boolean(),
  sender: emailSenderSpecSchema.optional(),
  inbound: emailInboundSpecSchema.optional(),
  deliveryEvents: emailDeliveryEventsSpecSchema.optional(),
  forwarding: emailForwardingSpecSchema.optional(),
}).strict().superRefine((email, ctx) => {
  if (!email.enabled && (email.sender || email.inbound || email.deliveryEvents || email.forwarding)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'email sender, inbound, delivery-event, and forwarding settings require email.enabled=true',
      path: ['enabled'],
    });
  }
  const seenAliases = new Set<string>();
  for (const [index, alias] of (email.inbound?.aliases ?? []).entries()) {
    const normalized = alias.toLowerCase();
    if (seenAliases.has(normalized)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `inbound email alias "${alias}" is declared more than once`,
        path: ['inbound', 'aliases', index],
      });
    }
    seenAliases.add(normalized);
  }
  const seenForwardingAliases = new Set<string>();
  for (const alias of Object.keys(email.forwarding?.aliases ?? {})) {
    const normalized = alias.toLowerCase();
    if (seenForwardingAliases.has(normalized)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `forwarding email alias "${alias}" is declared more than once`,
        path: ['forwarding', 'aliases', alias],
      });
    }
    seenForwardingAliases.add(normalized);
  }
});

export const EMAIL_MANAGED_ENV_KEYS = [
  SENDGRID_INBOUND_PUBLIC_KEY,
  SENDGRID_EVENT_PUBLIC_KEY,
  'SENDGRID_FROM_EMAIL',
  'SENDGRID_FROM_NAME',
  'SENDGRID_REPLY_TO',
  'SENDGRID_INBOUND_HOSTNAME',
  'SENDGRID_INBOUND_ALIASES',
] as const;

/**
 * A webhook another service sends to one of this app's public web services.
 * Hypervibe never calls the sending service; it reports the exact callback URL
 * to register in that service's dashboard and whether the signing secret is
 * wired to the receiving service. Declare API keys and signing secrets under
 * project `secrets`.
 */
export const environmentWebhookSchema = z.object({
  /** Service that sends the webhook, for display only (for example "twilio" or "slack"). */
  vendor: z.string().trim().min(1).max(64),
  /** Public web service that receives the webhook. */
  service: z.string().min(1),
  path: z.string()
    .regex(/^\/(?!\/)[^?#\s]*$/, 'webhook paths must begin with one slash and cannot contain a query or fragment'),
  /** Environment variable on the receiving service that holds the signing secret or token. */
  signingSecretEnvVar: environmentVariableNameSchema.optional(),
}).strict();

const incidentRecipient = z.email().max(254).refine(value => !/[{}]/.test(value));

export const environmentSpecSchema = z.preprocess((environment) => withDefaultDatabaseProvider(withoutEngineFlag(environment)), z.object({
  /** This environment serves the real app. Hypervibe sets the role during setup. */
  production: z.boolean().optional(),
  recaptcha: recaptchaSpecSchema.optional(),
  turnstile: turnstileSpecSchema.optional(),
  hosting: z.object({
    /** Hosting provider name; validated against the adapter registry at spec_set time. */
    provider: z.string().min(1),
    /** Optional desired placement. Omit to use the provider's sensible default. */
    region: z.string().trim().min(1).optional(),
    /** Optional data residency allowlist of permitted cloud regions for this environment's compute, storage, and replicas. */
    allowedRegions: z.array(z.string().trim().min(1)).min(1).max(20).refine(
      (regions) => new Set(regions).size === regions.length,
      'allowedRegions entries must be unique',
    ).optional(),
    /** Keep reviewed infrastructure state in the project's cloud so authorized teammates can operate from a clone. */
    managementState: z.enum(['project', 'local']).optional(),
    /** A dedicated Google Cloud project for this environment. Omit to use the repository connection. */
    gcpProjectId: z.string().regex(GCP_PROJECT_ID_PATTERN, 'Invalid Google Cloud project ID').optional(),
    /** Prepare explicit access on each secret the app consumes before project IAM is narrowed separately. */
    gcpRuntimeSecretGrants: z.literal('per-secret').optional(),
  }).strict().refine(hosting => !hosting.managementState || ['cloudrun', 'aws', 'azure'].includes(hosting.provider), {
    path: ['managementState'], message: 'Project state requires GCP, AWS or Azure hosting',
  }).refine(hosting => !hosting.gcpProjectId || hosting.provider === 'cloudrun', {
    path: ['gcpProjectId'], message: 'gcpProjectId requires Cloud Run hosting',
  }).refine(hosting => !hosting.gcpRuntimeSecretGrants || hosting.provider === 'cloudrun', {
    path: ['gcpRuntimeSecretGrants'], message: 'gcpRuntimeSecretGrants requires Cloud Run hosting',
  }),
  services: z.record(z.string().min(1), serviceSpecSchema).default({}),
  database: databaseSpecSchema.optional(),
  /** Existing native BigQuery billing export for separately approved, bounded spend reads. */
  billingExport: billingExportSchema.optional(),
  /** Email a monthly warning for costs the provider attributes to this environment. */
  spendWarning: z.object({
    monthlyAmount: z.number().int().positive().max(1_000_000_000),
    ownerEmail: z.email().max(254).refine(value => !/[{}]/.test(value)),
  }).strict().optional(),
  /** Removed: scheduled GitHub Actions runtime observation. Use `alarms: true` for native cloud alarms. */
  runtimeObservation: z.unknown().optional(),
  /** Native alarms and dashboard, read on demand by hv_status. */
  alarms: z.boolean().optional(),
  /** Google Cloud permits at most 16 notification channels per policy. */
  alarmEmail: z.union([z.literal(false), incidentRecipient, z.array(incidentRecipient).min(2).max(16)
    .refine(list => new Set(list.map(email => email.toLowerCase())).size === list.length, 'Choose distinct incident recipients.')]).optional(),
  /** Optional backup intent. Ordinary deployments never require this policy or recovery evidence. */
  backups: z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('daily'),
      destination: z.unknown().optional(),
      runnerImage: z.unknown().optional(),
      fileReferenceQueries: z.unknown().optional(),
    }).strict(),
    z.object({
      mode: z.literal('disabled'), reason: z.string().trim().min(1).max(500),
      retireArchive: z.object({
        name: z.string().regex(/^[a-z][a-z0-9-]{0,60}$/), provider: z.literal('railway'),
        externalId: z.string().trim().min(1), projectId: z.string().trim().min(1), environmentId: z.string().trim().min(1),
      }).strict().optional(),
    }).strict(),
  ]).optional(),
  cache: cacheSpecSchema.optional(),
  domain: z.string().min(1).optional(),
  /** Public service for the primary hostname and the default for aliases. Inferred for a single public web service. */
  domainService: z.string().trim().min(1).optional(),
  /** Optional dedicated Google HTTPS frontend. Creating it needs a separate reviewed engine apply. */
  googleHttpsLoadBalancer: z.object({
    hostname: dnsHostnameSchema, service: z.string().min(1), dns: dnsSpecSchema, redirectHttp: z.boolean().optional(),
    loadBalancerOnly: z.literal(true).optional(),
    cloudArmorPreview: z.literal(true).optional(),
    externalHostnames: z.array(dnsHostnameSchema).min(1).max(4).transform(names => names.sort()).optional(),
  }).strict().optional(),
  domains: z.array(z.object({ domain: dnsHostnameSchema, service: z.string().trim().min(1).optional(), dns: dnsSpecSchema.optional() }).strict()).optional(),
  /** An explicit list replaces the default Cloudflare www redirect. An empty list opts out. */
  domainRedirects: z.array(domainRedirectSpecSchema).max(20).optional(),
  /** DNS authority is independent of hosting; an exact existing zone is required. */
  dns: dnsSpecSchema.optional(),
  /** Retained project resource. Only a separate dns-zone plan can create it. */
  googleDnsZone: dnsHostnameSchema.refine(value => {
    const parsed = parseDomain(value, { allowPrivateDomains: true });
    return parsed.isIcann === true && parsed.domain === value;
  }, 'Choose the registered domain for this public DNS zone.').optional(),
  /** Whether Cloudflare proxies the custom-domain traffic record. Disable temporarily when origin certificate validation is stuck. */
  domainProxy: z.boolean().optional(),
  /** Route this hostname through its owned Cloudflare Worker to a verified service in a separate environment. */
  domainTarget: z.object({ environment: z.string().min(1), service: z.string().min(1) }).strict().optional(),
  /** Continue serving a previously forwarded hostname on its existing Cloudflare Worker. */
  /** Removed disposable staging test-inbox desired state; kept only to explain removal. */
  inboundTestEmail: z.unknown().optional(),
  edgeDomain: z.object({ hostname: dnsHostnameSchema, service: z.string().min(1), fromEnvironment: z.string().min(1) }).strict().optional(),
  /** One-time custom-domain replacement revision. A new value plans a confirmation-gated provider delete/recreate. */
  domainRecreateRevision: z.string().min(1).max(100).optional(),
  domainRegistration: domainRegistrationSpecSchema.optional(),
  email: emailSpecSchema.default({ enabled: false }),
  /** Removed Twilio messaging desired state; kept only to explain the replacement. */
  messaging: z.unknown().optional(),
  webhooks: z.record(
    z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'webhook names must be lowercase letters, digits and hyphens'),
    environmentWebhookSchema
  ).optional(),
  envVars: z.record(applicationEnvVarNameSchema, z.string()).default({}),
  /** Explicitly documents that a shared runtime key does not apply here. */
  envVarExceptions: z.array(
    z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'exception keys must be valid environment variable names')
  ).optional(),
  /**
   * Durable, explicit tombstones for provider variables that Hypervibe should
   * delete. Variables merely omitted from envVars remain untouched.
   */
  removeEnvVars: z.array(
    z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'retired keys must be valid environment variable names')
  ).optional(),
  // Omission remains absent; v4 otherwise applies defaults through optional().
  envFile: envFileSpecSchema.unwrap().optional(),
  deploy: deploySpecSchema.optional(),
  migrations: migrationsSpecSchema.optional(),
  ios: iosSpecSchema.optional(),
  api: apiReleaseSpecSchema.optional(),
  queues: z.record(
    z.string().regex(/^[a-z][a-z0-9-]{0,60}$/, 'queue names: lowercase alphanumeric and dashes, starting with a letter'),
    queueSpecSchema
  ).optional(),
  storage: z.record(
    z.string().regex(/^[a-z][a-z0-9-]{0,60}$/, 'storage names: lowercase alphanumeric and dashes, starting with a letter'),
    storageSpecSchema
  ).optional(),
  dataMigration: dataMigrationSpecSchema.optional(),
  maintenance: maintenanceSpecSchema.optional(),
  payments: paymentsSpecSchema.optional(),
  /** Kept only to produce an actionable migration error for old specs. */
  autofix: z.unknown().optional(),
}).strict().superRefine((environment, ctx) => {
  if (environment.billingExport && environment.hosting.provider !== 'cloudrun') {
    ctx.addIssue({ code: 'custom', path: ['billingExport'], message: 'BigQuery billing exports require Google Cloud hosting.' });
  }
  if (environment.alarmEmail !== undefined && environment.hosting.provider !== 'cloudrun') {
    ctx.addIssue({ code: 'custom', path: ['alarmEmail'], message: 'Incident email is available on Google Cloud only.' });
  } else if (environment.alarmEmail && !environment.alarms) {
    ctx.addIssue({ code: 'custom', path: ['alarmEmail'], message: 'Enable alarms for incident email or set alarmEmail to false to stop emails.' });
  }
  if (environment.spendWarning && !['cloudrun', 'aws', 'azure'].includes(environment.hosting.provider)) {
    ctx.addIssue({ code: 'custom', path: ['spendWarning'], message: 'Monthly spend warnings require Google Cloud, AWS or Azure hosting.' });
  }
  for (const issue of allowedRegionIssues(environment)) ctx.addIssue({ code: 'custom', ...issue });
  const restore = environment.database?.restoreCopy;
  if (environment.database?.appAccess && (environment.hosting.provider !== 'cloudrun'
    || environment.database.provider !== 'cloudsql' || environment.database.placement === 'app')) {
    ctx.addIssue({ code: 'custom', path: ['database', 'appAccess'],
      message: 'database.appAccess applies only to a dedicated Cloud SQL database. Remove this field when using a shared server or another provider.' });
  }
  if (environment.database?.connections !== undefined && (environment.hosting.provider !== 'cloudrun' || environment.database.provider !== 'cloudsql'
    || environment.database.placement !== 'app' || environment.database.hostEnvironment)) {
    ctx.addIssue({ code: 'custom', path: ['database', 'connections'],
      message: 'database.connections applies only to a database on the app\'s shared Cloud SQL server (placement "app"). A dedicated server, a database hosted on another environment\'s server, AWS and Azure do not take this setting.' });
  }
  if (restore && (environment.hosting.provider === 'railway' ||
    environment.database?.provider !== nativeDatabaseProvider(environment.hosting.provider) ||
    ('backupRunId' in restore && environment.hosting.provider !== 'cloudrun'))) {
    ctx.addIssue({ code: 'custom', path: ['database', 'restoreCopy'],
      message: 'A recovery copy requires the hosting cloud’s PostgreSQL database. Only Cloud SQL accepts a backup run ID.' });
  }
  if (environment.database?.automatedBackups && (environment.hosting.provider === 'railway'
    || environment.database.provider !== nativeDatabaseProvider(environment.hosting.provider))) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['database', 'automatedBackups'],
      message: 'Automated database backups require the native PostgreSQL database on Google Cloud, AWS or Azure.' });
  }
  if (environment.googleDnsZone && (environment.hosting.provider !== 'cloudrun' || !environment.hosting.gcpProjectId)) {
    ctx.addIssue({ code: 'custom', path: ['googleDnsZone'], message: 'Select the Google project for this DNS zone.' });
  }
  const validateRouteService = (service: string | undefined, path: (number | string)[]) => {
    if (!service) return;
    const target = Object.hasOwn(environment.services, service) && environment.services[service];
    if (!target || target.workloadKind !== 'web' || target.public === false) ctx.addIssue({ code: 'custom', path,
      message: 'Select a declared public web service for this hostname.' });
  };
  if (environment.domainService) {
    if (!['cloudrun', 'aws', 'azure'].includes(environment.hosting.provider) || !environment.domain) ctx.addIssue({ code: 'custom', path: ['domainService'],
      message: 'A primary hostname service requires a domain on Google Cloud, AWS or Azure.' });
    validateRouteService(environment.domainService, ['domainService']);
  }
  if (environment.domains?.length) {
    if (!['cloudrun', 'aws', 'azure'].includes(environment.hosting.provider)) ctx.addIssue({ code: 'custom', path: ['domains'],
      message: 'Multiple custom hostnames require Google Cloud, AWS or Azure hosting.' });
    const seen = new Set([environment.domain?.trim().toLowerCase().replace(/\.$/, '')]);
    for (const [index, item] of environment.domains.entries()) {
      validateRouteService(item.service, ['domains', index, 'service']);
      if (seen.has(item.domain) || (item.dns && !dnsHostnameBelongsToZone(item.domain, item.dns.zone.name)) || item.dns?.policy?.proxy === 'on') {
        ctx.addIssue({ code: 'custom', path: ['domains', index], message: 'Each extra hostname must be unique and use a DNS-only zone that contains it.' });
      }
      seen.add(item.domain);
    }
  }
  if (environment.dns) {
    const dns = environment.dns;
    const hostname = environment.domain?.toLowerCase().replace(/\.$/, '');
    const wildcard = hostname?.startsWith('*.') === true;
    if (hostname && !dnsHostnameSchema.safeParse(wildcard ? hostname.slice(2) : hostname).success) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['domain'],
        message: 'DNS management requires a complete custom-domain hostname.' });
    } else if (hostname && !dnsHostnameBelongsToZone(hostname, dns.zone.name)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['dns', 'zone', 'name'],
        message: 'The custom domain must belong to the selected DNS zone.' });
    }
    if (wildcard && dns.policy?.wildcard !== 'allow') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['dns', 'policy', 'wildcard'],
        message: 'A wildcard custom domain requires an explicit wildcard policy.' });
    }
    if (environment.domainProxy !== undefined && dns.policy?.proxy !== undefined
      && environment.domainProxy !== (dns.policy.proxy === 'on')) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['dns', 'policy', 'proxy'],
        message: 'domainProxy and dns.policy.proxy must describe the same intent.' });
    }
  }
  if (environment.domainTarget || environment.maintenance?.page === 'off') {
    const unsupportedDnsRouting = environment.dns && (environment.dns.provider !== 'cloudflare'
      || (environment.dns.policy?.proxy ?? (environment.domainProxy === true ? 'on' : 'off')) !== 'on');
    if (!environment.domainTarget || !environment.domain || environment.domainProxy === false
      || unsupportedDnsRouting || environment.maintenance?.mode !== 'application' || environment.maintenance.enabled !== true) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['domainTarget'],
        message: 'Traffic switching requires a domainTarget, a Cloudflare-proxied domain, and enabled application maintenance. Explicit DNS intent must enable its Cloudflare proxy. Keep the original app paused while routing to its replacement.' });
    }
  }
  if (environment.database?.freshInitialization !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['database', 'freshInitialization'],
      message: 'database.freshInitialization has been removed. To initialize or replace a database, provision a fresh database or use database.releaseCommand / hv_migrate.' });
  }
  if (environment.database?.credentialAliases !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['database', 'credentialAliases'],
      message: 'database.credentialAliases has been removed. Remove it from the database declaration.' });
  }
  if (environment.backups?.mode === 'disabled' && environment.backups.retireArchive && environment.storage?.[environment.backups.retireArchive.name]) {
    ctx.addIssue({ code: 'custom', path: ['backups', 'retireArchive'], message: 'Remove the retiring archive from desired storage before requesting deletion.' });
  }
  if (environment.backups?.mode === 'daily') {
    for (const field of ['destination', 'runnerImage', 'fileReferenceQueries'] as const) {
      if (environment.backups[field] !== undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['backups', field],
          message: `The legacy GitHub Actions backup runner (backups.${field}) was removed. Use native database.automatedBackups: true and storage.<name>.automatedBackups: true, and delete any .github/workflows/hypervibe-backup-*.yml and .hypervibe/backups-*.json files.` });
      }
    }
  }
  if (environment.autofix !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'environments.*.autofix has been removed. Use hv_logs source="service" errorsOnly=true for live runtime errors; use github.actions.<id> kind="autofix" to repair failed GitHub workflow checks.',
      path: ['autofix'],
    });
  }
  if (environment.domainRegistration && !environment.domain) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'domainRegistration requires domain',
      path: ['domainRegistration'],
    });
  }
  if (environment.email.inbound) {
    const inbound = environment.email.inbound;
    const service = environment.services[inbound.service];
    if (!service) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `inbound email targets unknown service "${inbound.service}"`,
        path: ['email', 'inbound', 'service'],
      });
    } else if (service.workloadKind !== 'web' || service.public === false) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `inbound email service "${inbound.service}" must be a public web service`,
        path: ['email', 'inbound', 'service'],
      });
    }
    if (!environment.domain) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'inbound email requires environment.domain so Hypervibe can manage its MX record',
        path: ['email', 'inbound', 'hostname'],
      });
    } else {
      const hostname = inbound.hostname.toLowerCase().replace(/\.$/, '');
      const domain = environment.domain.toLowerCase().replace(/\.$/, '');
      if (!hostname.endsWith(`.${domain}`)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `inbound email hostname must be a subdomain of ${environment.domain}`,
          path: ['email', 'inbound', 'hostname'],
        });
      }
    }
  }
  if (environment.email.deliveryEvents) {
    const deliveryEvents = environment.email.deliveryEvents;
    const service = environment.services[deliveryEvents.service];
    if (!service) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `delivery events target unknown service "${deliveryEvents.service}"`,
        path: ['email', 'deliveryEvents', 'service'],
      });
    } else if (service.workloadKind !== 'web' || service.public === false) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `delivery-event service "${deliveryEvents.service}" must be a public web service`,
        path: ['email', 'deliveryEvents', 'service'],
      });
    }
    const uniqueEvents = new Set(deliveryEvents.events);
    if (uniqueEvents.size !== deliveryEvents.events.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'delivery events cannot contain duplicates',
        path: ['email', 'deliveryEvents', 'events'],
      });
    }
  }
  if (environment.email.forwarding) {
    if (!environment.domain) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'email forwarding requires environment.domain',
        path: ['email', 'forwarding'],
      });
    } else {
      const domain = environment.domain.toLowerCase().replace(/\.$/, '');
      for (const [alias, destination] of Object.entries(environment.email.forwarding.aliases)) {
        if (destination.toLowerCase() === `${alias.toLowerCase()}@${domain}`) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `forwarding alias "${alias}" cannot forward to itself`,
            path: ['email', 'forwarding', 'aliases', alias],
          });
        }
      }
    }
  }
  if (environment.email.sender && environment.domain) {
    const senderDomain = environment.email.sender.address.split('@').at(-1)?.toLowerCase();
    const domain = environment.domain.toLowerCase().replace(/\.$/, '');
    if (senderDomain !== domain && !senderDomain?.endsWith(`.${domain}`)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `email sender must use ${environment.domain} or one of its subdomains`,
        path: ['email', 'sender', 'address'],
      });
    }
  }
  if (environment.email.enabled) {
    for (const key of EMAIL_MANAGED_ENV_KEYS) {
      if (key in environment.envVars) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `email-managed environment variable "${key}" cannot also be declared in envVars`,
          path: ['envVars', key],
        });
      }
      if (environment.envVarExceptions?.includes(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `email-managed environment variable "${key}" cannot also be an environment variable exception`,
          path: ['envVarExceptions'],
        });
      }
      if (environment.envFile?.include.includes(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `email-managed environment variable "${key}" cannot also be selected through envFile.include`,
          path: ['envFile', 'include'],
        });
      }
      if (keyRetiredAnywhere(environment, key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `email-managed environment variable "${key}" cannot also be retired`,
          path: ['removeEnvVars'],
        });
      }
    }
  }
  if (environment.messaging !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'messaging (Twilio desired state) is no longer managed by Hypervibe. Declare the Twilio keys under project secrets and the callback URLs under webhooks, for example webhooks.twilio-inbound = { vendor: "twilio", service: "web", path: "/webhooks/twilio/messages", signingSecretEnvVar: "TWILIO_AUTH_TOKEN" }.',
      path: ['messaging'],
    });
  }
  for (const [name, webhook] of Object.entries(environment.webhooks ?? {})) {
    const target = environment.services[webhook.service];
    if (!target) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `webhook "${name}" targets unknown service "${webhook.service}"`,
        path: ['webhooks', name, 'service'],
      });
    } else if ((target.workloadKind && target.workloadKind !== 'web') || target.public === false) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `webhook "${name}" service "${webhook.service}" must be a public web service`,
        path: ['webhooks', name, 'service'],
      });
    }
  }
  if (environment.api) {
    if (environment.services[environment.api.service]?.workloadKind !== 'web') ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'api.service must name a declared web service', path: ['api', 'service'] });
    if (environment.deploy?.strategy !== 'branch' || environment.deploy.trigger === 'native') ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'API release protection requires managed branch CI', path: ['api'] });
    const apiVersion = environment.ios?.release?.apiVersion;
    if (environment.ios?.release && (!apiVersion || !environment.api.versions[apiVersion] || environment.api.versions[apiVersion].status === 'retired')) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'iOS releases must declare a supported apiVersion when API protection is enabled', path: ['ios', 'release', 'apiVersion'] });
  } else if (environment.ios?.release?.apiVersion) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'ios.release.apiVersion requires an API policy', path: ['ios', 'release', 'apiVersion'] });
  }
  if (environment.ios?.release) {
    for (const [index, serviceName] of environment.ios.release.services.entries()) {
      if (!environment.ios.release.serverEnvironment && !environment.services[serviceName]) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `iOS release gate targets unknown service "${serviceName}"`,
          path: ['ios', 'release', 'services', index],
        });
      }
    }
    if (
      environment.deploy?.strategy !== 'branch'
      || (environment.deploy.trigger ?? 'ci') !== 'ci'
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'ios.release requires deploy.strategy="branch" and deploy.trigger="ci" so mobile releases can consume server deploy evidence',
        path: ['ios', 'release'],
      });
    }
  }
  const databaseAliasKeys = new Set<string>();
  const replicaNames = Object.keys(environment.database?.resilience?.replicas ?? {});
  const replicaRuntimeKeys = new Set(replicaNames.length > 0
    ? [
      'DATABASE_READ_URL',
      ...replicaNames.map((name) =>
        `DATABASE_READ_URL_${name.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`
      ),
    ]
    : []);
  for (const key of replicaRuntimeKeys) {
    if (key in environment.envVars) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `environment variable "${key}" is managed by database read-replica wiring`,
        path: ['envVars', key],
      });
    }
    if (environment.envFile?.include.includes(key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `environment variable "${key}" is managed by database read-replica wiring`,
        path: ['envFile', 'include'],
      });
    }
    if (keyRetiredAnywhere(environment, key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `environment variable "${key}" must be removed by changing database.resilience.replicas`,
        path: ['removeEnvVars'],
      });
    }
  }
  if (environment.cache?.version !== undefined && environment.cache.provider !== 'memorystore') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['cache', 'version'], message: 'cache.version is used only by Google Memorystore caches. Remove it for this provider.' });
  }
  for (const problem of gcpDedicatedIdentitySchemaProblems(environment)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...(problem.path ?? [])], message: problem.message });
  }
  for (const [serviceName, service] of Object.entries(environment.services)) {
    if (service.gcpIapClients) {
      const worker = service.gcpIapClients.worker;
      const pool = Object.hasOwn(environment.services, worker) && environment.services[worker];
      if (!service.gcpIap || !service.healthCheckPath || !/^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(service.healthCheckPath)
          || !pool || pool.workloadKind !== 'worker' || pool.onDemand || pool.gcpRuntimeIdentity) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['services', serviceName, 'gcpIapClients'],
          message: 'Select a private Google sign-in service with a simple health path and a worker pool using this project’s runtime account.' });
      }
    }
    if (service.gcpIap && (environment.hosting.provider !== 'cloudrun' || !environment.hosting.gcpProjectId
        || service.workloadKind !== 'web' || service.public !== false || service.onDemand || environment.googleHttpsLoadBalancer)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['services', serviceName, 'gcpIap'],
        message: 'Google browser access needs a private Cloud Run web service (public: false) with a named Google project and no load balancer.' });
    }
    if (!['cloudrun', 'aws', 'azure'].includes(environment.hosting.provider)
      && (service.minInstances !== undefined || service.maxInstances !== undefined || service.concurrency !== undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['services', serviceName, service.minInstances !== undefined ? 'minInstances' : service.maxInstances !== undefined ? 'maxInstances' : 'concurrency'],
        message: 'minInstances, maxInstances and concurrency are supported only on Google Cloud, AWS and Azure.',
      });
    }
    if (service.mode !== undefined && !['cloudrun', 'aws', 'azure'].includes(environment.hosting.provider)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['services', serviceName, 'mode'],
        message: 'worker mode is supported only on Google Cloud, AWS and Azure.' });
    }
    if (service.workerPaused !== undefined && (!['cloudrun', 'aws'].includes(environment.hosting.provider) || service.workloadKind !== 'worker' || service.onDemand || service.mode === 'on-demand')) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['services', serviceName, 'workerPaused'],
        message: 'workerPaused requires a fixed-size Google Cloud or AWS worker. On-demand workers have a separate wake-up mechanism.' });
    }
    if (service.cronPaused !== undefined && (!['cloudrun', 'aws'].includes(environment.hosting.provider) || service.workloadKind !== 'cron')) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['services', serviceName, 'cronPaused'],
        message: 'cronPaused requires a Google Cloud or AWS scheduled job (workloadKind "cron").' });
    }
    for (const alias of Object.keys(service.databaseEnvAliases ?? {})) {
      databaseAliasKeys.add(alias);
      if (!environment.database) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `service "${serviceName}" declares databaseEnvAliases but this environment has no database`,
          path: ['services', serviceName, 'databaseEnvAliases'],
        });
      }
      if ((DATABASE_ENV_ALIAS_SOURCES as readonly string[]).includes(alias) || replicaRuntimeKeys.has(alias)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `database alias "${alias}" cannot replace a canonical managed database variable`,
          path: ['services', serviceName, 'databaseEnvAliases', alias],
        });
      }
      if (alias in environment.envVars) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `database alias "${alias}" cannot also be declared in envVars`,
          path: ['services', serviceName, 'databaseEnvAliases', alias],
        });
      }
      if (environment.envFile?.include.includes(alias)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `database alias "${alias}" cannot also be selected through envFile.include`,
          path: ['services', serviceName, 'databaseEnvAliases', alias],
        });
      }
      if (environment.removeEnvVars?.includes(alias) || service.removeEnvVars?.includes(alias)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `database alias "${alias}" cannot also be retired`,
          path: ['services', serviceName, 'databaseEnvAliases', alias],
        });
      }
    }
  }
  const retiredKeys = new Set<string>();
  for (const key of environment.removeEnvVars ?? []) {
    if (retiredKeys.has(key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `retired environment variable "${key}" is listed more than once`,
        path: ['removeEnvVars'],
      });
    }
    retiredKeys.add(key);
    if (key in environment.envVars) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `retired environment variable "${key}" cannot also be declared in envVars`,
        path: ['removeEnvVars'],
      });
    }
    if (environment.envFile?.include.includes(key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `retired environment variable "${key}" cannot also be selected through envFile.include`,
        path: ['removeEnvVars'],
      });
    }
  }
  const exceptionKeys = new Set<string>();
  for (const key of environment.envVarExceptions ?? []) {
    if (exceptionKeys.has(key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `environment variable exception "${key}" is listed more than once`,
        path: ['envVarExceptions'],
      });
    }
    exceptionKeys.add(key);
    if (key in environment.envVars) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `environment variable exception "${key}" cannot also be declared in envVars`,
        path: ['envVarExceptions'],
      });
    }
    if (environment.envFile?.include.includes(key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `environment variable exception "${key}" cannot also be selected through envFile.include`,
        path: ['envVarExceptions'],
      });
    }
    if (keyRetiredAnywhere(environment, key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `environment variable exception "${key}" cannot also be retired`,
        path: ['envVarExceptions'],
      });
    }
  }
  const storageByService = new Map<string, string>();
  for (const [storageName, storage] of Object.entries(environment.storage ?? {})) {
    if (storage.automatedBackups) {
      const nativeStorage: Record<string, string> = { cloudrun: 'gcs', aws: 's3', azure: 'azureblob' };
      if (storage.purpose === 'backup' || nativeStorage[environment.hosting.provider] !== storage.provider) {
        ctx.addIssue({ code: 'custom', path: ['storage', storageName, 'automatedBackups'],
          message: 'Daily bucket backups require an application bucket on the environment’s hosting cloud.' });
      }
    }
    const tieringProblem = storage.autoTiering ? autoTieringProblem(storage.provider, environment.hosting.provider) : undefined;
    if (tieringProblem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Storage ${storageName}: ${tieringProblem}`, path: ['storage', storageName, 'autoTiering'] });
    for (const serviceName of storage.injectInto) {
      if (!environment.services[serviceName]) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `storage target service "${serviceName}" is not declared in this environment`,
          path: ['storage', storageName, 'injectInto'],
        });
      }
      const existing = storageByService.get(serviceName);
      if (existing) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `service "${serviceName}" cannot receive both "${existing}" and "${storageName}" because bucket wiring uses the standard AWS_* variable names`,
          path: ['storage', storageName, 'injectInto'],
        });
      } else {
        storageByService.set(serviceName, storageName);
      }
    }
  }
  const stripe = environment.payments?.stripe;
  if (stripe) {
    const catalogEnvVars = Object.values(stripe.catalog?.products ?? {})
      .flatMap((product) => Object.values(product.prices).map((price) => price.envVar));
    const hasRuntimeProjection = Boolean(stripe.credentials) || catalogEnvVars.length > 0;
    const targetServices = stripe.services
      ?? (hasRuntimeProjection ? Object.keys(environment.services) : []);
    if (hasRuntimeProjection && targetServices.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Stripe runtime environment sync requires at least one target service',
        path: ['payments', 'stripe', 'services'],
      });
    }
    const seenServices = new Set<string>();
    for (const serviceName of targetServices) {
      if (seenServices.has(serviceName)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Stripe environment sync service "${serviceName}" is listed more than once`,
          path: ['payments', 'stripe', 'services'],
        });
      }
      seenServices.add(serviceName);
      if (!environment.services[serviceName]) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Stripe environment sync targets unknown service "${serviceName}"`,
          path: ['payments', 'stripe', 'services'],
        });
      }
    }

    for (const [webhookName, webhook] of Object.entries(stripe.webhooks)) {
      if (!environment.services[webhook.service]) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Stripe webhook "${webhookName}" targets unknown service "${webhook.service}"`,
          path: ['payments', 'stripe', 'webhooks', webhookName, 'service'],
        });
      }
      if (
        targetServices.includes(webhook.service)
        && (
          catalogEnvVars.includes(webhook.envVar)
          || stripe.credentials?.secretKeyEnvVar === webhook.envVar
          || stripe.credentials?.publishableKeyEnvVar === webhook.envVar
        )
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Stripe webhook "${webhookName}" cannot manage ${webhook.envVar} on service "${webhook.service}" because Stripe runtime sync also manages that variable`,
          path: ['payments', 'stripe', 'webhooks', webhookName, 'envVar'],
        });
      }
    }

    const managedKeys = new Set([
      ...catalogEnvVars,
      ...(stripe.credentials
        ? [
          stripe.credentials.secretKeyEnvVar,
          ...(stripe.credentials.publishableKeyEnvVar ? [stripe.credentials.publishableKeyEnvVar] : []),
        ]
        : []),
      ...Object.values(stripe.webhooks).map((webhook) => webhook.envVar),
    ]);
    for (const key of managedKeys) {
      if (databaseAliasKeys.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Stripe-managed environment variable "${key}" cannot also be a managed database alias`,
          path: ['payments', 'stripe'],
        });
      }
      if (key in environment.envVars) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Stripe-managed environment variable "${key}" cannot also be declared in envVars`,
          path: ['envVars', key],
        });
      }
      if (environment.envVarExceptions?.includes(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Stripe-managed environment variable "${key}" cannot also be an environment variable exception`,
          path: ['envVarExceptions'],
        });
      }
      if (environment.envFile?.include.includes(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Stripe-managed environment variable "${key}" cannot also be selected through envFile.include`,
          path: ['envFile', 'include'],
        });
      }
      if (keyRetiredAnywhere(environment, key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Stripe-managed environment variable "${key}" cannot also be retired`,
          path: ['removeEnvVars'],
        });
      }
    }
  }
}));

export const projectSpecFieldsSchema = z.object({
  version: z.literal(1),
  project: z.string().min(1),
  gitRemoteUrl: z.string().min(1).optional(),
  primaryEnvironment: z.string().min(1).optional(),
  environmentNames: z.record(z.string().min(1), z.string().regex(/^[a-z][a-z0-9-]{0,62}$/)).optional(),
  /** USD per modeled month for optional Google frontends across this app. */
  googleRoutingBudgetUsd: z.number().nonnegative().finite().optional(),
  databaseServers: z.object({ aws: awsDatabaseServerSchema.optional(), azure: azureDatabaseServerSchema.optional() }).strict().optional(),
  projectCare: z.object({
    alarms: z.boolean().optional(),
    /** @deprecated Accepted for compatibility with older specs; no scheduled GitHub observer is created. */
    runtimeObservation: z.boolean().optional(),
    backups: z.boolean(),
    /** @deprecated Ignored; cleared on spec write. */
    pendingRuntimeObservation: z.array(z.string().min(1)).optional(),
  }).strict().optional(),
  /** Project-wide build and automation runtime desired state. */
  runtime: projectRuntimeSpecSchema.optional(),
  /** Canonical provider-neutral code-host and primary application-CI selection. */
  devops: devopsSpecSchema.optional(),
  github: githubSpecSchema.optional(),
  /** @deprecated Use github.collaboration. Accepted for one compatibility period. */
  collaboration: collaborationSpecSchema.unwrap().optional(),
  secrets: z.record(
    z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'secret names must be valid environment variable names'),
    projectSecretSpecSchema
  ).default({}),
  environments: z.record(z.string().min(1), environmentSpecSchema),
}).strict();

// A spec edit fills defaults before validating relationships between environments.
export const currentProjectSpecSchema = projectSpecFieldsSchema.superRefine((spec, ctx) => {
  const usedNames = new Set<string>();
  for (const [key, name] of Object.entries(spec.environmentNames ?? {})) {
    if (!Object.hasOwn(spec.environments, key) || Object.hasOwn(spec.environments, name)
      || name === 'repository' || Object.hasOwn(Object.prototype, name) || usedNames.has(name)) {
      ctx.addIssue({ code: 'custom', path: ['environmentNames', key], message: 'Each public name must identify one declared environment and leave all existing keys unambiguous.' });
    }
    usedNames.add(name);
  }
  const routingProblem = googleRoutingBudgetProblem(spec);
  if (routingProblem) ctx.addIssue({ code: 'custom', path: ['googleRoutingBudgetUsd'], message: routingProblem });
  if (spec.primaryEnvironment && !Object.hasOwn(spec.environments, spec.primaryEnvironment)) {
    ctx.addIssue({ code: 'custom', path: ['primaryEnvironment'], message: 'The primary environment must exist in the project.' });
  }
  for (const [environmentName, env] of Object.entries(spec.environments)) {
    if (env.recaptcha) {
      for (const role of ['siteKeySlot', 'legacySecretSlot'] as const) {
        const name = env.recaptcha[role];
        if (name === undefined) continue;
        const slot = spec.secrets[name];
        const otherNames = [...recaptchaReservedNames(env),
          ...Object.keys(spec.secrets).filter(key => key !== name && spec.secrets[key]!.environments.includes(environmentName))];
        if (!recaptchaSlotAvailable(env, name, otherNames) || !slot || slot.ownership !== 'delegated' || !slot.environments.includes(environmentName)
          || slot.githubActions?.repository || slot.githubActions?.environments.length) {
          ctx.addIssue({ code: 'custom', path: ['environments', environmentName, 'recaptcha', role],
            message: 'Select a delegated runtime secret for this environment with no GitHub destination.' });
        }
      }
      if (env.recaptcha.existingKey && Object.entries(spec.environments).some(([name, other]) =>
        name !== environmentName && other.recaptcha?.googleProjectId === env.recaptcha!.googleProjectId
        && other.recaptcha.existingKey?.split('/').at(-1) === env.recaptcha!.existingKey!.split('/').at(-1))) {
        ctx.addIssue({ code: 'custom', path: ['environments', environmentName, 'recaptcha', 'existingKey'],
          message: 'A reCAPTCHA key may belong to only one app environment.' });
      }
    }
    if (env.turnstile) {
      const taken = env.recaptcha ? [env.recaptcha.siteKeySlot, env.recaptcha.legacySecretSlot] : [];
      for (const role of ['siteKeySlot', 'secretKeySlot'] as const) {
        const slot = spec.secrets[env.turnstile[role]];
        const otherNames = [...recaptchaReservedNames(env),
          ...Object.keys(spec.secrets).filter(key => key !== env.turnstile![role] && spec.secrets[key]!.environments.includes(environmentName))];
        if (!recaptchaSlotAvailable(env, env.turnstile[role], otherNames) || taken.includes(env.turnstile[role]) || !slot || slot.ownership !== 'delegated'
          || !slot.environments.includes(environmentName) || slot.githubActions?.repository || slot.githubActions?.environments.length) {
          ctx.addIssue({ code: 'custom', path: ['environments', environmentName, 'turnstile', role],
            message: 'Select a delegated runtime secret for this environment with no GitHub destination.' });
        }
      }
      if (env.turnstile.existingWidget && Object.entries(spec.environments).some(([name, other]) =>
        name !== environmentName && other.turnstile?.existingWidget === env.turnstile!.existingWidget)) {
        ctx.addIssue({ code: 'custom', path: ['environments', environmentName, 'turnstile', 'existingWidget'],
          message: 'A Turnstile widget may belong to only one app environment.' });
      }
    }
    if (env.database?.connections !== undefined && env.database.placement === 'app' && !env.database.hostEnvironment) {
      // One server per Google project and region; every environment on it counts, at its own setting or the default.
      const sharing = Object.entries(spec.environments).filter(([, other]) => other.hosting.provider === 'cloudrun' && other.database?.provider === 'cloudsql'
        && other.database.placement === 'app' && !other.database.hostEnvironment && (other.hosting.gcpProjectId ?? '') === (env.hosting.gcpProjectId ?? '')
        && googleHostingRegion(other) === googleHostingRegion(env));
      const total = sharing.reduce((sum, [, other]) => sum + (other.database!.connections ?? sharedCloudSqlConnections.perEnvironment), 0);
      if (total > sharedCloudSqlConnections.serverBudget) {
        ctx.addIssue({ code: 'custom', path: ['environments', environmentName, 'database', 'connections'],
          message: `The environments on this app's shared database server (${sharing.map(([name]) => name).join(', ')}) would be allowed ${total} connections together; the server has room for ${sharedCloudSqlConnections.serverBudget}. Lower database.connections, or give one environment its own server with placement "dedicated" (about the same monthly cost as the shared server).` });
      }
    }
    if (env.database?.allowWorkerQueries && (env.hosting.provider !== 'cloudrun' || env.database.provider !== 'cloudsql'
      || env.database.hostEnvironment || env.database.placement === 'app' || env.database.appAccess !== 'database-only')) {
      ctx.addIssue({ code: 'custom', path: ['environments', environmentName, 'database', 'allowWorkerQueries'], message: 'Enable worker queries on the dedicated, database-only owner instance.' });
    }
    if (env.database?.hostEnvironment) {
      const database = env.database;
      const name = database.hostEnvironment!;
      const owner = Object.hasOwn(spec.environments, name) ? spec.environments[name] : undefined;
      if (name === environmentName || env.hosting.provider !== 'cloudrun' || database.provider !== 'cloudsql'
        || owner?.hosting.provider !== 'cloudrun' || owner.database?.provider !== 'cloudsql' || owner.database.hostEnvironment
        || owner.database.placement === 'app' || owner.database.appAccess !== 'database-only'
        || googleHostingRegion(owner) !== googleHostingRegion(env)
        || database.placement === 'dedicated' || database.appAccess || database.size || database.server || database.deletionProtection !== undefined || database.restoreCopy) {
        ctx.addIssue({
          code: 'custom', path: ['environments', environmentName, 'database', 'hostEnvironment'],
          message: 'Choose another environment of this app with a dedicated, database-only Cloud SQL database in the same region. Set instance size, protection and recovery on its owner.'
        });
      }
    }
    if (env.database?.server && (env.database.placement === 'app'
      || !(env.hosting.provider === 'aws' && awsDatabaseServerSchema.safeParse(env.database.server).success
        || env.hosting.provider === 'azure' && azureDatabaseServerSchema.safeParse(env.database.server).success))) {
      ctx.addIssue({ code: 'custom', path: ['environments', environmentName, 'database', 'server'],
        message: 'Per-environment server settings belong to a dedicated database on the selected provider. Configure shared servers in databaseServers.' });
    }
    if (env.runtimeObservation !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['environments', environmentName, 'runtimeObservation'],
        message: 'Scheduled runtime observation (runtimeObservation) was removed. Use alarms: true for native cloud alarms and dashboards read on demand by hv_status, and delete any .github/workflows/hypervibe-observe-*.yml workflow files.' });
    }
  }
  const githubActions = spec.devops
    ? spec.devops.code.provider === 'github' && spec.devops.ci?.provider === 'github-actions'
    : Boolean(spec.github?.repository || /github\.com[:/]/.test(spec.gitRemoteUrl ?? ''));
  for (const [environmentName, environment] of Object.entries(spec.environments)) {
    for (const problem of gcpAppSecretSelectionSchemaProblems(spec, environmentName)) {
      ctx.addIssue({ code: 'custom', path: [...(problem.path ?? [])], message: problem.message });
    }
    if (environment.dns && !environment.domain) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['environments', environmentName, 'dns'],
        message: 'Select DNS only for an environment that has a domain.' });
    }
    if (environment.domainRedirects?.length) {
      const seenRedirectSources = new Set<string>();
      for (const [index, redirect] of environment.domainRedirects.entries()) {
        if (seenRedirectSources.has(redirect.from)) {
          ctx.addIssue({ code: 'custom', path: ['environments', environmentName, 'domainRedirects', index, 'from'],
            message: `Duplicate redirect source hostname "${redirect.from}".` });
        }
        seenRedirectSources.add(redirect.from);

        const conflictsWithServing = Object.values(spec.environments).some(other => servesHostname(other, redirect.from));
        if (conflictsWithServing) {
          ctx.addIssue({ code: 'custom', path: ['environments', environmentName, 'domainRedirects', index, 'from'],
            message: `Redirect source "${redirect.from}" cannot also be declared as a serving hostname.` });
        }
        const conflictsWithOtherRedirect = Object.entries(spec.environments).some(([otherName, other]) =>
          otherName !== environmentName && other.domainRedirects?.some(entry => entry.from === redirect.from)
        );
        if (conflictsWithOtherRedirect) {
          ctx.addIssue({ code: 'custom', path: ['environments', environmentName, 'domainRedirects', index, 'from'],
            message: `Redirect source "${redirect.from}" can belong to only one environment.` });
        }

        const resolvedDns = resolveDomainRedirectDns(environment, redirect);
        if (!resolvedDns) {
          ctx.addIssue({ code: 'custom', path: ['environments', environmentName, 'domainRedirects', index, 'dns'],
            message: `Declare Cloudflare DNS for the zone containing "${redirect.from}" (on this redirect or on the environment).` });
        } else if (resolvedDns.provider !== 'cloudflare') {
          ctx.addIssue({ code: 'custom', path: ['environments', environmentName, 'domainRedirects', index, 'dns'],
            message: 'Declarative hostname redirects currently require Cloudflare DNS.' });
        } else if (!dnsHostnameBelongsToZone(redirect.from, resolvedDns.zone.name)) {
          ctx.addIssue({ code: 'custom', path: ['environments', environmentName, 'domainRedirects', index, 'from'],
            message: `Redirect source "${redirect.from}" must belong to Cloudflare zone "${resolvedDns.zone.name}".` });
        }
      }
    }
    if (environment.googleHttpsLoadBalancer) {
      const { hostname, service, dns, externalHostnames = [] } = environment.googleHttpsLoadBalancer;
      if (new Set([hostname, ...externalHostnames]).size !== externalHostnames.length + 1
        || externalHostnames.some(host => Object.entries(spec.environments).some(([key, other]) =>
          other.domain?.toLowerCase().replace(/\.$/, '') === host || other.domains?.some(alias => alias.domain === host)
          || other.edgeDomain?.hostname === host || other.googleHttpsLoadBalancer?.hostname === host
          || (key !== environmentName && other.googleHttpsLoadBalancer?.externalHostnames?.includes(host))
          || other.domainRedirects?.some(redirect => redirect.from === host)))) {
        ctx.addIssue({ code: 'custom', path: ['environments', environmentName, 'googleHttpsLoadBalancer', 'externalHostnames'],
          message: 'Each external hostname must be unique and have no other route in this project.' });
      }
      const web = environment.services[service];
      const { loadBalancerOnly, cloudArmorPreview } = environment.googleHttpsLoadBalancer;
      if ((loadBalancerOnly || cloudArmorPreview) && (web?.public === false || environment.edgeDomain
        || environment.domain || environment.domains?.some(alias => alias.service === service)
        || (loadBalancerOnly && (!web?.healthCheckPath || environment.deploy?.strategy === 'branch')))) {
        ctx.addIssue({ code: 'custom', path: ['environments', environmentName, 'googleHttpsLoadBalancer'],
          message: 'Use a public service with only its Google HTTPS route. Restricting direct access also requires a health path and manual releases.' });
      }
      const conflict = Object.entries(spec.environments).some(([name, other]) =>
        (name !== environmentName && (other.domain === hostname || other.domains?.some(alias => alias.domain === hostname)
          || other.edgeDomain?.hostname === hostname || other.googleHttpsLoadBalancer?.hostname === hostname))
        || (name === environmentName && other.domains?.some(alias => alias.domain === hostname
          && (web?.public === false || alias.service !== service || !isDeepStrictEqual(alias.dns, dns))))
        || (name === environmentName && other.domain === hostname)
        || (web?.public === false && other.domainRedirects?.some(redirect => redirect.to === hostname)));
      if (environment.hosting.provider !== 'cloudrun' || !web || web.workloadKind !== 'web'
        || !dnsHostnameBelongsToZone(hostname, dns.zone.name) || dns.policy?.proxy === 'on' || conflict
        || dns.policy?.tls === 'disabled' || dns.policy?.exposure === 'private' || environment.domainProxy
        || environment.edgeDomain?.hostname === hostname) {
        ctx.addIssue({ code: 'custom', path: ['environments', environmentName, 'googleHttpsLoadBalancer'],
          message: 'Choose one Cloud Run web service and its DNS-only hostname in the selected zone. Private services can only prepare certificate verification.' });
      }
    }
    if (environment.inboundTestEmail !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['environments', environmentName, 'inboundTestEmail'],
        message: 'inboundTestEmail (disposable staging test inbox) is no longer managed by Hypervibe. Remove inboundTestEmail from the spec.' });
    }
    if (environment.edgeDomain) {
      const { hostname, service, fromEnvironment } = environment.edgeDomain;
      const web = environment.services[service];
      const conflicts = Object.entries(spec.environments).some(([name, other]) =>
        name !== environmentName && other.edgeDomain?.hostname === hostname
        || name !== fromEnvironment && other.domain?.toLowerCase().replace(/\.$/, '') === hostname
        || other.domains?.some(extra => extra.domain === hostname));
      if (environment.hosting.provider !== 'cloudrun' || fromEnvironment === environmentName
        || !web || web.workloadKind !== 'web' || web.public === false || environment.maintenance?.enabled
        || environment.domainTarget || conflicts) {
        ctx.addIssue({ code: 'custom', path: ['environments', environmentName, 'edgeDomain'],
          message: 'Choose one Cloud Run public web service for the existing forwarded hostname. Only its named source can still declare the same hostname.' });
      }
    }
    if (environment.domainTarget) {
      const destination = spec.environments[environment.domainTarget.environment];
      const service = destination?.services[environment.domainTarget.service];
      if (environment.domainTarget.environment === environmentName || !destination || !service
        || service.workloadKind !== 'web' || service.public === false || destination.domainTarget
        || (destination.domain && environment.domain
          && destination.domain.trim().toLowerCase().replace(/\.+$/, '')
            === environment.domain.trim().toLowerCase().replace(/\.+$/, ''))) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['environments', environmentName, 'domainTarget'],
          message: 'Choose a public web service in a different declared environment, without routing chains or shared domain ownership.' });
      }
    }
    if (environment.api) {
      if (!githubActions) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'API release protection currently requires GitHub Actions; other release paths cannot verify its evidence', path: ['environments', environmentName, 'api'] });
      if (!spec.runtime) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'API compatibility checks require an explicit project runtime', path: ['runtime'] });
    }
    const release = environment.ios?.release;
    if (release?.serverEnvironment) {
      const server = spec.environments[release.serverEnvironment];
      if (environment.hosting.provider !== 'railway' || release.serverEnvironment === environmentName || server?.hosting.provider !== 'cloudrun'
        || server.deploy?.strategy !== 'branch' || server.deploy.trigger === 'native'
        || release.services.some(service => !Object.hasOwn(server.services, service))) {
        ctx.addIssue({ code: 'custom', path: ['environments', environmentName, 'ios', 'release', 'serverEnvironment'],
          message: 'Choose a different Google Cloud environment with a managed branch workflow and the listed server services.' });
      }
    }
    if (release?.serverEnvironment && release.promoteFrom) {
      ctx.addIssue({ code: 'custom', path: ['environments', environmentName, 'ios', 'release', 'promoteFrom'],
        message: 'Cloud Run release evidence can gate a TestFlight build. Promoting an existing mobile build needs the established App Store release evidence.' });
    }
    if (!release?.promoteFrom) continue;
    const source = spec.environments[release.promoteFrom]?.ios;
    const issue = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message, path: ['environments', environmentName, 'ios', 'release', 'promoteFrom'] });
    if (release.promoteFrom === environmentName || !source?.release || source.release.promoteFrom) issue('iOS promotion must name a different beta-building environment, without promotion chains');
    if (release.trigger !== 'manual') issue('iOS promotion targets require trigger="manual"');
    if (source && (source.bundleId !== environment.ios!.bundleId || source.platform !== environment.ios!.platform)) issue('iOS promotion requires the same bundle ID and platform');
    if (source?.release && (JSON.stringify(canonicalizeJson(source.release.build)) !== JSON.stringify(canonicalizeJson(release.build))
      || JSON.stringify(source.release.signing) !== JSON.stringify(release.signing)
      || source.release.apiVersion !== release.apiVersion)) issue('iOS promotion requires identical build, signing, and API version settings for the tested binary');
  }
  const promotionIssuePath = (environmentName: string): Array<string | number> => (
    ['environments', environmentName, 'deploy', 'promoteFrom']
  );
  const usesManagedBranchCi = (environmentName: string) => {
    const deploy = spec.environments[environmentName]?.deploy;
    return deploy?.strategy === 'branch' && (deploy.trigger ?? 'ci') === 'ci';
  };

  for (const [targetName, target] of Object.entries(spec.environments)) {
    const sourceName = target.deploy?.promoteFrom;
    if (target.deploy?.promotionTests) {
      if (!sourceName || !githubActions) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'deploy.promotionTests requires explicit deploy.promoteFrom and GitHub Actions',
          path: ['environments', targetName, 'deploy', 'promotionTests'],
        });
      }
    }
    if (!sourceName) continue;
    if (sourceName === targetName) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'deploy.promoteFrom must name a different environment',
        path: promotionIssuePath(targetName),
      });
      continue;
    }
    const source = spec.environments[sourceName];
    if (!source) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `deploy.promoteFrom targets unknown environment "${sourceName}"`,
        path: promotionIssuePath(targetName),
      });
      continue;
    }
    if (!usesManagedBranchCi(targetName)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'an environment with deploy.promoteFrom must use deploy.strategy="branch" and deploy.trigger="ci"',
        path: promotionIssuePath(targetName),
      });
    }
    if (!usesManagedBranchCi(sourceName)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `deploy.promoteFrom source "${sourceName}" must use deploy.strategy="branch" and deploy.trigger="ci"`,
        path: promotionIssuePath(targetName),
      });
    }
    if (effectiveBranchCiAutoDeploy(target.deploy?.autoDeploy, target.production)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'an environment with deploy.promoteFrom must have effective autoDeploy=false',
        path: promotionIssuePath(targetName),
      });
    }
  }

  const promotionVisitState = new Map<string, 'visiting' | 'done'>();
  const promotionStack: string[] = [];
  const promotionCycleMembers = new Set<string>();
  const visitPromotion = (environmentName: string): void => {
    if (promotionVisitState.get(environmentName) === 'done') return;
    if (promotionVisitState.get(environmentName) === 'visiting') return;
    promotionVisitState.set(environmentName, 'visiting');
    promotionStack.push(environmentName);
    const sourceName = spec.environments[environmentName]?.deploy?.promoteFrom;
    if (
      sourceName
      && sourceName !== environmentName
      && spec.environments[sourceName]
    ) {
      if (promotionVisitState.get(sourceName) === 'visiting') {
        const cycleStart = promotionStack.indexOf(sourceName);
        const cycle = [...promotionStack.slice(cycleStart), sourceName];
        const message = `deploy.promoteFrom cannot form a cycle: ${cycle.join(' -> ')}`;
        for (const cycleEnvironment of cycle.slice(0, -1)) {
          if (promotionCycleMembers.has(cycleEnvironment)) continue;
          promotionCycleMembers.add(cycleEnvironment);
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message,
            path: promotionIssuePath(cycleEnvironment),
          });
        }
      } else {
        visitPromotion(sourceName);
      }
    }
    promotionStack.pop();
    promotionVisitState.set(environmentName, 'done');
  };
  for (const environmentName of Object.keys(spec.environments)) {
    visitPromotion(environmentName);
  }

  for (const [targetName, target] of Object.entries(spec.environments)) {
    const migration = target.dataMigration;
    if (!migration) continue;
    if (migration.fromEnvironment === targetName) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'dataMigration.fromEnvironment must name a different environment',
        path: ['environments', targetName, 'dataMigration', 'fromEnvironment'],
      });
      continue;
    }
    const source = spec.environments[migration.fromEnvironment];
    if (!source) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `dataMigration.fromEnvironment targets unknown environment "${migration.fromEnvironment}"`,
        path: ['environments', targetName, 'dataMigration', 'fromEnvironment'],
      });
      continue;
    }
    if (migration.include.database && (!source.database || !target.database)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'database migration requires database declarations in both source and target environments',
        path: ['environments', targetName, 'dataMigration', 'include', 'database'],
      });
    }
    for (const [index, storageName] of migration.include.storage.entries()) {
      if (!source.storage?.[storageName] || !target.storage?.[storageName]) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `storage migration "${storageName}" requires matching declarations in both source and target environments`,
          path: ['environments', targetName, 'dataMigration', 'include', 'storage', index],
        });
      }
    }
  }
  if (spec.github && spec.collaboration) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Use github.collaboration; github and legacy top-level collaboration cannot both be declared',
      path: ['collaboration'],
    });
  }
  if (spec.github && spec.devops && (
    spec.devops.code.provider !== 'github' || spec.github.repository !== undefined || spec.github.canonicalEnvironment !== undefined
    || (Object.keys(spec.github.actions).length > 0 || spec.github.dependencies.autoMergePatches === true || spec.github.backlogReview === true)
      && spec.devops.ci?.provider !== 'github-actions'
  )) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Conflicting GitHub and canonical devops authorities cannot both be declared. Select the repository and environment in devops; GitHub workflows require github-actions CI.',
      path: ['devops'],
    });
  }
  if (
    spec.devops?.canonicalEnvironment
    && spec.devops.canonicalEnvironment !== 'repository'
    && !spec.environments[spec.devops.canonicalEnvironment]
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `devops.canonicalEnvironment targets unknown environment "${spec.devops.canonicalEnvironment}"`,
      path: ['devops', 'canonicalEnvironment'],
    });
  }
  if (!spec.devops?.ci) {
    for (const [environmentName, environment] of Object.entries(spec.environments)) {
      if (
        spec.devops
        && environment.deploy?.strategy === 'branch'
        && environment.deploy.trigger !== 'native'
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'deploy.trigger="ci" requires devops.ci.provider',
          path: ['environments', environmentName, 'deploy', 'trigger'],
        });
      }
    }
  }
  if (
    spec.github?.canonicalEnvironment
    && spec.github.canonicalEnvironment !== 'repository'
    && !spec.environments[spec.github.canonicalEnvironment]
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `github.canonicalEnvironment targets unknown environment "${spec.github.canonicalEnvironment}"`,
      path: ['github', 'canonicalEnvironment'],
    });
  }
  const deliveryEventOwners = Object.entries(spec.environments)
    .filter(([, environment]) => Boolean(environment.email.deliveryEvents))
    .map(([environmentName]) => environmentName);
  if (deliveryEventOwners.length > 1) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `SendGrid has one account-level delivery-event webhook; declare it in only one environment (currently: ${deliveryEventOwners.join(', ')})`,
      path: ['environments'],
    });
  }
  const githubSecretKeys = Object.entries(spec.secrets).flatMap(([key, secret]) =>
    (secret.ownership === 'delegated' || secret.ownership === 'federated')
      && (secret.githubActions?.repository || secret.githubActions?.environments.length)
      ? [key]
      : []
  );
  const canonicalGitHubActions = spec.devops?.code.provider === 'github'
    && spec.devops.ci?.provider === 'github-actions';
  const legacyGitHubActions = Boolean(spec.github && spec.github.enabled !== false);
  if (githubSecretKeys.length > 0 && !canonicalGitHubActions && !legacyGitHubActions) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `GitHub Actions secret destinations require devops.code.provider="github" with devops.ci.provider="github-actions", or enabled legacy top-level github desired state (${githubSecretKeys.join(', ')})`,
      path: spec.devops ? ['devops', 'ci'] : ['github'],
    });
  }
  const federatedGitHubOwners = new Map<string, string>();
  const federatedRuntimeOwners = new Map<string, Array<{ key: string; services?: string[] }>>();
  for (const [key, secret] of Object.entries(spec.secrets)) {
    if (secret.ownership === 'federated') {
      if (secret.githubActions?.repository) {
        const ghKey = `${secret.provider}:repository`;
        const prior = federatedGitHubOwners.get(ghKey);
        if (prior) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['secrets', key, 'githubActions', 'repository'],
            message: `Only one federated ${secret.provider} credential can target GitHub Actions repository scope (already declared by "${prior}").`,
          });
        } else {
          federatedGitHubOwners.set(ghKey, key);
        }
      }
      for (const ghEnv of secret.githubActions?.environments ?? []) {
        const ghKey = `${secret.provider}:env:${ghEnv}`;
        const prior = federatedGitHubOwners.get(ghKey);
        if (prior) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['secrets', key, 'githubActions', 'environments'],
            message: `Only one federated ${secret.provider} credential can target GitHub Actions environment "${ghEnv}" (already declared by "${prior}").`,
          });
        } else {
          federatedGitHubOwners.set(ghKey, key);
        }
      }
      const seenEnv = new Set<string>();
      for (const environmentName of secret.environments) {
        if (seenEnv.has(environmentName)) continue;
        seenEnv.add(environmentName);
        const environment = spec.environments[environmentName];
        if (!environment) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['secrets', key, 'environments'],
            message: `federated credential "${key}" references unknown environment "${environmentName}"`,
          });
          continue;
        }
        if (secret.provider === 'gemini' && environment.hosting.provider !== 'cloudrun') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['secrets', key, 'environments'],
            message: `Keyless Gemini (Vertex AI) credential "${key}" supports Google Cloud (Cloud Run) runtime environments only; "${environmentName}" uses hosting provider "${environment.hosting.provider}". Use ownership="delegated" instead.`,
          });
          continue;
        }
        if (!SECRET_SERVICE_SCOPE_PROVIDERS.includes(environment.hosting.provider)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['secrets', key, 'environments'],
            message: `Federated ${secret.provider} credential "${key}" supports Google Cloud, AWS, and Azure workloads only; "${environmentName}" uses hosting provider "${environment.hosting.provider}", which has no workload identity. Use ownership="delegated" instead.`,
          });
          continue;
        }
        const hostingProvider = environment.hosting.provider as CloudRuntimeHostingProvider;
        const runtimeOwnerKey = `${secret.provider}:${environmentName}`;
        const priorOwners = federatedRuntimeOwners.get(runtimeOwnerKey) ?? [];
        const overlapping = priorOwners.find((prior) =>
          !prior.services || !secret.services || prior.services.some((svc) => secret.services!.includes(svc))
        );
        if (overlapping) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['secrets', key, 'environments'],
            message: `Only one federated ${secret.provider} credential can target the same service in "${environmentName}" (conflicts with "${overlapping.key}").`,
          });
        }
        priorOwners.push({ key, ...(secret.services ? { services: secret.services } : {}) });
        federatedRuntimeOwners.set(runtimeOwnerKey, priorOwners);
        if (hostingProvider === 'azure') {
          if (secret.provider === 'anthropic' && !secret.federation.audience) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['secrets', key, 'federation', 'audience'],
              message: `Anthropic workload identity federation on Azure ("${environmentName}") requires federation.audience set to your Microsoft Entra app registration ID or api://<app-id>.`,
            });
          }
          if (secret.provider === 'openai' && secret.federation.audience === OPENAI_WIF_DEFAULT_AUDIENCE) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['secrets', key, 'federation', 'audience'],
              message: `OpenAI workload identity federation on Azure ("${environmentName}") requires federation.audience set to your Microsoft Entra Application ID URI (for example api://<app-id>), not ${OPENAI_WIF_DEFAULT_AUDIENCE}.`,
            });
          }
        }
        if (secret.services) {
          if (secret.provider === 'gemini' && environment.hosting.provider === 'cloudrun') {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['secrets', key, 'services'],
              message: `Gemini (Vertex AI) on Cloud Run ("${environmentName}") uses project-level roles/aiplatform.user on the environment runtime identity, so Hypervibe cannot isolate it to named services yet. Remove "services" or run that service in its own environment.`,
            });
          }
          for (const serviceName of secret.services) {
            if (!Object.hasOwn(environment.services, serviceName)) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['secrets', key, 'services'],
                message: `federated credential "${key}" names service "${serviceName}", which environment "${environmentName}" does not declare`,
              });
            }
          }
          for (const problem of gcpFederatedServiceScopeProblems(environment, environmentName, key, secret.services)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [...(problem.path ?? [])],
              message: problem.message,
            });
          }
        }
        const injectedVars = reservedFederatedRuntimeEnvKeys(secret, hostingProvider);
        for (const varName of injectedVars) {
          if (Object.hasOwn(environment.envVars, varName)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['environments', environmentName, 'envVars', varName],
              message: `${varName} is injected automatically by federated credential "${key}"; remove it from envVars.`,
            });
          }
        }
        for (const conflictKey of WORKLOAD_IDENTITY_PROVIDERS[secret.provider].conflictingSecrets) {
          const conflicting = spec.secrets[conflictKey];
          if (conflicting && conflicting.ownership !== 'federated' && conflicting.environments.includes(environmentName)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['secrets', conflictKey, 'environments'],
              message: `Static secret "${conflictKey}" cannot target "${environmentName}" alongside federated ${secret.provider} credential "${key}" (static keys conflict with or override workload identity federation).`,
            });
          }
        }
      }
      continue;
    }
    if (isReservedRuntimeEnvKey(key) && secret.environments.length > 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: RESERVED_RUNTIME_ENV_ERROR, path: ['secrets', key, 'environments'] });
    }
    const secretKind = secret.ownership === 'delegated'
      ? 'delegated secret'
      : 'Hypervibe-owned secret';
    const seen = new Set<string>();
    if (secret.services) {
      for (const environmentName of new Set(secret.environments)) {
        const environment = spec.environments[environmentName];
        if (!environment) continue;
        if (!SECRET_SERVICE_SCOPE_PROVIDERS.includes(environment.hosting.provider)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['secrets', key, 'services'],
            message: `${secretKind} "${key}" is limited to named services, which hosting provider "${environment.hosting.provider}" does not support yet: every service in "${environmentName}" would receive it. Remove services or host "${environmentName}" on Google Cloud, AWS or Azure` });
        }
        for (const serviceName of secret.services) {
          if (!Object.hasOwn(environment.services, serviceName)) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['secrets', key, 'services'],
              message: `${secretKind} "${key}" names service "${serviceName}", which environment "${environmentName}" does not declare` });
          }
        }
        // Cloud Run: shapes whose access boundary Hypervibe cannot enforce are refused, not weakened.
        if (environment.hosting.provider === 'cloudrun') {
          if (environment.hosting.gcpRuntimeSecretGrants) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['secrets', key, 'services'],
              message: `${secretKind} "${key}" is limited to named services, which cannot be combined with gcpRuntimeSecretGrants in "${environmentName}": that setting grants each secret to the shared runtime identity` });
          }
          for (const serviceName of secret.services) {
            const service = environment.services[serviceName];
            if (service?.workloadKind === 'worker' && service.onDemand) {
              ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['secrets', key, 'services'],
                message: `${secretKind} "${key}" names "${serviceName}", an on-demand worker in "${environmentName}". Its waker must act as the worker's identity, which Hypervibe cannot isolate yet. Name another service or remove onDemand` });
            }
          }
        }
      }
    }
    if (secret.ownership === 'hypervibe' && secret.conflictsWith?.includes(key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Hypervibe-owned secret "${key}" cannot conflict with itself`,
        path: ['secrets', key, 'conflictsWith'],
      });
    }
    for (const environmentName of secret.environments) {
      if (seen.has(environmentName)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${secretKind} "${key}" lists environment "${environmentName}" more than once`,
          path: ['secrets', key, 'environments'],
        });
        continue;
      }
      seen.add(environmentName);

      const environment = spec.environments[environmentName];
      if (!environment) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${secretKind} "${key}" targets unknown environment "${environmentName}"`,
          path: ['secrets', key, 'environments'],
        });
        continue;
      }
      if (Object.keys(environment.services).length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${secretKind} "${key}" requires at least one service in environment "${environmentName}"`,
          path: ['secrets', key, 'environments'],
        });
      }
      if (secret.ownership === 'hypervibe' && secret.replacementPolicy === 'immutable') {
        for (const conflictKey of secret.conflictsWith ?? []) {
          const conflictingSecret = spec.secrets[conflictKey];
          if (keyRetiredAnywhere(environment, conflictKey)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `immutable Hypervibe-owned secret "${key}" cannot retire conflicting key "${conflictKey}" without an explicit credential rewrap workflow`,
              path: ['secrets', key, 'conflictsWith'],
            });
          }
          const conflictIsDesired = conflictKey in environment.envVars
            || environment.envFile?.include.includes(conflictKey)
            || Object.values(environment.services).some(
              (service) => conflictKey in (service.databaseEnvAliases ?? {})
            )
            || Boolean(conflictingSecret?.environments.includes(environmentName));
          if (conflictIsDesired) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `immutable Hypervibe-owned secret "${key}" conflicts with desired runtime key "${conflictKey}" in "${environmentName}"`,
              path: ['secrets', key, 'conflictsWith'],
            });
          }
        }
      }
      if (key in environment.envVars) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${secretKind} "${key}" cannot also be declared in environments.${environmentName}.envVars`,
          path: ['environments', environmentName, 'envVars', key],
        });
      }
      if (environment.envVarExceptions?.includes(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${secretKind} "${key}" cannot also be an environment variable exception in "${environmentName}"`,
          path: ['environments', environmentName, 'envVarExceptions'],
        });
      }
      if (environment.envFile?.include.includes(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${secretKind} "${key}" cannot be selected through environments.${environmentName}.envFile.include`,
          path: ['environments', environmentName, 'envFile', 'include'],
        });
      }
      if (keyRetiredAnywhere(environment, key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${secretKind} "${key}" cannot also be retired in environment "${environmentName}"`,
          path: ['environments', environmentName, 'removeEnvVars'],
        });
      }
      const databaseAliasServices = Object.entries(environment.services)
        .filter(([, service]) => key in (service.databaseEnvAliases ?? {}))
        .map(([serviceName]) => serviceName);
      if (databaseAliasServices.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${secretKind} "${key}" cannot also be a managed database alias on service(s): ${databaseAliasServices.join(', ')}`,
          path: ['secrets', key],
        });
      }
      const stripe = environment.payments?.stripe;
      const catalogEnvVars = Object.values(stripe?.catalog?.products ?? {})
        .flatMap((product) => Object.values(product.prices).map((price) => price.envVar));
      const stripeManagedKeys = new Set([
        ...catalogEnvVars,
        ...(stripe?.credentials
          ? [
            stripe.credentials.secretKeyEnvVar,
            ...(stripe.credentials.publishableKeyEnvVar ? [stripe.credentials.publishableKeyEnvVar] : []),
          ]
          : []),
        ...Object.values(stripe?.webhooks ?? {}).map((webhook) => webhook.envVar),
      ]);
      if (stripeManagedKeys.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${secretKind} "${key}" cannot also be managed by Stripe environment sync in "${environmentName}"`,
          path: ['secrets', key],
        });
      }
      if (environment.email.enabled && (EMAIL_MANAGED_ENV_KEYS as readonly string[]).includes(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${secretKind} "${key}" cannot also be managed by email desired state in "${environmentName}"`,
          path: ['secrets', key],
        });
      }
    }
  }
});

// Older repositories and locally saved revisions can still contain the retired option.
export const projectSpecSchema = z.preprocess((saved) => {
  if (!saved || typeof saved !== 'object' || !('ownerState' in saved)) return saved;
  const { ownerState, ...project } = saved;
  if (ownerState && typeof ownerState === 'object' && 'enabled' in ownerState
    && ownerState.enabled === true && Object.keys(ownerState).length === 1) return project;
  return saved;
}, currentProjectSpecSchema);

export type ServiceSpec = z.infer<typeof serviceSpecSchema>;
export type ProjectRuntimeSpec = z.infer<typeof projectRuntimeSpecSchema>;
export type DatabaseSpec = z.infer<typeof databaseSpecSchema>;
export type IosSpec = z.infer<typeof iosSpecSchema>;
export type IosReleaseSpec = z.infer<typeof iosReleaseSpecSchema>;
export type QueueSpec = z.infer<typeof queueSpecSchema>;
export type StorageSpec = z.infer<typeof storageSpecSchema>;
export type DataMigrationSpec = z.infer<typeof dataMigrationSpecSchema>;
export type MaintenanceSpec = z.infer<typeof maintenanceSpecSchema>;
export type StripePriceEnvBindingSpec = z.infer<typeof stripePriceEnvBindingSpecSchema>;
export type StripeCatalogPriceSpec = z.infer<typeof stripeCatalogPriceSpecSchema>;
export type StripeCatalogProductSpec = z.infer<typeof stripeCatalogProductSpecSchema>;
export type StripeCatalogSpec = z.infer<typeof stripeCatalogSpecSchema>;
export type StripeWebhookSpec = z.infer<typeof stripeWebhookSpecSchema>;
export type StripeEnvironmentSyncSpec = z.infer<typeof stripeEnvironmentSyncSpecSchema>;
export type PaymentsSpec = z.infer<typeof paymentsSpecSchema>;
export type EmailSenderSpec = z.infer<typeof emailSenderSpecSchema>;
export type EmailInboundSpec = z.infer<typeof emailInboundSpecSchema>;
export type EmailDeliveryEventsSpec = z.infer<typeof emailDeliveryEventsSpecSchema>;
export type EmailForwardingSpec = z.infer<typeof emailForwardingSpecSchema>;
export type EmailSpec = z.infer<typeof emailSpecSchema>;
export type EnvironmentWebhookSpec = z.infer<typeof environmentWebhookSchema>;
export type IosTestflightGroupSpec = z.infer<typeof iosTestflightGroupSpecSchema>;
export type DomainRegistrationSpec = z.infer<typeof domainRegistrationSpecSchema>;
export type EnvFileSpec = z.infer<typeof envFileSpecSchema>;
export type DelegatedSecretSpec = z.infer<typeof delegatedSecretSpecSchema>;
export type HypervibeRandomSecretSpec = z.infer<typeof hypervibeRandomSecretSpecSchema>;
export type HypervibeSecretSpec = z.infer<typeof hypervibeSecretSpecSchema>;
export type FederatedSecretSpec = z.infer<typeof federatedSecretSpecSchema>;
export type ProjectSecretSpec = z.infer<typeof projectSecretSpecSchema>;
export type CollaborationSpec = z.infer<typeof collaborationSpecSchema>;
export type GitHubScheduleSpec = z.infer<typeof githubScheduleSpecSchema>;
export type GitHubAutomationSpec = z.infer<typeof githubAutomationSpecSchema>;
export type GitHubSpec = z.infer<typeof githubSpecSchema>;
export type DevOpsSpec = z.infer<typeof devopsSpecSchema>;
export type EnvironmentSpec = z.infer<typeof environmentSpecSchema>;
export type ProjectSpec = z.infer<typeof projectSpecSchema>;

export type ApiReleaseSpec = z.infer<typeof apiReleaseSpecSchema>;
