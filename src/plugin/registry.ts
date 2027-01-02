import { z } from 'zod';
import {
  assertAuthoritativeCloudflareProviderPin,
  createPluginInactiveError,
} from '../domain/plan/cloudflare-plugin.contract.js';
import {
  registerPluginCloudflareIntegration,
  unregisterPluginCloudflareIntegration,
} from '../domain/registry/cloudflare-integration.registry.js';
import {
  registerPluginIosIntegration,
  unregisterPluginIosIntegration,
} from '../domain/registry/ios-integration.registry.js';
import {
  registerPluginSendGridIntegration,
  unregisterPluginSendGridIntegration,
} from '../domain/registry/sendgrid-integration.registry.js';
import {
  registerPluginStripeIntegration,
  unregisterPluginStripeIntegration,
} from '../domain/registry/stripe-integration.registry.js';
import { providerRegistry } from '../domain/registry/provider.registry.js';
import { secretManagerRegistry } from '../domain/registry/secretmanager.registry.js';
import {
  registerPluginConnectionGuidance,
  unregisterPluginConnectionGuidance,
  type ConnectionGuidance,
} from '../domain/services/connection-guidance.js';
import {
  localConnectionRoleInputs,
  registerPluginCredentialRoles,
  unregisterPluginCredentialRoles,
} from '../domain/services/connection-roles.js';
import { isProviderOnlyDeployEnvKey } from '../domain/services/deploy-env-file.js';
import { collectSecretStrings, redactExactValues } from '../utils/redact-exact-values.js';
import { redactSensitiveString } from '../utils/redact-sensitive-string.js';
import {
  createPluginIosApplyContext,
  createPluginIosPlanContext,
  createStandalonePluginReadContext,
} from './standalone-context.js';
import {
  SUPPORTED_PLUGIN_API_VERSIONS,
  type HypervibePlugin,
  type HypervibePluginApiVersion,
  type HypervibePluginCommand,
  type HypervibePluginLogSource,
  type HypervibePluginProvider,
  type HypervibePluginServiceExtension,
  type PluginHostingProvider,
} from './types.js';

/** Built-in hv_connections providers that are not in providerRegistry (connect-only or secret managers). */
export const BUILTIN_RESERVED_CONNECTION_PROVIDERS = new Set([
  'openai',
  'anthropic',
  'aws-secrets',
]);

export const BUILTIN_LOG_SOURCES = new Set([
  'service',
  'release-command',
  'build',
  'deployments',
  'stripe-webhooks',
  'sendgrid',
  'request',
]);

export const BUILTIN_LOG_OPTION_NAMES = new Set([
  'project',
  'env',
  'service',
  'source',
  'limit',
  'errorsOnly',
  'execution',
  'deploymentId',
  'mode',
  'reference',
  'verifyReceipt',
  'messageId',
  'recipient',
  'since',
  'until',
]);

export interface RegisteredPluginRecord {
  plugin: HypervibePlugin;
  allowedProviders: ReadonlySet<string>;
  /** Unique per-registration identity so stale closures cannot revive after re-registration. */
  token: symbol;
  isEnabledOnDisk?: () => boolean;
}

export interface RegisterPluginOptions {
  /** Optional cross-process disk-liveness predicate supplied by the plugin loader. */
  isEnabledOnDisk?: () => boolean;
}

export interface PluginLoadFailure {
  name: string;
  source: string;
  error: string;
}

export const BUILTIN_RESERVED_COMMANDS = new Set([
  'hv_spec',
  'hv_plan',
  'hv_apply',
  'hv_status',
  'hv_import',
  'hv_destroy',
  'hv_connections',
  'hv_deploy',
  'hv_rollback',
  'hv_launch',
  'hv_migrate',
  'hv_logs',
  'hv_health',
  'hv_inspect',
  'hv_db_query',
  'hv_backup_file',
  'hv_secrets',
  'hv_ci_status',
  'hv_ci_trigger',
  'hv_runs',
  'hv_review_wait',
  'hv_cloud_pair',
  'hv_cloud_requests',
  'hv_cloud_secrets',
  'hv_cloud_connections',
]);

/** Privileged App Store Connect commands reserved exclusively for the registered iosIntegration plugin. */
export const RESERVED_APPSTORE_COMMANDS = new Set([
  'hv_appstore_status',
  'hv_appstore_submit',
]);

/** Top-level CLI subcommands owned by the Hypervibe binary itself (never claimable by plugins). */
export const RESERVED_CLI_ROOTS = new Set([
  'install',
  'mcp',
  'plugin',
  'diagram',
  'reviews',
  'help',
  'version',
]);

const CONFIRMATION_FIELD_NAMES = new Set(['confirm', 'allowMutations', 'confirmNativeDeploy']);

const registeredPlugins = new Map<string, RegisteredPluginRecord>();
const pluginLogSources = new Map<string, { source: HypervibePluginLogSource; pluginName: string; allowedProviders: ReadonlySet<string> }>();
const pluginConnectHandlers = new Map<string, { provider: HypervibePluginProvider; pluginName: string; allowedProviders: ReadonlySet<string> }>();
const pluginServiceExtensions = new Map<string, { extension: HypervibePluginServiceExtension; pluginName: string }>();
const pluginCommands = new Map<string, { command: HypervibePluginCommand; pluginName: string; allowedProviders: ReadonlySet<string>; allowAppStoreSubmit: boolean }>();
const loadFailures: PluginLoadFailure[] = [];

