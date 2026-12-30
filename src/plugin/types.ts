import type { z } from 'zod';
import type { AppStoreSubmitInput } from '../application/appstore-submit.js';
import type { LocalConnectResult, ConnectContext } from '../application/local-connect-page.js';
import type { PastePageSpec } from '../application/local-paste-page.js';
import type { CommandEnvelope, ErrorCode } from '../application/results.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import type { Project } from '../domain/entities/project.entity.js';
import type { PlanAction } from '../domain/plan/plan.types.js';
import type {
  CloudflareDnsObservationTransport,
  CloudflareDomainRedirectsTransport,
  CloudflareEdgeTransport,
  CloudflareEmailRoutingTransport,
  CloudflareRegistrarTransport,
  CloudflareTurnstileTransport,
  CloudflareWebDomainPostureResult,
} from '../domain/registry/cloudflare-integration.registry.js';
import type { SendGridClientResolution, SendGridTransport } from '../domain/registry/sendgrid-integration.registry.js';
import type { StripeClientOptions, StripeClientResolution } from '../domain/registry/stripe-integration.registry.js';
import type { AppStoreSubmissionClient } from '../domain/registry/ios-integration.registry.js';
import type { EngineProviderRequirement } from '../domain/ports/infrastructure-engine.port.js';
import type { ISecretManagerAdapter } from '../domain/ports/secretmanager.port.js';
import type {
  ProviderCapabilityMaturity,
  ProviderCategory,
  ProviderInspectionCapability,
  ProviderIntegrationEvidence,
  ProviderMetadata,
} from '../domain/registry/provider.registry.js';
import type { ConnectionGuidance } from '../domain/services/connection-guidance.js';
import type { CredentialRole } from '../domain/services/connection-roles.js';
import type { EnvironmentSpec, ServiceSpec } from '../domain/spec/spec.schema.js';

export const HYPERVIBE_PLUGIN_API_VERSION = 4 as const;
export const SUPPORTED_PLUGIN_API_VERSIONS = [1, 2, 3, 4] as const;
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
  dnsZoneScopeForDomain?: (domain: string) => string;
  connectionSetupUrl?: (
    template: string,
    options?: { project?: string; scope?: string; accountId?: string; zoneId?: string }
  ) => string;
  /** Shared host-owned secret pattern redactor so plugins never duplicate secret regexes. */
  redactSensitiveString?: (value: string) => string;
  /** Shared host-owned exact-value redactor for scrubbing live credentials from messages/payloads. */
  redactExactValues?: <T>(value: T, secrets: Iterable<string>) => T;
  /** Current workspace directory (respects MCP workspace roots when active). */
  primaryWorkspaceDirectory?: () => string;
  /** Shared `.env` file parser for secret-manager and local-credential plugins. */
  parseEnvFile?: (filePath: string) => Record<string, string>;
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

export type PluginVerifiedConnectionResolution<T = Record<string, unknown>> =
  | { kind: 'ok'; credentials: T; connection: PluginConnectionSummary }
  | { kind: 'missing'; error: string }
  | { kind: 'unverified'; error: string; connection: PluginConnectionSummary }
  | { kind: 'unreadable'; error: string; connection: PluginConnectionSummary };

