/**
 * Cloud-neutral contract between Hypervibe's plan/apply lifecycle and a
 * declarative infrastructure engine (currently OpenTofu).
 *
 * Hypervibe keeps the decisions: desired spec, approvals, secret ownership,
 * redaction and operation history. The engine computes and executes resource
 * changes for the capabilities a provider has assigned to it. Each cloud
 * supplies its own configuration, authentication and resource mapping through
 * an {@link InfrastructureEngineBackend}; nothing in this file may depend on a
 * specific cloud.
 */
import type { FailureDiagnostic } from '../errors/failure-diagnostic.js';
import type { PlanAction, PlanActionType, PlanResourceKind } from '../plan/plan.types.js';
import type { ProviderLifecycleCapability } from '../registry/provider.registry.js';

/**
 * Durable identity of one engine state. Derived from Hypervibe identities,
 * never from temporary directories or Git branches, so that losing a working
 * directory cannot orphan or recreate resources.
 */
export interface EngineStateIdentity {
  provider: string;
  projectId: string;
  environmentId: string;
  /**
   * State partition. `environment` holds only environment-owned resources;
   * project-wide identities, billing, shared IAM and bootstrap resources must
   * live in a separately owned partition and never in several environments.
   */
  partition: 'environment' | 'project-shared';
}

export type EngineRetirementScope =
  | { provider: 'aws'; accountId: string; region: string; prefix: string }
  | { provider: 'azure'; subscriptionId: string; resourceGroup: string; prefix: string };

export interface AppliedEngineDeclaration {
  address: string;
  planId: string;
  configurationDigest: string;
  actionId: string;
  kind: PlanResourceKind;
  name: string;
}

export function engineStateKey(identity: EngineStateIdentity): string {
  for (const part of [identity.provider, identity.projectId, identity.environmentId]) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(part)) {
      throw new Error('Engine state identity contains an unsupported character; refusing to derive a state path.');
    }
  }
  return [identity.provider, identity.projectId, identity.environmentId, identity.partition].join('/');
}

/** Engine actions as reported by the engine's machine-readable plan. */
/** `import` adopts an existing provider resource into engine state without creating it. */
export type EngineChangeAction = 'create' | 'update' | 'replace' | 'delete' | 'noop' | 'read' | 'import';

export interface EngineResourceChange {
  /** Engine address, e.g. `google_cloud_run_v2_service.web`. */
  address: string;
  /** Engine resource type, e.g. `google_cloud_run_v2_service`. */
  type: string;
  action: EngineChangeAction;
  /** OpenTofu will update the live resource along with importing it into state. */
  updateOnImport?: true;
  /** Validated generated PostgreSQL copy name for a reviewed removal. */
  previousRecoveryCopy?: string;
  /** Top-level attribute paths whose planned values differ (never values). */
  changedAttributes: string[];
  /** Changed/unknown leaf paths for precise approval checks. Numeric steps index lists; an unknown ancestor covers all its descendants. Never includes values. */
  changedAttributePaths: Array<Array<string | number>>;
  /** True when the engine marked any planned attribute as sensitive. */
  hasSensitiveValues: boolean;
  access?: import('../plan/plan.types.js').PlanFieldDiff[];
  /** True when this change may widen who can reach or read something. It then needs its own approval. */
  accessNeedsApproval?: boolean;
}

/** Hypervibe meaning of one engine resource address. */
export interface EngineResourceMapping {
  actionId: string;
  kind: PlanResourceKind;
  name: string;
  /** Data-bearing resources require explicit confirmation before delete/replace. */
  dataBearing?: boolean;
  /** Creating or replacing this resource can charge the provider account. */
  billable?: boolean;
  /** Dot-separated cost attribute paths; `*` matches a list element (for example `settings.*.tier`). Changed or unknown paths require exact confirmation. */
  costAttributes?: readonly string[];
  /** Permission/trust changes require review even when they have no usage charge. */
  requiresConfirm?: boolean;
}

/** Private generated configuration. Provider verification values may be sensitive; never export the raw document. */
export interface EngineConfiguration {
  /** Relative file name -> JSON-serializable configuration document. */
  files: Record<string, unknown>;
  /** Every engine address this configuration may legitimately change. */
  resources: Record<string, EngineResourceMapping>;
  /** Existing provider resources to adopt into state: engine address -> provider import id. */
  imports?: Record<string, string>;
}

/** Process environment for the engine plus the exact secret values to redact. */
/** Runtime-only, resolved from the approved project store and this operator's cloud connection. */
export interface ProjectEngineState {
  lineage?: string;
  backend: Record<string, Record<string, string | boolean | string[]>>;
  /** OpenTofu's encryption configuration. A production backend uses a native cloud key. */
  encryption: string;
}

