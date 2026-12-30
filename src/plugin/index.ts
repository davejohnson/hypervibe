export {
  HYPERVIBE_PLUGIN_API_VERSION,
  SUPPORTED_PLUGIN_API_VERSIONS,
  definePlugin,
  type HypervibePlugin,
  type HypervibePluginApiVersion,
  type HypervibePluginCloudflareIntegration,
  type HypervibePluginCommand,
  type HypervibePluginExport,
  type HypervibePluginIosIntegration,
  type HypervibePluginLogSource,
  type HypervibePluginProvider,
  type HypervibePluginSdk,
  type HypervibePluginSecretManager,
  type HypervibePluginSendGridIntegration,
  type HypervibePluginServiceExtension,
  type HypervibePluginStripeIntegration,
  type PluginCommandContext,
  type PluginConnectContext,
  type PluginConnectResult,
  type PluginConnectionGuidance,
  type PluginConnectionResolution,
  type PluginConnectionStatus,
  type PluginConnectionSummary,
  type PluginDecryptedCredentials,
  type PluginEnvironmentInspection,
  type PluginGcpCloudRunBuildContext,
  type PluginGcpCloudRunInvokerMember,
  type PluginGcpCloudRunServicePatch,
  type PluginGcpCloudRunStartupProbePatch,
  type PluginHostingProvider,
  type PluginIosApplyContext,
  type PluginIosPlanContext,
  type PluginLogSourceOutcome,
  type PluginProjectSummary,
  type PluginReadContext,
  type PluginRuntimeContext,
  type PluginServiceCostContribution,
  type PluginServiceCostLine,
  type PluginServiceExtensionValidationContext,
  type PluginServiceExtensionValidationIssue,
  type PluginVerifiedConnectionResolution,
} from './types.js';

export {
  BUILTIN_RESERVED_COMMANDS,
  BUILTIN_RESERVED_CONNECTION_PROVIDERS,
  RESERVED_APPSTORE_COMMANDS,
  RESERVED_CLI_ROOTS,
  ensurePluginActive,
  getPluginCommand,
  getPluginCommands,
  getPluginConnectHandler,
  getPluginLogSource,
  getPluginLogSources,
  getPluginServiceExtension,
  getPluginServiceExtensions,
  getRegisteredPlugin,
  listPluginFailures,
  listPlugins,
  pluginGuidanceSection,
  recommendedPluginPackageForExtension,
  registerPlugin,
  resetPlugins,
  toSharedOptionalLogOption,
  unregisterPlugin,
} from './registry.js';

export {
  PLUGIN_SDK,
  getPluginInventory,
  installPlugin,
  isConfiguredPluginEnabled,
  isLocalPathSpecifier,
  loadConfiguredPlugins,
  managedPluginInstallsDir,
  npmInvocationForPlatform,
  pluginsConfigPath,
  readPluginConfig,
  removePlugin,
  type PluginConfigEntry,
  type PluginConfigFile,
} from './loader.js';

export {
  createPluginCommandContext,
  createPluginConnectContext,
  createPluginIosApplyContext,
  createPluginIosPlanContext,
  createPluginReadContext,
  createStandalonePluginReadContext,
} from './runtime-context.js';
export { escapeHtml } from '../application/local-paste-page.js';
export { contextRows, type ConnectContext } from '../presentation/local-page-shell.js';
export type {
  FailureCategory,
  FailureDiagnostic,
  NetworkCauseCode,
} from '../domain/errors/failure-diagnostic.js';
export type {
  DnsObservation,
  DnsObservedRecord,
  DnsRecord,
  DnsRecordType,
  DnsZoneIdentity,
  DnsZoneObservation,
  IDnsProvider,
} from '../domain/ports/dns.port.js';
export type { EngineProviderRequirement } from '../domain/ports/infrastructure-engine.port.js';
export type {
  IEdgeMaintenanceAdapter,
  IEdgeTrafficAdapter,
  MaintenanceEdgeBinding,
  MaintenanceEdgeObservation,
  TrafficEdgeBinding,
  TrafficEdgeTarget,
} from '../domain/ports/maintenance.port.js';
export type { Receipt } from '../domain/ports/provider.port.js';
export type {
  CloudflareDnsObservationTransport,
  CloudflareDomainRedirectsTransport,
  CloudflareEdgeTransport,
  CloudflareEmailRoutingTransport,
  CloudflareRegistrarTransport,
  CloudflareTurnstileTransport,
  CloudflareWebDomainPostureResult,
} from '../domain/registry/cloudflare-integration.registry.js';
export type {
  ProviderInspectionRequest,
  ProviderIntegrationEvidence,
} from '../domain/registry/provider.registry.js';
export type { CredentialRole } from '../domain/services/connection-roles.js';
export type {
  SendGridClientResolution,
  SendGridTransport,
} from '../domain/registry/sendgrid-integration.registry.js';
export type {
  CreateSendGridVerifiedSenderInput,
  SendGridDnsRecord,
  SendGridDnsRecords,
  SendGridDomainAuthentication,
  SendGridEmailLogEvent,
  SendGridEmailLogMessage,
  SendGridEmailLogs,
  SendGridEmailLogsInput,
  SendGridEmailLogStatus,
  SendGridEventWebhookSettings,
  SendGridInboundParseWebhook,
  SendGridInboundSecurityPolicy,
  SendGridLogsErrorCategory,
  SendGridLogsValidation,
  SendGridPermissionAudit,
  SendGridScopeCapability,
  SendGridSenderIdentityEvidence,
  SendGridTraceLink,
  SendGridTraceReceipt,
  SendGridValidationResult,
  SendGridVerifiedSender,
} from '../domain/plan/sendgrid-plugin.contract.js';
export type {
  ISecretManagerAdapter,
  ResolvedSecret,
  SecretListItem,
  SecretManagerVerifyResult,
} from '../domain/ports/secretmanager.port.js';
export type {
  StripeClientOptions,
  StripeClientResolution,
  StripeTransport,
} from '../domain/registry/stripe-integration.registry.js';
export type {
  StripeMode,
  StripePrice,
  StripeProduct,
  StripeRuntimeCredentials,
  StripeWebhookCredentialEvidence,
  StripeWebhookEndpoint,
} from '../domain/plan/stripe-plugin.contract.js';
export type { CloudflareTurnstileWidget } from '../domain/spec/turnstile.js';