const VALID_EXTENSION_HOSTING_PROVIDERS = new Set<PluginHostingProvider>(['cloudrun', 'aws', 'azure']);
const RETIRED_EXTENSION_HOSTING_PROVIDERS = new Set<string>(['railway']);

/**
 * Convert a plugin log-source option schema into an optional, default-free schema
 * for the shared `hv_logs` input shape so required fields or defaults never affect
 * other `hv_logs` sources. The source's original schema is validated when selected.
 */
export function toSharedOptionalLogOption(schema: z.ZodTypeAny): z.ZodTypeAny {
  const description = schema.description;
  let current: z.ZodTypeAny = schema;
  while (
    current instanceof z.ZodDefault
    || current instanceof z.ZodPrefault
    || current instanceof z.ZodOptional
  ) {
    current = current.unwrap() as z.ZodTypeAny;
  }
  const optional = current.optional();
  return description ? optional.describe(description) : optional;
}

function assertMcpRepresentableFieldSchema(
  pluginName: string,
  subject: string,
  optName: string,
  schema: unknown
): asserts schema is z.ZodTypeAny {
  if (!(schema instanceof z.ZodType)) {
    throw new Error(`Plugin "${pluginName}" ${subject} "${optName}" must be a Zod schema created with the provided SDK.`);
  }
  try {
    z.toJSONSchema(z.object({ [optName]: schema }));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Plugin "${pluginName}" ${subject} "${optName}" cannot be represented in MCP JSON Schema: ${detail}`);
  }
}

function assertMcpRepresentableSchema(pluginName: string, optName: string, schema: unknown): asserts schema is z.ZodTypeAny {
  assertMcpRepresentableFieldSchema(pluginName, 'log option', optName, schema);
  try {
    z.toJSONSchema(z.object({ [optName]: toSharedOptionalLogOption(schema) }));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Plugin "${pluginName}" log option "${optName}" cannot be represented in MCP JSON Schema: ${detail}`);
  }
}

/**
 * Confirmation flags MUST be plain optional booleans (never z.coerce.boolean(),
 * never defaulted to true, and never transformed/piped) so "--confirm false"
 * or omitted confirmation can never silently approve a mutating command.
 */
function assertSafeConfirmationField(pluginName: string, commandName: string, fieldName: string, schema: z.ZodTypeAny): void {
  if (!(schema instanceof z.ZodOptional)) {
    throw new Error(
      `Plugin "${pluginName}" command "${commandName}" confirmation field "${fieldName}" must be a plain z.boolean().optional() without defaults or transforms.`
    );
  }
  const outerChecks = (schema as { def?: { checks?: unknown[] } }).def?.checks;
  if (Array.isArray(outerChecks) && outerChecks.length > 0) {
    throw new Error(
      `Plugin "${pluginName}" command "${commandName}" confirmation field "${fieldName}" must not attach checks or overwrites.`
    );
  }
  const inner = schema.unwrap();
  const innerDef = (inner as { def?: { coerce?: boolean; checks?: unknown[] } }).def;
  if (!(inner instanceof z.ZodBoolean) || innerDef?.coerce === true || (Array.isArray(innerDef?.checks) && innerDef.checks.length > 0)) {
    throw new Error(
      `Plugin "${pluginName}" command "${commandName}" confirmation field "${fieldName}" must be a plain non-coerced z.boolean().optional() without checks or overwrites.`
    );
  }
  const omitted = schema.safeParse(undefined);
  const literalFalse = schema.safeParse(false);
  const literalTrue = schema.safeParse(true);
  const stringFalse = schema.safeParse('false');
  const stringTrue = schema.safeParse('true');
  const numberOne = schema.safeParse(1);
  if (
    !omitted.success || omitted.data !== undefined
    || !literalFalse.success || literalFalse.data !== false
    || !literalTrue.success || literalTrue.data !== true
    || stringFalse.success
    || stringTrue.success
    || numberOne.success
  ) {
    throw new Error(
      `Plugin "${pluginName}" command "${commandName}" confirmation field "${fieldName}" failed strict boolean confirmation validation.`
    );
  }
}