export interface EngineAuthentication {
  /** Supply separate credentials for the remote state and the workload provider in this process only. */
  projectSession?: (backend: ProjectEngineState['backend'], configuration: EngineConfiguration) =>
    { env: Record<string, string>; configuration: EngineConfiguration };
  afterProjectStateWrite?: (identity: EngineStateIdentity, lineage: string) => void;
  projectState?: (identity: EngineStateIdentity) => ProjectEngineState | undefined;
  env: Record<string, string>;
  /** Exact secret values that must be scrubbed from every engine output. */
  redact: string[];
}

export interface EngineProviderRequirement {
  /** Registry source, e.g. `hashicorp/google`. */
  source: string;
  /** Exact pinned version; ranges are rejected so deployments never upgrade silently. */
  version: string;
  /** Exact `h1:`/`zh:` hashes written into the dependency lock file for every supported platform. */
  lockHashes: string[];
}

/**
 * Provider-owned half of the engine integration. One backend per cloud;
 * shared runner, state, encryption, approval and receipt handling stay generic.
 */
export interface InfrastructureEngineBackend<TInput = unknown> {
  provider: string;
  engine: 'opentofu';
  /** Lifecycle capabilities whose resource changes this backend owns. */
  capabilities: readonly ProviderLifecycleCapability[];
  providerRequirements: Record<string, EngineProviderRequirement>;
  /** Pure function of approved, non-secret inputs. */
  buildConfiguration(input: TInput): EngineConfiguration;
  /** Read-only configuration proving identity and target scope. */
  buildAuthenticationProbe(input: { projectId: string }): EngineConfiguration;
}

export interface EngineActionSegment {
  /** Stable id shared by every PlanAction executed by one saved engine plan. */
  id: string;
  engine: 'opentofu';
  /** sha256 of the encrypted saved-plan artifact reviewed with this plan. */
  planDigest: string;
  /** sha256 of the generated configuration files. */
  configurationDigest: string;
  /** Binds a saved plan to the exact project backend and key. Absent on local-state plans. */
  projectStateDigest?: string;
  engineVersion: string;
  providerVersions: Record<string, string>;
  /** Engine addresses this PlanAction authorizes. */
  addresses: string[];
  /** Per-address engine operation for every address in `addresses`. */
  operations?: Record<string, EngineChangeAction>;
  /** Imported addresses whose settings are also updated in the same plan. */
  updatedOnImport?: string[];
}

export function engineSegmentOf(action: Pick<PlanAction, 'metadata'>): EngineActionSegment | undefined {
  const raw = action.metadata?.engineSegment;
  if (!raw || typeof raw !== 'object') return undefined;
  const segment = raw as Partial<EngineActionSegment>;
  if (
    typeof segment.id !== 'string'
    || segment.engine !== 'opentofu'
    || typeof segment.planDigest !== 'string'
    || !Array.isArray(segment.addresses)
  ) {
    return undefined;
  }
  return raw as EngineActionSegment;
}

/** Per-address outcome of executing a saved engine plan. */
export type EngineAddressOutcome = 'succeeded' | 'failed' | 'unknown' | 'not_started';

export interface EngineSegmentResult {
  outcomes: Record<string, EngineAddressOutcome>;
  /** Sanitized diagnostics; never contains supplied secret values. */
  diagnostics: string[];
  /** Bounded, redacted segment-level structured failure diagnostics (optional for legacy results). */
  structuredDiagnostics?: FailureDiagnostic[];
  /** Bounded, redacted per-address structured failure diagnostics keyed by engine resource address. */
  addressDiagnostics?: Record<string, FailureDiagnostic[]>;
}

export const ENGINE_ACTION_TYPE: Record<Exclude<EngineChangeAction, 'read'>, PlanActionType> = {
  create: 'create',
  update: 'update',
  replace: 'replace',
  delete: 'destroy',
  noop: 'noop',
  import: 'update',
};

/** The outcome of releasing code to one service: released, failed, or unknown and safe to check again. */
export interface EngineReleaseResult {
  service: string;
  kind?: 'release-command';
  logs?: { command: 'hv_logs'; arguments: { project: string; env: string; source: 'release-command'; execution: string } };
  status: 'released' | 'failed' | 'unknown';
  imageUri?: string;
  /** Seen on the provider's final workload read. Names alone cannot identify a restored target. */
  resourceUid?: string;
  resourceCreatedAt?: string;
  releaseIdentity?: { serviceId: string; createdAt: string; configuration: string };
  /** A recovery operation verified that the target image and command already served before any update. */
  alreadyServing?: boolean;
  /** Exact registered ECS revision, retained for current-release observations. */
  taskDefinitionArn?: string;
  url?: string;
  health?: { status: number; path: string };
  message: string;
  buildLogsUrl?: string;
  buildId?: string;
}
