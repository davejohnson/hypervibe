import { z } from 'zod';
import { serviceInstanceIntentsSchema } from './service-instance.port.js';
import { dnsSpecSchema } from '../spec/dns.schema.js';
import type { Environment } from '../entities/environment.entity.js';
import type { Service } from '../entities/service.entity.js';
import type {
  Receipt,
  DeployResult,
  VerifyResult,
  JobResult,
  DeploymentMutationOptions,
  HostingTargetOptions,
  HostingServiceDeleteScope,
  HostingServiceDeleteOptions,
} from './provider.port.js';

/**
 * Capabilities that a hosting platform supports.
 * Used to determine what features are available for a given platform.
 */
export interface HostingCapabilities {
  /** Build methods the platform supports */
  supportedBuilders: Array<'nixpacks' | 'dockerfile' | 'buildpack' | 'static'>;

  /** Whether the platform can auto-wire database connections from components */
  supportsAutoWiring: boolean;

  /** Whether health check endpoints are configurable */
  supportsHealthChecks: boolean;

  /** Whether cron/scheduled jobs are supported */
  supportsCronSchedule: boolean;

  /** Whether release commands (run before deploy) are supported */
  supportsReleaseCommand: boolean;

  /** Whether multiple environments per project are supported natively */
  supportsMultiEnvironment: boolean;

  /** Whether the platform manages TLS certificates automatically */
  managedTls: boolean;

  /** Whether auto-scaling is available */
  supportsAutoScaling: boolean;

  /** Whether the adapter can read back live state via observe() */
  supportsObserve: boolean;

  /** Whether config can converge while exact-SHA CI remains the code release boundary. */
  supportsDeferredDeploy?: boolean;
  /** Selected-key writes to exact bound services without creates or workload
   * restarts; verified configuration is picked up by a later managed CI run. */
  supportsDeferredSecretUpdates?: boolean;
  credentialUpdateActivation?: 'deferred' | 'provider-rollout';
  credentialValueEvidence?: 'readback' | 'acknowledgement';
  registryCredentialModel?: 'native-workload-identity' | 'build-input';
  registryCredentialGuidance?: string;
  /** Enforces creation-only admission at the final provider mutation boundary. */
  supportsCreateOnlyDeploy?: boolean;
  /** Can prepare an untriggered cron workload and activate it after a verified CI release. */
  supportsDeferredCronActivation?: boolean;

  /** Whether the adapter can provider-verify reversible workload suspension. */
  supportsMaintenance?: boolean;
}

/** Provider-owned private execution, using the existing one-off task lifecycle.
 * Caller authority fixes the helper command, selected data sources and immutable
 * image; providers validate references and current source identity before writes.
 * A successful result must prove terminal execution and owned cleanup. */
export interface ManagedRecoveryTaskOptions {
  variableMode: 'references';
  sweep: false;
  expectedImage: string;
  executionId: string;
  databaseSource: import('./recovery-source.port.js').RecoverySourceIdentity;
  variableReferences: Array<{ sourceServiceId: string; variableName: string; targetName: string }>;
  /** Non-secret reviewed worker configuration; never application environment. */
  variables: Record<string, string>;
  /** Only selected destination/source storage credentials. No provider/admin token. */
  selectedSecretValues?: Record<string, string>;
  registryCredentials?: { username: string; token: string };
}

/** Closed, value-free evidence emitted by the reviewed database task program. */
export const databaseTaskReceiptSchema = z.object({
  version: z.literal(1), executionId: z.string().min(1).max(500), mode: z.enum(['authenticate', 'migrate']),
  commandHash: z.string().regex(/^[a-f0-9]{64}$/), authentication: z.enum(['authenticated', 'rejected', 'unknown']),
  migration: z.enum(['unchecked', 'completed', 'failed', 'unknown']), exitCode: z.number().int().min(0).max(255).optional(),
}).strict();
export type DatabaseTaskReceipt = z.infer<typeof databaseTaskReceiptSchema>;