function validatePluginShape(plugin: unknown): asserts plugin is HypervibePlugin {
  if (!plugin || typeof plugin !== 'object' || Array.isArray(plugin)) {
    throw new Error('Plugin module must export a HypervibePlugin object.');
  }
  const candidate = plugin as Record<string, unknown>;
  if (
    typeof candidate.apiVersion !== 'number'
    || !(SUPPORTED_PLUGIN_API_VERSIONS as readonly number[]).includes(candidate.apiVersion)
  ) {
    throw new Error(
      `Unsupported plugin apiVersion "${String(candidate.apiVersion)}". Supported versions: ${SUPPORTED_PLUGIN_API_VERSIONS.join(', ')}.`
    );
  }
  if (typeof candidate.name !== 'string' || !candidate.name.trim()) {
    throw new Error('Plugin must declare a non-empty name.');
  }
  if (typeof candidate.version !== 'string' || !candidate.version.trim()) {
    throw new Error(`Plugin "${candidate.name}" must declare a non-empty version.`);
  }
  if (typeof candidate.description !== 'string' || !candidate.description.trim()) {
    throw new Error(`Plugin "${candidate.name}" must declare a non-empty description.`);
  }
  const apiVersion = candidate.apiVersion as HypervibePluginApiVersion;
  if (Array.isArray(candidate.serviceExtensions) && candidate.serviceExtensions.length > 0 && apiVersion < 2) {
    throw new Error(`Plugin "${candidate.name}" declares serviceExtensions which requires apiVersion 2.`);
  }
  if (Array.isArray(candidate.commands) && candidate.commands.length > 0 && apiVersion < 3) {
    throw new Error(`Plugin "${candidate.name}" declares commands which requires apiVersion 3.`);
  }
  if (candidate.iosIntegration !== undefined && apiVersion < 3) {
    throw new Error(`Plugin "${candidate.name}" declares iosIntegration which requires apiVersion 3.`);
  }
  if (candidate.cloudflareIntegration !== undefined && apiVersion < 4) {
    throw new Error(`Plugin "${candidate.name}" declares cloudflareIntegration which requires apiVersion 4.`);
  }
  if (candidate.sendgridIntegration !== undefined && apiVersion < 4) {
    throw new Error(`Plugin "${candidate.name}" declares sendgridIntegration which requires apiVersion 4.`);
  }
  if (candidate.stripeIntegration !== undefined && apiVersion < 4) {
    throw new Error(`Plugin "${candidate.name}" declares stripeIntegration which requires apiVersion 4.`);
  }
  if (Array.isArray(candidate.secretManagers) && candidate.secretManagers.length > 0 && apiVersion < 4) {
    throw new Error(`Plugin "${candidate.name}" declares secretManagers which requires apiVersion 4.`);
  }
}