export type PluginConnectionResolution<T = Record<string, unknown>> =
  | { kind: 'ok'; credentials: T; connection: PluginConnectionSummary; onCredentialRejected: () => boolean }
  | { kind: 'missing'; error: string }
  | { kind: 'unverified'; error: string; connection: PluginConnectionSummary }
  | { kind: 'unreadable'; error: string; connection: PluginConnectionSummary };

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
  /** Host-owned preferred verified connection resolver (scope-aware, verified-only). */
  resolveVerifiedConnection<T = Record<string, unknown>>(
    provider: string,
    scopeHint?: string
  ): PluginVerifiedConnectionResolution<T>;
  /**
   * Host-owned connection resolver with exact case-preserving scope matching, optional
   * multi-hint fallback, optional verifiedOnly filtering, decryption, and credential-rejection
   * callback so plugins never re-implement connection lookup or scope ranking.
   */
  resolveConnection<T = Record<string, unknown>>(
    provider: string,
    options?: { scope?: string; scopeHints?: string[]; verifiedOnly?: boolean; exactScope?: boolean }
  ): PluginConnectionResolution<T>;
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
    /** Optional additional live verification run after snapshotting the existing connection and before atomic commit. */
    verifyExtra?: () => Promise<{ ok: true } | { ok: false; error: string }>;
  }): Promise<{ ok: true; id: string; warning?: string } | { ok: false; error: string; conflict?: true }>;
  /**
   * Open Hypervibe's local 127.0.0.1 browser paste page for collecting plugin credentials privately.
   * The host derives an isolated cache key per plugin, provider, and scope.
   */
  servePastePage(params: {
    provider: string;
    scope: string;
    setupScope?: string;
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
  /** Optional explicit local env mappings (API v4+); every envKey must be excluded from app deploy env files. */
  localEnvInputs?: NonNullable<ProviderMetadata['credentials']>['localEnvInputs'];
  /** Optional hosted monitoring credential metadata (API v4+). */
  hostedMonitoring?: NonNullable<ProviderMetadata['credentials']>['hostedMonitoring'];
  /** Optional DNS/provider lifecycle metadata (API v4+). */
  lifecycle?: ProviderMetadata['lifecycle'];
  /** Optional DNS lifecycle maturity status (API v4+). */
  dnsMaturity?: ProviderCapabilityMaturity;
  /** Optional bounded `hv_inspect` selector contract and read-only inspector (API v4+). */
  inspection?: ProviderInspectionCapability;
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

export interface PluginCommandContext extends PluginReadContext {
  commandSuccess(data: unknown, options?: { hint?: string; next?: string[]; warnings?: string[] }): CommandEnvelope;
  commandError(code: ErrorCode, message: string, options?: { details?: unknown; hint?: string; next?: string[]; warnings?: string[] }): CommandEnvelope;
  throwError(code: ErrorCode, message: string, options?: { details?: unknown; hint?: string; next?: string[]; warnings?: string[] }): never;
  describeError(error: unknown): string;
  ignoredOptionWarnings(commandId: string, selectedMode: string, options: Record<string, unknown>): string[] | undefined;
  /** Available only to the registered App Store Connect plugin so core owns submission verification and confirmation. */
  submitAppStoreRelease?: (input: AppStoreSubmitInput) => Promise<CommandEnvelope>;
}

export interface HypervibePluginCommand {
  /** Stable command ID (must match /^hv_[a-z][a-z0-9_]{1,47}$/ and must not collide with built-ins). */
  name: string;
  description: string;
  /** Optional formatted heading shown in CLI/MCP text output (e.g. "APP STORE STATUS"). */
  presentationLabel?: string;
  /** Explicit access classification; required so read-only vs mutating commands are never inferred. */
  access: 'read' | 'write';
  /** Zod input fields created with sdk.z. Confirmation fields must be plain optional booleans. */
  inputShape: Record<string, z.ZodTypeAny>;
  execute: (
    ctx: PluginCommandContext,
    args: Record<string, unknown>
  ) => Promise<CommandEnvelope> | CommandEnvelope;
}

/** Read-only iOS binding context bound by core to the single target environment during hv_plan. */
export interface PluginIosPlanContext extends PluginReadContext {
  readIosBindings(): Record<string, unknown>;
}

/** Writable iOS binding context bound by core to the single resolved target environment during hv_apply. */
export interface PluginIosApplyContext extends PluginIosPlanContext {
  mergeIosBindings(patch: (current: Record<string, unknown>) => Record<string, unknown>): void;
}

export interface HypervibePluginIosIntegration {
  provider: 'appstoreconnect';
  packageName?: string;
  plan(
    ctx: PluginIosPlanContext,
    params: { project: Project; environmentSpec: EnvironmentSpec; environment: Environment | null }
  ): Promise<{ actions: PlanAction[]; warnings: string[] }>;
  applyAction(
    ctx: PluginIosApplyContext,
    params: { project: Project; envName: string; environmentSpec: EnvironmentSpec; action: PlanAction }
  ): Promise<{ success: boolean; status?: 'pending' | 'blocked'; message: string; error?: string; data?: Record<string, unknown> }>;
  ciSecrets(
    ctx: PluginReadContext,
    params: { environmentSpec: EnvironmentSpec }
  ): { secrets: Array<{ name: string; value: string }>; error?: string };
  submissionClient(
    ctx: PluginReadContext,
    scopeHint?: string
  ): { client: AppStoreSubmissionClient } | { error: string; connectionMissing?: true };
}

/**
 * Narrow Cloudflare transport integration (Plugin API v4).
 * Core keeps all planners/executors, billable Registrar purchase safeguards,
 * OpenTofu execution, and the authoritative `cloudflare/cloudflare` 5.19.1 lock pin.
 */
export interface HypervibePluginCloudflareIntegration {
  provider: 'cloudflare';
  packageName?: string;
  /** Must match the host-owned authoritative cloudflare/cloudflare 5.19.1 lock pin when supplied. */
  providerPin?: EngineProviderRequirement;
  registrar?: (
    ctx: PluginReadContext,
    scopeHint?: string
  ) =>
    | { transport: CloudflareRegistrarTransport }
    | { error: string; connectionMissing?: true; unreadable?: true }
    | Promise<
      | { transport: CloudflareRegistrarTransport }
      | { error: string; connectionMissing?: true; unreadable?: true }
    >;
  edge?: (
    ctx: PluginReadContext,
    scopeHint?: string
  ) =>
    | { transport: CloudflareEdgeTransport; scope: string | null }
    | { error: string; connectionMissing?: true; unreadable?: true }
    | Promise<
      | { transport: CloudflareEdgeTransport; scope: string | null }
      | { error: string; connectionMissing?: true; unreadable?: true }
    >;
  dnsObservation?: CloudflareDnsObservationTransport;
  turnstile?: CloudflareTurnstileTransport;
  emailRouting?: CloudflareEmailRoutingTransport;
  domainRedirects?: CloudflareDomainRedirectsTransport;
  observeWebDomainPosture?: (
    ctx: PluginReadContext,
    params: {
      hostname: string;
      connectionScope?: string;
      zoneScope?: { zoneId: string; zoneName?: string; accountId?: string };
    }
  ) => Promise<CloudflareWebDomainPostureResult | { error: string; diagnostic?: import('../domain/errors/failure-diagnostic.js').FailureDiagnostic } | undefined>;
}

/**
 * Narrow SendGrid API/email-logs transport integration (Plugin API v4).
 * Core keeps email planners, signing/DNS verification policies, and apply orchestration.
 */
export interface HypervibePluginSendGridIntegration {
  provider: 'sendgrid';
  packageName?: string;
  client: (
    ctx: PluginReadContext,
    scopeHints?: string[],
    options?: { verifiedOnly?: boolean }
  ) => SendGridClientResolution | Promise<SendGridClientResolution>;
  clientForApiKey: (apiKey: string) => SendGridTransport;
}

/**
 * Generic secret manager contributed by an opt-in plugin (Plugin API v4+).
 * Registers in `secretManagerRegistry`, enables `<name>://...` references in
 * `parseSecretRef`, and revokes automatically when the plugin is removed.
 */
export interface HypervibePluginSecretManager {
  name: string;
  displayName: string;
  credentialsSchema: z.ZodTypeAny;
  defaultScalarKey?: string;
  supportsNativeCliAuth?: boolean;
  factory: (credentials: unknown) => ISecretManagerAdapter;
  guidance: PluginConnectionGuidance;
}

/**
 * Narrow Stripe API/catalog/webhook transport integration (Plugin API v4).
 * Core retains all catalog/webhook planning, fingerprinting, idempotency keys,
 * and reconciliation policy while delegating Stripe API calls to the plugin.
 */
export interface HypervibePluginStripeIntegration {
  provider: 'stripe';
  client: (
    ctx: PluginReadContext,
    environment?: string,
    options?: Omit<StripeClientOptions, 'purpose'>
  ) => StripeClientResolution | Promise<StripeClientResolution>;
}

export interface HypervibePlugin {
  apiVersion: HypervibePluginApiVersion;
  name: string;
  version: string;
  description: string;
  providers?: HypervibePluginProvider[];
  /** Generic secret managers contributed by this plugin (requires apiVersion 4+). */
  secretManagers?: HypervibePluginSecretManager[];
  logSources?: HypervibePluginLogSource[];
  /** Declarative service extensions (requires apiVersion 2+). */
  serviceExtensions?: HypervibePluginServiceExtension[];
  /** Opt-in MCP and CLI commands contributed by the plugin (requires apiVersion 3+). */
  commands?: HypervibePluginCommand[];
  /** Narrow App Store Connect iOS lifecycle and submission adapter (requires apiVersion 3+). */
  iosIntegration?: HypervibePluginIosIntegration;
  /** Narrow Cloudflare API/observation/Registrar transport (requires apiVersion 4+). */
  cloudflareIntegration?: HypervibePluginCloudflareIntegration;
  /** Narrow SendGrid API and Email Logs transport (requires apiVersion 4+). */
  sendgridIntegration?: HypervibePluginSendGridIntegration;
  /** Narrow Stripe API/catalog/webhook transport (requires apiVersion 4+). */
  stripeIntegration?: HypervibePluginStripeIntegration;
  /** Short operating guidance appended to hypervibe://guidance only when this plugin is loaded. */
  skill?: string;
}

/** Type-safe identity helper for authoring Hypervibe plugins. */
export function definePlugin(plugin: HypervibePlugin): HypervibePlugin {
  return plugin;
}