/** The caller stores this beside its encrypted, immutable private review. */
export const databaseTaskCheckpointSchema = z.object({
  version: z.literal(1),
  /** Binds public identity/command/reference authority only, never secret hashes. */
  authorityHash: z.string().regex(/^[a-f0-9]{64}$/),
  phase: z.enum(['create-attempted', 'created', 'configure-attempted', 'configured',
    'deploy-attempted', 'deployed', 'terminal', 'cleanup-attempted', 'complete']),
  taskServiceId: z.string().min(1).max(500).optional(),
  taskInstanceId: z.string().min(1).max(500).optional(),
  deploymentId: z.string().min(1).max(500).optional(),
  terminal: z.object({ status: z.enum(['succeeded', 'failed']), exitCode: z.number().int().min(0).max(255),
    result: databaseTaskReceiptSchema.optional() }).strict().optional(),
}).strict().superRefine((state, ctx) => {
  if (state.phase !== 'create-attempted' && !state.taskServiceId
    || !['create-attempted', 'created'].includes(state.phase) && !state.taskInstanceId
    || ['deployed', 'terminal', 'cleanup-attempted', 'complete'].includes(state.phase) !== Boolean(state.deploymentId)
    || ['terminal', 'cleanup-attempted', 'complete'].includes(state.phase) !== Boolean(state.terminal)
    || state.phase === 'create-attempted' && (state.taskServiceId || state.taskInstanceId)) {
    ctx.addIssue({ code: 'custom', message: 'Incomplete private task progress.' });
  }
});
export type DatabaseTaskCheckpoint = z.infer<typeof databaseTaskCheckpointSchema>;

export interface DatabaseTaskOptions {
  mode: 'authenticate' | 'migrate';
  source: import('./recovery-source.port.js').RecoverySourceIdentity;
  variableReferences: Array<{ sourceServiceId: string; variableName: string; targetName: string }>;
  commandHash: string;
  /** Explicit non-secret application mode; other application variables are excluded. */
  approvedVariables?: { NODE_ENV?: 'production' | 'development' | 'test' };
  /** Passed only to the private task's native variables; encrypted by the caller. */
  privateConfiguration: string;
  state?: DatabaseTaskCheckpoint;
  /** Save atomically, then independently reload. A missing/different readback blocks. */
  persist: (next: DatabaseTaskCheckpoint) => Promise<DatabaseTaskCheckpoint>;
}

/** A reviewed named CI task; its application layer owns execution authority. */
export interface EnvironmentTaskOptions {
  /** Authoritative project repository context for image credential selection. */
  gitRemoteUrl?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  declaredTask?: {
    variableMode: 'references';
    sweep: false;
    expectedImage: string;
    registryCredentials?: { username: string; token: string };
    executionId: string;
    databaseTask?: DatabaseTaskOptions;
  };
  /** Hypervibe's reviewed immutable backup helper; never an application image. */
  managedRecoveryTask?: ManagedRecoveryTaskOptions;
}

/**
 * Standard binding keys used in platformBindings for hosting providers.
 * Each hosting adapter uses these keys to store its identifiers.
 */
export interface HostingBindings {
  /** Provider name (e.g., 'railway', 'cloudrun') */
  provider: string;

  /** External project/app ID on the hosting platform */
  projectId: string;

  /** External environment ID (if platform supports multi-env) */
  environmentId?: string;

  /** Provider-native non-secret scope when projectId is a logical resource prefix. */
  providerScope?: Record<string, string>;

  /** Map of service names to their external IDs */
  services: Record<string, {
    serviceId: string;
    url?: string;
    customDomains?: string[];
    imageUri?: string;
    workloadKind?: string;
    resourceType?: string;
    resourceUid?: string;
    jobName?: string;
    schedulerJobName?: string;
    releaseJobName?: string;
    scheduleActivation?: PendingScheduleActivation;
    source?: {
      repo?: string;
      branch?: string;
    };
  }>;