export function registerPlugin(plugin: HypervibePlugin, options: RegisterPluginOptions = {}): void {
  validatePluginShape(plugin);
  const name = plugin.name.trim();
  if (registeredPlugins.has(name)) {
    throw new Error(`Hypervibe plugin "${name}" is already registered.`);
  }

  const providers = plugin.providers ?? [];
  const secretManagers = plugin.secretManagers ?? [];
  const logSources = plugin.logSources ?? [];
  const serviceExtensions = plugin.serviceExtensions ?? [];
  const commands = plugin.commands ?? [];
  const iosIntegration = plugin.iosIntegration;
  const cloudflareIntegration = plugin.cloudflareIntegration;
  const sendgridIntegration = plugin.sendgridIntegration;
  const stripeIntegration = plugin.stripeIntegration;
  const providerNames = new Set<string>();
  for (const provider of providers) {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(provider.name)) {
      throw new Error(`Plugin "${name}" declared invalid provider name "${provider.name}".`);
    }
    if (
      providerNames.has(provider.name)
      || providerRegistry.has(provider.name)
      || secretManagerRegistry.has(provider.name)
      || BUILTIN_RESERVED_CONNECTION_PROVIDERS.has(provider.name)
    ) {
      throw new Error(`Plugin "${name}" provider "${provider.name}" conflicts with an existing or reserved provider.`);
    }
    if (!(provider.credentialsSchema instanceof z.ZodType)) {
      throw new Error(`Plugin "${name}" provider "${provider.name}" credentialsSchema must be a Zod schema created with the provided SDK.`);
    }
    if (
      plugin.apiVersion < 4
      && (provider.localEnvInputs || provider.hostedMonitoring || provider.lifecycle || provider.dnsMaturity || provider.inspection)
    ) {
      throw new Error(
        `Plugin "${name}" provider "${provider.name}" declares API v4 provider capabilities (localEnvInputs/hostedMonitoring/lifecycle/inspection) which require apiVersion 4.`
      );
    }
    for (const input of provider.localEnvInputs ?? []) {
      if (!isProviderOnlyDeployEnvKey(input.envKey)) {
        throw new Error(
          `Plugin "${name}" provider "${provider.name}" local env input "${input.envKey}" must be excluded from application deploy env files.`
        );
      }
    }
    for (const role of provider.roles ?? []) {
      if (role.credentialKey) {
        if (!role.sourceVariable.startsWith('HYPERVIBE_') || !isProviderOnlyDeployEnvKey(role.sourceVariable)) {
          throw new Error(
            `Plugin "${name}" provider "${provider.name}" management variable "${role.sourceVariable}" must use the reserved HYPERVIBE_ prefix so deploy env loading never injects it into app runtimes.`
          );
        }
      }
    }
    providerNames.add(provider.name);
  }

  const logSourceNames = new Set<string>();
  const existingPluginOptions = new Set<string>();
  for (const entry of pluginLogSources.values()) {
    for (const key of Object.keys(entry.source.options ?? {})) existingPluginOptions.add(key);
  }
  for (const logSource of logSources) {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(logSource.name)) {
      throw new Error(`Plugin "${name}" declared invalid log source name "${logSource.name}".`);
    }
    if (BUILTIN_LOG_SOURCES.has(logSource.name) || logSourceNames.has(logSource.name) || pluginLogSources.has(logSource.name)) {
      throw new Error(`Plugin "${name}" log source "${logSource.name}" conflicts with an existing hv_logs source.`);
    }
    logSourceNames.add(logSource.name);
    for (const [optName, optSchema] of Object.entries(logSource.options ?? {})) {
      if (BUILTIN_LOG_OPTION_NAMES.has(optName) || existingPluginOptions.has(optName)) {
        throw new Error(`Plugin "${name}" log option "${optName}" conflicts with an existing hv_logs option.`);
      }
      assertMcpRepresentableSchema(name, optName, optSchema);
      existingPluginOptions.add(optName);
    }
  }

  const serviceExtensionNames = new Set<string>();
  for (const ext of serviceExtensions) {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(ext.name)) {
      throw new Error(`Plugin "${name}" declared invalid service extension name "${ext.name}".`);
    }
    if (serviceExtensionNames.has(ext.name) || pluginServiceExtensions.has(ext.name)) {
      throw new Error(`Plugin "${name}" service extension "${ext.name}" conflicts with an already registered extension.`);
    }
    if (!Array.isArray(ext.hostingProviders) || ext.hostingProviders.length === 0) {
      throw new Error(`Plugin "${name}" service extension "${ext.name}" must declare at least one hosting provider.`);
    }
    const activeHostingProviders: PluginHostingProvider[] = [];
    for (const provider of ext.hostingProviders) {
      if (VALID_EXTENSION_HOSTING_PROVIDERS.has(provider)) {
        activeHostingProviders.push(provider);
      } else if (!RETIRED_EXTENSION_HOSTING_PROVIDERS.has(String(provider))) {
        throw new Error(`Plugin "${name}" service extension "${ext.name}" declared unsupported hosting provider "${String(provider)}".`);
      }
    }
    if (activeHostingProviders.length === 0) {
      throw new Error(`Plugin "${name}" service extension "${ext.name}" only declared retired hosting providers (${ext.hostingProviders.join(', ')}).`);
    }
    if (!(ext.configSchema instanceof z.ZodType)) {
      throw new Error(`Plugin "${name}" service extension "${ext.name}" configSchema must be a Zod schema created with the provided SDK.`);
    }
    serviceExtensionNames.add(ext.name);
  }

  if (iosIntegration !== undefined) {
    if (iosIntegration.provider !== 'appstoreconnect') {
      throw new Error(`Plugin "${name}" iosIntegration must target provider "appstoreconnect".`);
    }
    if (!providerNames.has('appstoreconnect')) {
      throw new Error(`Plugin "${name}" declares iosIntegration without declaring the "appstoreconnect" provider.`);
    }
    if (
      typeof iosIntegration.plan !== 'function'
      || typeof iosIntegration.applyAction !== 'function'
      || typeof iosIntegration.ciSecrets !== 'function'
      || typeof iosIntegration.submissionClient !== 'function'
    ) {
      throw new Error(`Plugin "${name}" iosIntegration must implement plan, applyAction, ciSecrets, and submissionClient.`);
    }
  }

  if (cloudflareIntegration !== undefined) {
    if (!cloudflareIntegration || typeof cloudflareIntegration !== 'object' || Array.isArray(cloudflareIntegration)) {
      throw new Error(`Plugin "${name}" cloudflareIntegration must be an object.`);
    }
    if (cloudflareIntegration.provider !== 'cloudflare') {
      throw new Error(`Plugin "${name}" cloudflareIntegration must target provider "cloudflare".`);
    }
    if (!providerNames.has('cloudflare')) {
      throw new Error(`Plugin "${name}" declares cloudflareIntegration without declaring the "cloudflare" provider.`);
    }
    if (cloudflareIntegration.providerPin !== undefined) {
      assertAuthoritativeCloudflareProviderPin(cloudflareIntegration.providerPin, `Plugin "${name}"`);
    }
  }

  if (sendgridIntegration !== undefined) {
    if (!sendgridIntegration || typeof sendgridIntegration !== 'object' || Array.isArray(sendgridIntegration)) {
      throw new Error(`Plugin "${name}" sendgridIntegration must be an object.`);
    }
    if (sendgridIntegration.provider !== 'sendgrid') {
      throw new Error(`Plugin "${name}" sendgridIntegration must target provider "sendgrid".`);
    }
    if (!providerNames.has('sendgrid')) {
      throw new Error(`Plugin "${name}" declares sendgridIntegration without declaring the "sendgrid" provider.`);
    }
    if (
      typeof sendgridIntegration.client !== 'function'
      || typeof sendgridIntegration.clientForApiKey !== 'function'
    ) {
      throw new Error(`Plugin "${name}" sendgridIntegration must implement client and clientForApiKey.`);
    }
  }

  const secretManagerNames = new Set<string>();
  const RESERVED_CREDENTIAL_REF_SCHEMES = new Set(['env', 'dotenv', 'file', 'http', 'https']);
  for (const sm of secretManagers) {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(sm.name) || RESERVED_CREDENTIAL_REF_SCHEMES.has(sm.name)) {
      throw new Error(`Plugin "${name}" declared invalid secret manager name "${sm.name}".`);
    }
    if (
      secretManagerNames.has(sm.name)
      || providerNames.has(sm.name)
      || providerRegistry.has(sm.name)
      || secretManagerRegistry.has(sm.name)
      || BUILTIN_RESERVED_CONNECTION_PROVIDERS.has(sm.name)
    ) {
      throw new Error(`Plugin "${name}" secret manager "${sm.name}" conflicts with an existing or reserved provider.`);
    }
    if (!(sm.credentialsSchema instanceof z.ZodType)) {
      throw new Error(`Plugin "${name}" secret manager "${sm.name}" must provide a Zod credentialsSchema.`);
    }
    if (typeof sm.factory !== 'function') {
      throw new Error(`Plugin "${name}" secret manager "${sm.name}" must provide a factory function.`);
    }
    if (!sm.guidance || typeof sm.guidance.displayName !== 'string' || !Array.isArray(sm.guidance.permissions)) {
      throw new Error(`Plugin "${name}" secret manager "${sm.name}" must provide connection guidance.`);
    }
    secretManagerNames.add(sm.name);
  }

  if (stripeIntegration !== undefined) {
    if (!stripeIntegration || typeof stripeIntegration !== 'object' || Array.isArray(stripeIntegration)) {
      throw new Error(`Plugin "${name}" stripeIntegration must be an object.`);
    }
    if (stripeIntegration.provider !== 'stripe') {
      throw new Error(`Plugin "${name}" stripeIntegration must target provider "stripe".`);
    }
    if (!providerNames.has('stripe')) {
      throw new Error(`Plugin "${name}" declares stripeIntegration without declaring the "stripe" provider.`);
    }
    if (typeof stripeIntegration.client !== 'function') {
      throw new Error(`Plugin "${name}" stripeIntegration must implement client.`);
    }
  }

  const commandNames = new Set<string>();
  const existingCliPaths = new Set(
    [...pluginCommands.keys()].map((id) => id.replace(/^hv_/, '').split('_').join(' '))
  );
  for (const command of commands) {
    if (typeof command.name !== 'string' || !/^hv_[a-z][a-z0-9_]{1,47}$/.test(command.name)) {
      throw new Error(`Plugin "${name}" declared invalid command name "${String(command.name)}".`);
    }
    const segments = command.name.replace(/^hv_/, '').split('_');
    if (segments.some((segment) => !segment) || RESERVED_CLI_ROOTS.has(segments[0]!)) {
      throw new Error(`Plugin "${name}" command "${command.name}" conflicts with a reserved CLI path.`);
    }
    if (
      BUILTIN_RESERVED_COMMANDS.has(command.name)
      || commandNames.has(command.name)
      || pluginCommands.has(command.name)
      || existingCliPaths.has(segments.join(' '))
    ) {
      throw new Error(`Plugin "${name}" command "${command.name}" conflicts with an existing or reserved command.`);
    }
    if (RESERVED_APPSTORE_COMMANDS.has(command.name) && !iosIntegration) {
      throw new Error(`Plugin "${name}" cannot register reserved App Store Connect command "${command.name}" without iosIntegration.`);
    }
    if (typeof command.description !== 'string' || !command.description.trim()) {
      throw new Error(`Plugin "${name}" command "${command.name}" must declare a non-empty description.`);
    }
    if (command.access !== 'read' && command.access !== 'write') {
      throw new Error(`Plugin "${name}" command "${command.name}" must declare access as "read" or "write".`);
    }
    if (typeof command.execute !== 'function') {
      throw new Error(`Plugin "${name}" command "${command.name}" must provide an execute handler.`);
    }
    if (!command.inputShape || typeof command.inputShape !== 'object' || Array.isArray(command.inputShape)) {
      throw new Error(`Plugin "${name}" command "${command.name}" must provide an inputShape object.`);
    }
    for (const [fieldName, fieldSchema] of Object.entries(command.inputShape)) {
      assertMcpRepresentableFieldSchema(name, `command "${command.name}" field`, fieldName, fieldSchema);
      if (CONFIRMATION_FIELD_NAMES.has(fieldName)) {
        assertSafeConfirmationField(name, command.name, fieldName, fieldSchema);
      }
    }
    commandNames.add(command.name);
    existingCliPaths.add(segments.join(' '));
  }

  const allowedProviders: ReadonlySet<string> = new Set([...providerNames, ...secretManagerNames]);
  const registrationToken = Symbol(name);
  const isRegistrationActive = (): boolean =>
    ensurePluginActive(name) && registeredPlugins.get(name)?.token === registrationToken;
  const assertRegistrationActive = (): void => {
    if (!isRegistrationActive()) {
      throw createPluginInactiveError(name);
    }
  };
  const guardTransport = <T extends object>(transport: T): T => new Proxy(transport, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        assertRegistrationActive();
        return (value as (...fnArgs: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  const scrubPluginError = (error: unknown, secrets: string[]): Error => {
    const raw = error instanceof Error ? error.message : String(error);
    return new Error(redactSensitiveString(redactExactValues(raw, secrets)));
  };
  const guardSecretManagerAdapter = <T extends object>(adapter: T, initialCredentials: unknown): T => {
    const secrets = collectSecretStrings(initialCredentials);
    return new Proxy(adapter, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          assertRegistrationActive();
          if (prop === 'connect' && args.length > 0) {
            collectSecretStrings(args[0], secrets);
          }
          try {
            const result = (value as (...fnArgs: unknown[]) => unknown).apply(target, args);
            if (result && typeof (result as Promise<unknown>).then === 'function') {
              return (result as Promise<unknown>).catch((err: unknown) => {
                throw scrubPluginError(err, secrets);
              });
            }
            return result;
          } catch (err) {
            throw scrubPluginError(err, secrets);
          }
        };
      },
    });
  };
  const registeredProviderNames: string[] = [];
  const registeredSecretManagerNames: string[] = [];
  try {
    for (const provider of providers) {
      if (provider.roles?.length) {
        registerPluginCredentialRoles(provider.name, provider.roles);
      }
      registerPluginConnectionGuidance(provider.name, {
        ...provider.guidance,
        provider: provider.name,
      } as ConnectionGuidance);
      const combinedLocalEnvInputs = [
        ...(provider.localEnvInputs ?? []),
        ...localConnectionRoleInputs(provider.name),
      ];
      providerRegistry.register({
        metadata: {
          name: provider.name,
          displayName: provider.displayName,
          category: provider.category,
          credentialsSchema: provider.credentialsSchema,
          ...((provider.maturity || provider.dnsMaturity)
            ? {
              maturity: {
                ...(provider.maturity ? { integration: provider.maturity } : {}),
                ...(provider.dnsMaturity ? { lifecycle: { dns: provider.dnsMaturity } } : {}),
              },
            }
            : {}),
          ...(provider.lifecycle ? { lifecycle: provider.lifecycle } : {}),
          credentials: {
            ...(provider.defaultScalarKey ? { defaultScalarKey: provider.defaultScalarKey } : {}),
            ...(provider.hostedMonitoring ? { hostedMonitoring: provider.hostedMonitoring } : {}),
            localEnvInputs: combinedLocalEnvInputs,
          },
        },
        isActive: isRegistrationActive,
        factory: (credentials) => {
          assertRegistrationActive();
          return provider.factory(credentials);
        },
        ...(provider.inspection
          ? {
            inspection: {
              ...provider.inspection,
              inspect: async (adapter, request) => {
                assertRegistrationActive();
                return provider.inspection!.inspect(adapter, request);
              },
            },
          }
          : {}),
      });
      if (provider.connect) {
        pluginConnectHandlers.set(provider.name, { provider, pluginName: name, allowedProviders });
      }
      registeredProviderNames.push(provider.name);
    }
    if (iosIntegration) {
      registerPluginIosIntegration({
        owner: name,
        isActive: isRegistrationActive,
        plan: (params) => {
          assertRegistrationActive();
          return iosIntegration.plan(createPluginIosPlanContext(allowedProviders, params.environment?.id ?? null), params);
        },
        applyAction: (params) => {
          assertRegistrationActive();
          return iosIntegration.applyAction(createPluginIosApplyContext(allowedProviders, params.project.id, params.envName), params);
        },
        ciSecrets: (params) => {
          assertRegistrationActive();
          return iosIntegration.ciSecrets(createStandalonePluginReadContext(allowedProviders), params);
        },
        submissionClient: (scopeHint) => {
          assertRegistrationActive();
          return iosIntegration.submissionClient(createStandalonePluginReadContext(allowedProviders), scopeHint);
        },
      });
    }
    if (cloudflareIntegration) {
      registerPluginCloudflareIntegration({
        owner: name,
        isActive: isRegistrationActive,
        ...(cloudflareIntegration.providerPin ? { providerPin: cloudflareIntegration.providerPin } : {}),
        ...(cloudflareIntegration.registrar
          ? {
            registrar: async (scopeHint) => {
              assertRegistrationActive();
              const resolved = await cloudflareIntegration.registrar!(createStandalonePluginReadContext(allowedProviders), scopeHint);
              assertRegistrationActive();
              return 'transport' in resolved
                ? { transport: guardTransport(resolved.transport) }
                : resolved;
            },
          }
          : {}),
        ...(cloudflareIntegration.edge
          ? {
            edge: async (scopeHint) => {
              assertRegistrationActive();
              const resolved = await cloudflareIntegration.edge!(createStandalonePluginReadContext(allowedProviders), scopeHint);
              assertRegistrationActive();
              return 'transport' in resolved
                ? { transport: guardTransport(resolved.transport), scope: resolved.scope }
                : resolved;
            },
          }
          : {}),
        ...(cloudflareIntegration.dnsObservation ? { dnsObservation: guardTransport(cloudflareIntegration.dnsObservation) } : {}),
        ...(cloudflareIntegration.turnstile ? { turnstile: guardTransport(cloudflareIntegration.turnstile) } : {}),
        ...(cloudflareIntegration.emailRouting
          ? (() => {
            const guardedEmailRouting = guardTransport(cloudflareIntegration.emailRouting!);
            return {
              emailRouting: guardedEmailRouting,
              resolveEmailSession: (scopeHints: string[]) => {
                assertRegistrationActive();
                const readCtx = createStandalonePluginReadContext(allowedProviders);
                const all = readCtx.listConnections('cloudflare');
                const verified = all.filter((entry) => entry.status === 'verified');
                // Match ConnectionRepository.findBestVerifiedMatchFromHints priority:
                // exhaust exact matches across hints, then wildcard matches, then global (scope === null).
                const pickScoped = (pool: typeof all) => {
                  for (const hint of scopeHints) {
                    const exact = pool.find((entry) => entry.scope === hint);
                    if (exact) return exact;
                  }
                  for (const hint of scopeHints) {
                    const wildcard = pool.find((entry) => entry.scope?.endsWith('/*') && hint.startsWith(entry.scope.slice(0, -1)));
                    if (wildcard) return wildcard;
                  }
                  return pool.find((entry) => entry.scope === null);
                };
                const chosen = pickScoped(verified);
                if (chosen) {
                  const decrypted = readCtx.decryptConnection<{ apiToken?: string; accountId?: string }>(chosen);
                  if (decrypted.kind !== 'ok') {
                    return {
                      error: 'Saved cloudflare connection could not be decrypted. Reconnect it before continuing.',
                      unreadable: true as const,
                    };
                  }
                  if (!decrypted.credentials.apiToken) {
                    return {
                      error: 'Saved cloudflare connection is missing an API token. Reconnect it before continuing.',
                      unreadable: true as const,
                    };
                  }
                  return {
                    transport: guardedEmailRouting,
                    token: decrypted.credentials.apiToken,
                    ...(decrypted.credentials.accountId ? { accountId: decrypted.credentials.accountId } : {}),
                  };
                }
                const unverified = pickScoped(all);
                if (unverified) {
                  return { error: readCtx.connectionVerificationMessage(unverified), connectionMissing: true as const };
                }
                return { error: 'No verified cloudflare connection found.', connectionMissing: true as const };
              },
            };
          })()
          : {}),
        ...(cloudflareIntegration.domainRedirects ? { domainRedirects: guardTransport(cloudflareIntegration.domainRedirects) } : {}),
        ...(cloudflareIntegration.observeWebDomainPosture
          ? {
            observeWebDomainPosture: (params) => {
              assertRegistrationActive();
              return cloudflareIntegration.observeWebDomainPosture!(createStandalonePluginReadContext(allowedProviders), params);
            },
          }
          : {}),
      });
    }
    if (sendgridIntegration) {
      registerPluginSendGridIntegration({
        owner: name,
        isActive: isRegistrationActive,
        client: async (scopeHints, options) => {
          assertRegistrationActive();
          const resolved = await sendgridIntegration.client(
            createStandalonePluginReadContext(allowedProviders),
            scopeHints,
            options
          );
          assertRegistrationActive();
          return 'transport' in resolved
            ? { ...resolved, transport: guardTransport(resolved.transport) }
            : resolved;
        },
        clientForApiKey: (apiKey) => {
          assertRegistrationActive();
          return guardTransport(sendgridIntegration.clientForApiKey(apiKey));
        },
      });
    }
    for (const sm of secretManagers) {
      registerPluginConnectionGuidance(sm.name, {
        ...sm.guidance,
        provider: sm.name,
      } as ConnectionGuidance);
      secretManagerRegistry.register({
        metadata: {
          name: sm.name,
          displayName: sm.displayName,
          credentialsSchema: sm.credentialsSchema,
          ...((sm.defaultScalarKey || sm.supportsNativeCliAuth)
            ? {
              credentials: {
                ...(sm.defaultScalarKey ? { defaultScalarKey: sm.defaultScalarKey } : {}),
                ...(sm.supportsNativeCliAuth ? { supportsNativeCliAuth: sm.supportsNativeCliAuth } : {}),
              },
            }
            : {}),
        },
        isActive: isRegistrationActive,
        factory: (credentials) => {
          assertRegistrationActive();
          return guardSecretManagerAdapter(sm.factory(credentials), credentials);
        },
      });
      registeredSecretManagerNames.push(sm.name);
    }
    if (stripeIntegration) {
      registerPluginStripeIntegration({
        owner: name,
        isActive: isRegistrationActive,
        client: async (environment, options) => {
          assertRegistrationActive();
          const resolved = await stripeIntegration.client(
            createStandalonePluginReadContext(allowedProviders, isRegistrationActive),
            environment,
            options
          );
          assertRegistrationActive();
          return 'transport' in resolved
            ? { ...resolved, transport: guardTransport(resolved.transport) }
            : resolved;
        },
      });
    }
  } catch (error) {
    unregisterPluginIosIntegration(name);
    unregisterPluginCloudflareIntegration(name);
    unregisterPluginSendGridIntegration(name);
    unregisterPluginStripeIntegration(name);
    for (const providerName of registeredProviderNames) {
      providerRegistry.unregister(providerName);
      unregisterPluginConnectionGuidance(providerName);
      unregisterPluginCredentialRoles(providerName);
      pluginConnectHandlers.delete(providerName);
    }
    for (const smName of registeredSecretManagerNames) {
      secretManagerRegistry.unregister(smName);
      unregisterPluginConnectionGuidance(smName);
    }
    for (const provider of providers) {
      if (!providerRegistry.has(provider.name)) {
        unregisterPluginConnectionGuidance(provider.name);
        unregisterPluginCredentialRoles(provider.name);
        pluginConnectHandlers.delete(provider.name);
      }
    }
    for (const sm of secretManagers) {
      if (!secretManagerRegistry.has(sm.name)) {
        unregisterPluginConnectionGuidance(sm.name);
      }
    }
    throw error;
  }

  for (const logSource of logSources) {
    pluginLogSources.set(logSource.name, { source: logSource, pluginName: name, allowedProviders });
  }
  for (const ext of serviceExtensions) {
    const activeHostingProviders = ext.hostingProviders.filter((provider) =>
      VALID_EXTENSION_HOSTING_PROVIDERS.has(provider)
    );
    pluginServiceExtensions.set(ext.name, {
      extension: { ...ext, hostingProviders: activeHostingProviders },
      pluginName: name,
    });
  }
  for (const command of commands) {
    pluginCommands.set(command.name, {
      command,
      pluginName: name,
      allowedProviders,
      allowAppStoreSubmit: Boolean(iosIntegration && command.name === 'hv_appstore_submit'),
    });
  }

  registeredPlugins.set(name, {
    plugin,
    allowedProviders,
    token: registrationToken,
    ...(options.isEnabledOnDisk ? { isEnabledOnDisk: options.isEnabledOnDisk } : {}),
  });
}

