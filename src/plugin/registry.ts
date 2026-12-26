import { z } from 'zod';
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
import {
  HYPERVIBE_PLUGIN_API_VERSION,
  type HypervibePlugin,
  type HypervibePluginLogSource,
  type HypervibePluginProvider,
} from './types.js';

/** Built-in hv_connections providers that are not in providerRegistry (connect-only or secret managers). */
export const BUILTIN_RESERVED_CONNECTION_PROVIDERS = new Set([
  'openai',
  'anthropic',
  'aws-secrets',
  'stripe-projects',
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
}

export interface PluginLoadFailure {
  name: string;
  source: string;
  error: string;
}

const registeredPlugins = new Map<string, RegisteredPluginRecord>();
const pluginLogSources = new Map<string, { source: HypervibePluginLogSource; pluginName: string; allowedProviders: ReadonlySet<string> }>();
const pluginConnectHandlers = new Map<string, { provider: HypervibePluginProvider; pluginName: string; allowedProviders: ReadonlySet<string> }>();
const loadFailures: PluginLoadFailure[] = [];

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

function assertMcpRepresentableSchema(pluginName: string, optName: string, schema: unknown): asserts schema is z.ZodTypeAny {
  if (!(schema instanceof z.ZodType)) {
    throw new Error(`Plugin "${pluginName}" log option "${optName}" must be a Zod schema created with the provided SDK.`);
  }
  try {
    z.toJSONSchema(z.object({ [optName]: schema }));
    z.toJSONSchema(z.object({ [optName]: toSharedOptionalLogOption(schema) }));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Plugin "${pluginName}" log option "${optName}" cannot be represented in MCP JSON Schema: ${detail}`);
  }
}

function validatePluginShape(plugin: unknown): asserts plugin is HypervibePlugin {
  if (!plugin || typeof plugin !== 'object' || Array.isArray(plugin)) {
    throw new Error('Plugin module must export a HypervibePlugin object.');
  }
  const candidate = plugin as Record<string, unknown>;
  if (candidate.apiVersion !== HYPERVIBE_PLUGIN_API_VERSION) {
    throw new Error(`Unsupported plugin apiVersion "${String(candidate.apiVersion)}". Expected ${HYPERVIBE_PLUGIN_API_VERSION}.`);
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
}

export function registerPlugin(plugin: HypervibePlugin): void {
  validatePluginShape(plugin);
  const name = plugin.name.trim();
  if (registeredPlugins.has(name)) {
    throw new Error(`Hypervibe plugin "${name}" is already registered.`);
  }

  const providers = plugin.providers ?? [];
  const logSources = plugin.logSources ?? [];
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

  const allowedProviders: ReadonlySet<string> = providerNames;
  const registeredProviderNames: string[] = [];
  try {
    for (const provider of providers) {
      if (provider.roles?.length) {
        registerPluginCredentialRoles(provider.name, provider.roles);
      }
      registerPluginConnectionGuidance(provider.name, {
        ...provider.guidance,
        provider: provider.name,
      } as ConnectionGuidance);
      providerRegistry.register({
        metadata: {
          name: provider.name,
          displayName: provider.displayName,
          category: provider.category,
          credentialsSchema: provider.credentialsSchema,
          ...(provider.maturity ? { maturity: { integration: provider.maturity } } : {}),
          credentials: {
            ...(provider.defaultScalarKey ? { defaultScalarKey: provider.defaultScalarKey } : {}),
            localEnvInputs: localConnectionRoleInputs(provider.name),
          },
        },
        factory: provider.factory,
      });
      if (provider.connect) {
        pluginConnectHandlers.set(provider.name, { provider, pluginName: name, allowedProviders });
      }
      registeredProviderNames.push(provider.name);
    }
  } catch (error) {
    for (const providerName of registeredProviderNames) {
      providerRegistry.unregister(providerName);
      unregisterPluginConnectionGuidance(providerName);
      unregisterPluginCredentialRoles(providerName);
      pluginConnectHandlers.delete(providerName);
    }
    for (const provider of providers) {
      if (!providerRegistry.has(provider.name)) {
        unregisterPluginConnectionGuidance(provider.name);
        unregisterPluginCredentialRoles(provider.name);
        pluginConnectHandlers.delete(provider.name);
      }
    }
    throw error;
  }

  for (const logSource of logSources) {
    pluginLogSources.set(logSource.name, { source: logSource, pluginName: name, allowedProviders });
  }

  registeredPlugins.set(name, { plugin, allowedProviders });
}

export function unregisterPlugin(name: string): boolean {
  const existing = registeredPlugins.get(name);
  if (!existing) return false;
  for (const provider of existing.plugin.providers ?? []) {
    providerRegistry.unregister(provider.name);
    unregisterPluginConnectionGuidance(provider.name);
    unregisterPluginCredentialRoles(provider.name);
    pluginConnectHandlers.delete(provider.name);
  }
  for (const logSource of existing.plugin.logSources ?? []) {
    pluginLogSources.delete(logSource.name);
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
  return [...pluginLogSources.values()];
}

export function getPluginLogSource(name: string) {
  return pluginLogSources.get(name);
}

export function getPluginConnectHandler(providerName: string) {
  return pluginConnectHandlers.get(providerName);
}

export function pluginGuidanceSection(): string | undefined {
  const snippets = [...registeredPlugins.values()]
    .map(({ plugin }) => (plugin.skill?.trim() ? `### ${plugin.name}\n${plugin.skill.trim()}` : undefined))
    .filter((entry): entry is string => Boolean(entry));
  if (snippets.length === 0) return undefined;
  return `\n\n## Installed plugins\n\n${snippets.join('\n\n')}`;
}