  /**
   * Durable, non-secret blockers for service creates whose provider outcome
   * was not fully reconciled. These are recovery hints, never normal service
   * bindings or deletion authority.
   */
  serviceCreateRecovery?: Record<string, HostingServiceCreateRecovery>;
}

/** Durable identity of a configured workload whose trigger is deliberately absent. */
export const pendingScheduleActivationSchema = z.object({
  version: z.literal(1),
  state: z.literal('pending'),
  jobName: z.string().trim().min(1),
  jobUid: z.string().trim().min(1),
  holdingImage: z.string().regex(/^[^\s@]+@sha256:[a-f0-9]{64}$/),
}).strict();
export type PendingScheduleActivation = z.infer<typeof pendingScheduleActivationSchema>;

export interface HostingServiceCreateRecovery {
  provider: string;
  operation: 'create';
  resourceName: string;
  providerScope: Record<string, string>;
  state: 'unresolved' | 'identified' | 'mismatched';
  serviceId?: string;
  returnedName?: string;
}

const nonEmptyHostingBindingString = z.string().trim().min(1);
const hostingProviderScopeSchema = z.record(z.string(), nonEmptyHostingBindingString)
  .refine(
    (scope) => Object.keys(scope).length > 0
      && Object.keys(scope).every((key) => key.trim().length > 0),
    'Provider scope must contain at least one non-empty key and value.'
  );

export function createHostingServiceCreateRecovery(input: {
  provider: string;
  resourceName: string;
  providerScope: Record<string, string>;
  state: HostingServiceCreateRecovery['state'];
  serviceId?: string;
  returnedName?: string;
}): HostingServiceCreateRecovery {
  const provider = input.provider.trim();
  const resourceName = input.resourceName.trim();
  const providerScope = Object.fromEntries(
    Object.entries(input.providerScope)
      .map(([key, value]) => [key.trim(), value.trim()] as const)
      .sort(([left], [right]) => left.localeCompare(right))
  );
  const serviceId = input.serviceId?.trim();
  const returnedName = input.returnedName?.trim();
  if (!provider || !resourceName || Object.keys(providerScope).length === 0
    || Object.entries(providerScope).some(([key, value]) => !key || !value)
    || (input.state === 'unresolved' && serviceId)
    || (input.state !== 'unresolved' && !serviceId)
    || (input.state === 'identified' && returnedName !== resourceName)
    || (input.state === 'mismatched' && returnedName === resourceName)) {
    throw new Error('A hosting service-create recovery marker requires a consistent provider, name, scope, state, and optional provider id.');
  }
  return {
    provider,
    operation: 'create',
    resourceName,
    providerScope,
    state: input.state,
    ...(serviceId ? { serviceId } : {}),
    ...(returnedName ? { returnedName } : {}),
  };
}

export const hostingServiceCreateRecoverySchema = z.object({
  provider: nonEmptyHostingBindingString,
  operation: z.literal('create'),
  resourceName: nonEmptyHostingBindingString,
  providerScope: hostingProviderScopeSchema,
  state: z.enum(['unresolved', 'identified', 'mismatched']),
  serviceId: nonEmptyHostingBindingString.optional(),
  returnedName: nonEmptyHostingBindingString.optional(),
}).strict().superRefine((marker, ctx) => {
  if (marker.state === 'unresolved' && marker.serviceId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'An unresolved service create cannot claim a provider service ID.',
      path: ['serviceId'],
    });
  }
  if (marker.state !== 'unresolved' && !marker.serviceId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'An identified or mismatched service create requires a provider service ID.',
      path: ['serviceId'],
    });
  }
  if (marker.state === 'identified' && marker.returnedName !== marker.resourceName) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'An identified service create must return the exact requested resource name.',
      path: ['returnedName'],
    });
  }
  if (marker.state === 'mismatched' && marker.returnedName === marker.resourceName) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'A mismatched service create cannot return the exact requested resource name.',
      path: ['returnedName'],
    });
  }
});

