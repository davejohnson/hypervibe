import type { z } from 'zod';
import type { LocalConnectResult, ConnectContext } from '../application/local-connect-page.js';
import type { PastePageSpec } from '../application/local-paste-page.js';
import type { ProviderCategory, ProviderIntegrationEvidence } from '../domain/registry/provider.registry.js';
import type { ConnectionGuidance } from '../domain/services/connection-guidance.js';
import type { CredentialRole } from '../domain/services/connection-roles.js';
import type { EnvironmentSpec, ServiceSpec } from '../domain/spec/spec.schema.js';

export const HYPERVIBE_PLUGIN_API_VERSION = 2 as const;
export const SUPPORTED_PLUGIN_API_VERSIONS = [1, 2] as const;
export type HypervibePluginApiVersion = (typeof SUPPORTED_PLUGIN_API_VERSIONS)[number];

/**
 * Runtime helpers passed to plugin factory functions so plugins share
 * Hypervibe's exact Zod instance and HTML helpers with zero runtime peer imports.
 */
export interface HypervibePluginSdk {
  z: typeof z;
  definePlugin: (plugin: HypervibePlugin) => HypervibePlugin;
  escapeHtml: (value: string) => string;
  contextRows: (context: ConnectContext) => Array<[string, string]>;
}

export type HypervibePluginExport = HypervibePlugin | ((sdk: HypervibePluginSdk) => HypervibePlugin);

export type PluginConnectionStatus = 'pending' | 'verified' | 'failed';

export interface PluginConnectionSummary {
  id: string;
  provider: string;
  scope: string | null;
  status: PluginConnectionStatus;
}

export type PluginDecryptedCredentials<T = Record<string, unknown>> =
  | { kind: 'ok'; credentials: T }
  | { kind: 'unreadable' };

export interface PluginEnvironmentInspection {
  hasSpec: boolean;
  exists: boolean;
  production?: boolean;
  availableEnvironments: string[];
}

export interface PluginProjectSummary {
  id: string;
  name: string;
  gitRemoteUrl?: string;
}

/**
 * Read-only runtime context exposed to read-only plugin operations (such as `hv_logs`).
 * Plugins run in-process with the local user's Node privileges; this context enforces
 * least-privilege API scoping for cooperative plugins, not an adversarial sandbox.
 */
export interface PluginReadContext {
  /** List only connections belonging to providers declared by this plugin. */
  listConnections(provider?: string): PluginConnectionSummary[];
  /** Decrypt only a connection belonging to a provider declared by this plugin. */
  decryptConnection<T = Record<string, unknown>>(connection: PluginConnectionSummary): PluginDecryptedCredentials<T>;
  /** Read-only project resolution. */
  resolveProject(projectRef?: string): PluginProjectSummary | null;
  /** Read-only environment lookup from the project's spec (for non-production guardrails, etc.). */
  inspectEnvironment(projectIdOrName: string, environmentName: string): PluginEnvironmentInspection;
  /** Build standard actionable connectionSetup error options for a plugin provider. */
  connectionSetupOptions(provider: string, context?: { project?: string; scope?: string }): Record<string, unknown>;
  /** Standard verification message when an existing plugin connection is not yet verified. */
  connectionVerificationMessage(connection: { provider: string; status: string; scope: string | null }): string;
  /** Recursively redact exact secret strings from any returned payload or error message. */
  redactExactValues<T>(value: T, secrets: Iterable<string>): T;
  /** Detect requesting coding agent display name for local browser pages. */
  requestingAgent(): string;
}

/**
 * Connection-capable runtime context exposed only to `hv_connections action="connect"`.
 */