/**
 * Verify that a registered plugin is still active. For disk-configured plugins,
 * re-checks plugins.json so a removal performed in another process (such as CLI
 * `hypervibe plugin remove` while an MCP server is running) revokes execution immediately.
 */
export function ensurePluginActive(name: string): boolean {
  const existing = registeredPlugins.get(name);
  if (!existing) return false;
  if (existing.isEnabledOnDisk && !existing.isEnabledOnDisk()) {
    unregisterPlugin(name);
    return false;
  }
  return true;
}

export function unregisterPlugin(name: string): boolean {
  const existing = registeredPlugins.get(name);
  if (!existing) return false;
  unregisterPluginIosIntegration(name);
  unregisterPluginCloudflareIntegration(name);
  unregisterPluginSendGridIntegration(name);
  unregisterPluginStripeIntegration(name);
  for (const provider of existing.plugin.providers ?? []) {
    providerRegistry.unregister(provider.name);
    unregisterPluginConnectionGuidance(provider.name);
    unregisterPluginCredentialRoles(provider.name);
    pluginConnectHandlers.delete(provider.name);
  }
  for (const sm of existing.plugin.secretManagers ?? []) {
    secretManagerRegistry.unregister(sm.name);
    unregisterPluginConnectionGuidance(sm.name);
  }
  for (const logSource of existing.plugin.logSources ?? []) {
    pluginLogSources.delete(logSource.name);
  }
  for (const ext of existing.plugin.serviceExtensions ?? []) {
    pluginServiceExtensions.delete(ext.name);
  }
  for (const command of existing.plugin.commands ?? []) {
    pluginCommands.delete(command.name);
  }
  registeredPlugins.delete(name);
  return true;
}