export function parseHostingServiceCreateRecovery(
  value: unknown
): HostingServiceCreateRecovery | null {
  const parsed = hostingServiceCreateRecoverySchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * Runtime schema for platformBindings blobs. Passthrough at every level keeps
 * provider-specific extras (CI sync metadata, Railway rebind data, scheduler
 * bindings), while malformed known identity and recovery keys fail closed.
 */
const hostingServiceBindingSchema = z.object({
  serviceId: nonEmptyHostingBindingString.optional(),
  url: z.string().optional(),
  customDomains: z.array(z.string()).optional(),
  imageUri: z.string().optional(),
  workloadKind: z.string().optional(),
  resourceType: z.string().optional(),
  resourceUid: nonEmptyHostingBindingString.optional(),
  jobName: nonEmptyHostingBindingString.optional(),
  schedulerJobName: nonEmptyHostingBindingString.optional(),
  releaseJobName: nonEmptyHostingBindingString.optional(),
  scheduleActivation: pendingScheduleActivationSchema.optional(),
  source: z.object({
    repo: z.string().optional(),
    branch: z.string().optional(),
  }).passthrough().optional(),
}).passthrough();

const hostingServicesSchema = z.record(z.string(), hostingServiceBindingSchema)
  .refine(
    (services) => Object.keys(services).every((name) => name.trim().length > 0),
    'Service binding names must not be empty.'
  );

const serviceCreateRecoveryMapSchema = z.record(z.string(), hostingServiceCreateRecoverySchema)
  .refine(
    (recoveries) => Object.keys(recoveries).every((name) => name.trim().length > 0),
    'Service-create recovery names must not be empty.'
  );

const retainedProviderScopeSchema = z.record(z.string(), nonEmptyHostingBindingString)
  .refine(
    (scope) => Object.keys(scope).length > 0 && Object.keys(scope).every((key) => key.trim().length > 0),
    'Retained provider scope must contain non-empty keys and values.'
  );

const previousDatabaseSchema = z.object({
  provider: nonEmptyHostingBindingString,
  externalId: nonEmptyHostingBindingString,
  engine: z.literal('postgres'),
  name: nonEmptyHostingBindingString,
  resourceKind: nonEmptyHostingBindingString.optional(),
  providerScope: retainedProviderScopeSchema,
}).passthrough();

const previousCacheSchema = z.object({
  provider: nonEmptyHostingBindingString,
  externalId: nonEmptyHostingBindingString,
  engine: z.literal('redis'),
  providerEngine: z.enum(['redis', 'valkey']),
  name: nonEmptyHostingBindingString,
  resourceKind: nonEmptyHostingBindingString.optional(),
  providerScope: retainedProviderScopeSchema,
}).passthrough();

export const hostingBindingsSchema = z.object({
  provider: nonEmptyHostingBindingString.optional(),
  projectId: nonEmptyHostingBindingString.optional(),
  environmentId: nonEmptyHostingBindingString.optional(),
  providerScope: retainedProviderScopeSchema.optional(),
  services: hostingServicesSchema.optional(),
  serviceCreateRecovery: serviceCreateRecoveryMapSchema.optional(),
  serviceInstanceCreates: serviceInstanceIntentsSchema.optional(),
  previousDatabase: previousDatabaseSchema.optional(),
  previousCache: previousCacheSchema.optional(),
  domainDns: z.object({
    dnsEngineRemoved: z.boolean().optional(),
    /** Fresh attachment awaiting its first DNS stage; this is not DNS ownership. */
    dnsStagePending: z.boolean().optional(),
    dnsSelection: dnsSpecSchema.optional(),
    name: z.string().optional(),
    proxied: z.boolean().optional(),
    recreateRevision: z.string().optional(),
    providerDomainId: z.string().optional(),
    /** This existing verified claim's non-traffic verification records are managed separately. */
    trafficOnlyDomainId: z.string().min(1).optional(),
    /** Create acknowledged, but this exact provider identity has not yet been observed. */
    creationAcknowledged: z.boolean().optional(),
    serviceName: z.string().optional(),
    serviceId: z.string().optional(),
    environmentId: z.string().optional(),
    zoneId: z.string().optional(),
    records: z.array(z.object({
      id: z.string(),
      name: z.string(),
      type: z.string(),
      target: z.string(),
    }).strict()).optional(),
  }).passthrough().optional(),
  maintenance: z.record(z.string(), z.unknown()).optional(),
}).passthrough().default({});

export type ParsedHostingBindings = z.infer<typeof hostingBindingsSchema>;

/**
 * Read an environment's platformBindings as HostingBindings-shaped data.
 * Missing legacy state is empty; malformed known keys throw so callers cannot
 * reinterpret a corrupt identity or recovery marker as permission to create.
 */
export function parseHostingBindings(
  environment: Pick<Environment, 'platformBindings'> | null | undefined
): ParsedHostingBindings {
  return hostingBindingsSchema.parse(environment?.platformBindings ?? {});
}

/** Existing repository source in one bound service environment. */
export interface NativeRepositoryTarget {
  projectId: string;
  environmentId: string;
  serviceId: string;
  repo: string;
  branch: string;
}

export interface ServiceAutoDeployUpdate extends NativeRepositoryTarget {
  enabled: boolean;
}

export interface NativeCommitReleaseRequest extends NativeRepositoryTarget {
  commitSha: string;
}

export interface NativeCommitReleaseResult {
  status: 'released' | 'failed' | 'unknown' | 'blocked';
  deploymentId?: string;
  message: string;
  url?: string;
}

/**
 * Interface for hosting platform adapters.
 * Hosting adapters handle deploying services to cloud platforms.
 */
export interface IHostingAdapter {
  readonly privateMigrationSourceInspection?: import('../plan/migration-version.contract.js').PrivateMigrationSourceInspection;
  readonly serviceInstances?: import('./service-instance.port.js').IServiceInstances;
  /** Read-only admission for an explicitly reviewed private database task. */
  readonly databaseInitialization?: import('./database-initialization-bootstrap.port.js').IDatabaseInitializationBootstrap;
  readonly serviceVolumes?: import('./service-volume.port.js').IServiceVolumes;
  readonly name: string;

  /** Platform capabilities */
  readonly capabilities: HostingCapabilities;

  /**
   * Connect to the hosting platform with credentials
   */
  connect(credentials: unknown): Promise<void>;

  /**
   * Verify the connection and credentials are valid
   */
  verify(): Promise<VerifyResult>;

  /**
   * Disconnect and clean up
   */
  disconnect?(): Promise<void>;

  /** Configure non-secret desired placement before observation or mutation. */
  configureTarget?(target: HostingTargetOptions): void | Promise<void>;

  /**
   * Ensure a project/app exists on the hosting platform.
   * Creates one if it doesn't exist, or verifies the existing one.
   * Returns the external project ID in receipt.data.projectId
   */
  ensureProject(projectName: string, environment: Environment): Promise<Receipt>;

  /**
   * Ensure a distinct provider environment exists inside an already-bound
   * provider project. This method must never create or replace the project.
   */
  ensureEnvironment?(environment: Environment): Promise<Receipt>;

  /**
   * Deploy a service to the hosting platform.
   * Includes setting environment variables and triggering the deployment.
   */
  deploy(
    service: Service,
    environment: Environment,
    envVars: Record<string, string>,
    options?: DeploymentMutationOptions
  ): Promise<DeployResult>;

  /**
   * Update environment variables for a deployed service.
   */
  setEnvVars(
    environment: Environment,
    service: Service,
    vars: Record<string, string>,
    options?: DeploymentMutationOptions
  ): Promise<Receipt>;

  /**
   * Delete only explicitly retired environment variable names. Omitted
   * variables are not deletions.
   */
  deleteEnvVars?(
    environment: Environment,
    service: Service,
    keys: string[]
  ): Promise<Receipt>;

  /**
   * Disconnect a provider-native repository source so pushes cannot bypass
   * manual promotion or a Hypervibe-owned CI deployment workflow.
   */
  disconnectDeploySource?(params: { serviceId: string; projectId?: string; environmentId?: string }): Promise<Receipt>;

  /** Change only this linked repository's push-deploy setting in this environment. */
  setServiceAutoDeploy?(request: ServiceAutoDeployUpdate): Promise<Receipt>;

  /** Return a blocking reason when the bound service cannot release this commit from its linked source. */
  verifyNativeCommitTarget?(request: NativeCommitReleaseRequest): Promise<string | undefined>;
  /** Dispatch once, save the acknowledged provider ID, then verify this exact deployment. */
  releaseNativeCommit?(
    request: NativeCommitReleaseRequest,
    onAccepted?: (deploymentId: string) => void | Promise<void>
  ): Promise<NativeCommitReleaseResult>;
  observeNativeCommitRelease?(request: NativeCommitReleaseRequest & { deploymentId: string }): Promise<NativeCommitReleaseResult>;

  /**
   * Get the current deployment status.
   */
  getDeployStatus?(
    environment: Environment,
    deploymentId: string
  ): Promise<{ status: string; url?: string; reason?: string }>;

  /**
   * Run a one-off command in a deployed service environment. Implementations
   * must wait for terminal completion and return status="completed" only
   * after a zero/successful exit.
   */
  runJob?(
    environment: Environment,
    service: Service,
    command: string,
    options?: EnvironmentTaskOptions
  ): Promise<JobResult>;

  /**
   * Delete a provider project/app that was created by Hypervibe.
   * Optional because not all hosting providers expose this operation.
   */
  deleteProject?(projectId: string): Promise<{ success: boolean; error?: string }>;

  /** Delete one provider-native environment without deleting its shared project. */
  deleteEnvironment?(
    projectId: string,
    environmentId: string
  ): Promise<{ success: boolean; error?: string; alreadyAbsent?: boolean }>;

  /** Delete one exact provider service target that was created by Hypervibe. */
  deleteService?(
    serviceId: string,
    target: HostingServiceDeleteScope,
    options: HostingServiceDeleteOptions
  ): Promise<{ success: boolean; error?: string; alreadyAbsent?: boolean }>;

  /**
   * Get connection URL for a database component.
   * Used when the hosting platform also provides databases.
   */
  getDatabaseUrl?(
    environment: Environment,
    componentType: string
  ): Promise<string | null>;

  /**
   * Get runtime logs for a service (for error monitoring).
   * Used by the auto-fix agent to detect and analyze errors.
   */
  getLogs?(
    environment: Environment,
    serviceName: string,
    options?: GetLogsOptions
  ): Promise<LogEntry[]>;

  /**
   * Read back live state for an environment (services, config, env var
   * hashes, databases). Implemented when capabilities.supportsObserve is true.
   */
  observe?(environment: Environment, context?: import('./observe.port.js').HostingObservationContext): Promise<import('./observe.port.js').ObservedState>;
}

/**
 * Options for fetching logs from a hosting platform.
 */
export interface GetLogsOptions {
  /** Maximum number of log entries to return */
  limit?: number;
  /** Only return logs after this timestamp */
  since?: Date;
  /** Only return errors/warnings */
  errorsOnly?: boolean;
}

/**
 * A normalized log entry from any hosting platform.
 */
export interface LogEntry {
  /** When the log was emitted */
  timestamp: Date;
  /** The log message content */
  message: string;
  /** Log severity level */
  severity: 'info' | 'warn' | 'error';
  /** Raw log line as returned by the platform */
  raw: string;
}