export interface PluginConnectContext extends PluginReadContext {
  /** Persist encrypted credentials and mark verified only for a provider declared by this plugin. */
  saveVerifiedConnection(params: {
    provider: string;
    scope?: string;
    credentials: Record<string, unknown>;
    credentialsSource?: string;
  }): Promise<{ ok: true; id: string } | { ok: false; error: string }>;
  /**
   * Open Hypervibe's local 127.0.0.1 browser paste page for collecting plugin credentials privately.
   * The host derives an isolated cache key per plugin, provider, and scope.
   */
  servePastePage(params: {
    provider: string;
    scope: string;
    context?: Partial<ConnectContext>;
    requiredCredentialKeys?: string[];
    spec: PastePageSpec;
    accept: (value: string, extraValue?: string) => Promise<{ ok: true; message: string; scope?: string } | { ok: false; error: string }>;
    waitMs?: number;
    openBrowser?: (url: string) => void;
  }): Promise<LocalConnectResult>;
}

/** @deprecated Prefer PluginReadContext or PluginConnectContext. */
export type PluginRuntimeContext = PluginConnectContext;

export type PluginConnectResult = LocalConnectResult & {
  connectedHint?: string;
  connectedNext?: string[];
};

export type PluginConnectionGuidance = ConnectionGuidance extends infer T
  ? Omit<T, 'provider'>
  : never;

export interface HypervibePluginProvider {
  name: string;
  displayName: string;
  category: ProviderCategory;
  credentialsSchema: z.ZodTypeAny;
  defaultScalarKey?: string;
  maturity?: Record<string, ProviderIntegrationEvidence>;
  factory: (credentials: unknown) => unknown;
  guidance: PluginConnectionGuidance;
  roles?: CredentialRole[];
  /** Optional local browser connect flow triggered by `hv_connections provider="<name>" action="connect"`. */
  connect?: (
    ctx: PluginConnectContext,
    params: {
      scope?: string;
      context?: Partial<ConnectContext>;
      waitMs?: number;
      openBrowser?: (url: string) => void;
    }
  ) => Promise<PluginConnectResult>;
}

export type PluginLogSourceOutcome =
  | {
    success: true;
    data: Record<string, unknown>;
    hint?: string;
    warnings?: string[];
  }
  | {
    success: false;
    code: 'VALIDATION' | 'MISSING_CONNECTION' | 'PROVIDER_ERROR';
    error: string;
    options?: Record<string, unknown>;
  };

export interface HypervibePluginLogSource {
  /** Unique hv_logs `source` value (must not collide with built-in sources). */
  name: string;
  /** Short one-sentence summary appended to hv_logs description when loaded. */
  description: string;
  /** Optional extra Zod input fields accepted by hv_logs only for this source. */
  options?: Record<string, z.ZodTypeAny>;
  read: (
    ctx: PluginReadContext,
    input: {
      project?: string;
      env?: string;
      since?: string;
      until?: string;
      limit?: number;
      options: Record<string, unknown>;
    }
  ) => Promise<PluginLogSourceOutcome>;
}

export type PluginHostingProvider = 'cloudrun' | 'aws' | 'azure' | 'railway';

export interface PluginServiceExtensionValidationContext {
  environmentName: string;
  environmentSpec: EnvironmentSpec;
  serviceName: string;
  serviceSpec: ServiceSpec;
  config: unknown;
}

export interface PluginServiceExtensionValidationIssue {
  /** Optional relative path beneath `extensions.<name>` or absolute service field path. */
  path?: string;
  message: string;
  hint?: string;
}

export interface PluginGcpCloudRunStartupProbePatch {
  initialDelaySeconds?: number;
  periodSeconds?: number;
  timeoutSeconds?: number;
  failureThreshold?: number;
}

export interface PluginGcpCloudRunInvokerMember {
  /** Deterministic identifier suffix (alphanumeric/underscore, max 32 chars). */
  key: string;
  /** Specific IAM principal (serviceAccount:, user:, or group: — never allUsers). */
  member: string;
  /** Human-readable label surfaced in plan review. */
  displayName: string;
}