export function resetPlugins(): void {
  for (const name of [...registeredPlugins.keys()]) {
    unregisterPlugin(name);
  }
  loadFailures.length = 0;
}

export function recordPluginLoadFailure(failure: PluginLoadFailure): void {
  loadFailures.push(failure);
}

export function listPlugins(): HypervibePlugin[] {
  return [...registeredPlugins.values()].map((entry) => entry.plugin);
}

export function getRegisteredPlugin(name: string): HypervibePlugin | undefined {
  return registeredPlugins.get(name)?.plugin;
}

export function listPluginFailures(): PluginLoadFailure[] {
  return [...loadFailures];
}

export function getPluginLogSources(): Array<{ source: HypervibePluginLogSource; pluginName: string; allowedProviders: ReadonlySet<string> }> {
  return [...pluginLogSources.values()].filter((entry) => ensurePluginActive(entry.pluginName));
}

export function getPluginLogSource(name: string) {
  const entry = pluginLogSources.get(name);
  return entry && ensurePluginActive(entry.pluginName) ? entry : undefined;
}

export function getPluginConnectHandler(providerName: string) {
  const entry = pluginConnectHandlers.get(providerName);
  return entry && ensurePluginActive(entry.pluginName) ? entry : undefined;
}

export function getPluginServiceExtensions(): Array<{ extension: HypervibePluginServiceExtension; pluginName: string }> {
  return [...pluginServiceExtensions.values()].filter((entry) => ensurePluginActive(entry.pluginName));
}

export function getPluginServiceExtension(name: string) {
  const entry = pluginServiceExtensions.get(name);
  return entry && ensurePluginActive(entry.pluginName) ? entry : undefined;
}

export function getPluginCommands() {
  return [...pluginCommands.values()].filter((entry) => ensurePluginActive(entry.pluginName));
}

export function getPluginCommand(name: string) {
  const entry = pluginCommands.get(name);
  return entry && ensurePluginActive(entry.pluginName) ? entry : undefined;
}

export function recommendedPluginPackageForExtension(extensionName: string): string {
  const registered = pluginServiceExtensions.get(extensionName);
  if (registered?.extension.packageName) return registered.extension.packageName;
  return `@hypervibe/plugin-${extensionName}`;
}

export function pluginGuidanceSection(): string | undefined {
  const snippets = [...registeredPlugins.values()]
    .map(({ plugin }) => (plugin.skill?.trim() ? `### ${plugin.name}\n${plugin.skill.trim()}` : undefined))
    .filter((entry): entry is string => Boolean(entry));
  if (snippets.length === 0) return undefined;
  return `\n\n## Installed plugins\n\n${snippets.join('\n\n')}`;
}