/**
 * Pure, allowlisted OpenTofu resource additions a plugin service extension may
 * contribute to a Cloud Run v2 web service. Hypervibe core validates every field,
 * compiles the OpenTofu JSON, enforces approvals, and executes OpenTofu itself.
 */
export interface PluginGcpCloudRunServicePatch {
  template?: {
    node_selector?: Array<{ accelerator: string }>;
    gpu_zonal_redundancy_disabled?: boolean;
    timeout?: string;
  };
  container?: {
    /** Extra non-CPU/memory resource limits, e.g. `{ 'nvidia.com/gpu': '1' }`. */
    resourceLimits?: Record<string, string>;
    cpuIdle?: boolean;
    startupProbe?: PluginGcpCloudRunStartupProbePatch;
  };
  /** Additional private `roles/run.invoker` IAM bindings mapped with `requiresConfirm: true`. */
  invokerMembers?: PluginGcpCloudRunInvokerMember[];
  /** Additional billable cost attribute paths tracked on the Cloud Run service resource. */
  costAttributes?: string[];
}

export interface PluginGcpCloudRunBuildContext {
  projectId: string;
  region: string;
  serviceKey: string;
  logicalName: string;
  resourceName: string;
  workload: 'web' | 'worker' | 'job';
  public: boolean;
  cpu?: string;
  memory?: string;
  minInstances?: number;
  maxInstances?: number;
  concurrency?: number;
  alwaysOn?: boolean;
  healthCheckPath?: string;
  config: unknown;
}

export interface PluginServiceCostLine {
  item: string;
  estimate: string;
  fixedMonthlyUsd?: number;
  sharedMonthlyUsd?: number;
}

export interface PluginServiceCostContribution {
  /** When true, replaces Hypervibe's default CPU-only compute cost line for this service. */
  replacesDefaultCompute?: boolean;
  lines: PluginServiceCostLine[];
}

/**
 * Declarative service extension contributed by an apiVersion 2 Hypervibe plugin.
 * Declared under `environments.<env>.services.<service>.extensions["<name>"]`.
 */
export interface HypervibePluginServiceExtension {
  /** Unique extension key (lowercase alphanumeric and hyphens, e.g. "gcp-gpu"). */
  name: string;
  /** Short description shown in diagnostics and help. */
  description: string;
  /** Recommended npm package name shown if a repository declares this extension without installing it. */
  packageName?: string;
  /** Hosting providers where this extension is valid. */
  hostingProviders: readonly PluginHostingProvider[];
  /** Zod schema validating the config object under `extensions[name]`. */
  configSchema: z.ZodTypeAny;
  /** Pure cross-field validation against the enclosing service and environment spec. */
  validateService?: (ctx: PluginServiceExtensionValidationContext) => PluginServiceExtensionValidationIssue[];
  /** Pure OpenTofu patch builder for GCP Cloud Run v2 services. */
  gcpCloudRun?: (ctx: PluginGcpCloudRunBuildContext) => PluginGcpCloudRunServicePatch;
  /** Optional monthly cost model contribution shown in hv_plan cost review. */
  estimateMonthlyCost?: (ctx: {
    environmentName?: string;
    environmentSpec: EnvironmentSpec;
    serviceName: string;
    serviceSpec: ServiceSpec;
    config: unknown;
  }) => PluginServiceCostContribution;
}

export interface HypervibePlugin {
  apiVersion: HypervibePluginApiVersion;
  name: string;
  version: string;
  description: string;
  providers?: HypervibePluginProvider[];
  logSources?: HypervibePluginLogSource[];
  /** Declarative service extensions (requires apiVersion 2). */
  serviceExtensions?: HypervibePluginServiceExtension[];
  /** Short operating guidance appended to hypervibe://guidance only when this plugin is loaded. */
  skill?: string;
}

/** Type-safe identity helper for authoring Hypervibe plugins. */
export function definePlugin(plugin: HypervibePlugin): HypervibePlugin {
  return plugin;
}
