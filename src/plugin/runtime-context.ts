import { ConnectionRepository } from '../adapters/db/repositories/connection.repository.js';
import { ignoredOptionWarnings } from '../application/command-options.js';
import type { CommandContext } from '../application/context.js';
import { servePastePage } from '../application/local-paste-page.js';
import { requestingAgent } from '../application/requesting-agent.js';
import { commandError, commandSuccess, describeError, HvError } from '../application/results.js';
import { providerRegistry } from '../domain/registry/provider.registry.js';
import { connectionSetupDetails, connectionSetupOptions, connectionVerificationMessage, formatConnectionGuidance } from '../domain/services/connection-guidance.js';
import { saveConnection } from '../domain/services/connection-ops.service.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import { redactExactValues } from '../utils/redact-exact-values.js';
import type {
  PluginCommandContext,
  PluginConnectContext,
  PluginConnectionSummary,
  PluginDecryptedCredentials,
  PluginEnvironmentInspection,
  PluginReadContext,
  PluginVerifiedConnectionResolution,
} from './types.js';
export {
  createPluginIosApplyContext,
  createPluginIosPlanContext,
  createStandalonePluginReadContext,
} from './standalone-context.js';

/**
 * Create a read-only, provider-scoped context for cooperative plugins (used by `hv_logs`).
 *
 * Trust boundary note: in-process plugins run with the local user's Node privileges.
 * This context enforces least-privilege API scoping for cooperative plugins rather
 * than acting as an adversarial sandbox against untrusted code.
 */
export function createPluginReadContext(
  ctx: CommandContext,
  allowedProviders: ReadonlySet<string>
): PluginReadContext {
  const assertAllowedProvider = (provider: string) => {
    if (!allowedProviders.has(provider)) {
      throw new Error(`Plugin attempted to access undeclared provider "${provider}".`);
    }
  };

  return {
    listConnections(provider?: string): PluginConnectionSummary[] {
      if (provider !== undefined) assertAllowedProvider(provider);
      return ctx.repos.connections
        .findAll()
        .filter((entry) => allowedProviders.has(entry.provider) && (provider === undefined || entry.provider === provider))
        .map((entry) => ({
          id: entry.id,
          provider: entry.provider,
          scope: entry.scope,
          status: entry.status,
        }));
    },

    decryptConnection<T = Record<string, unknown>>(connection: PluginConnectionSummary): PluginDecryptedCredentials<T> {
      assertAllowedProvider(connection.provider);
      const record = ctx.repos.connections.findById(connection.id);
      if (!record || record.provider !== connection.provider) return { kind: 'unreadable' };
      try {
        return { kind: 'ok', credentials: ctx.secretStore.decryptObject<T>(record.credentialsEncrypted) };
      } catch {
        return { kind: 'unreadable' };
      }
    },

    resolveVerifiedConnection<T = Record<string, unknown>>(
      provider: string,
      scopeHint?: string
    ): PluginVerifiedConnectionResolution<T> {
      assertAllowedProvider(provider);
      const record = ctx.repos.connections.findPreferredMatch(provider, scopeHint);
      if (!record) {
        return {
          kind: 'missing',
          error: `No verified ${provider} connection found. ${formatConnectionGuidance(provider, { scope: scopeHint })}`,
        };
      }
      const summary: PluginConnectionSummary = {
        id: record.id,
        provider: record.provider,
        scope: record.scope,
        status: record.status,
      };
      if (record.status !== 'verified') {
        return {
          kind: 'unverified',
          error: connectionVerificationMessage(record),
          connection: summary,
        };
      }
      try {
        return {
          kind: 'ok',
          credentials: ctx.secretStore.decryptObject<T>(record.credentialsEncrypted),
          connection: summary,
        };
      } catch {
        return {
          kind: 'unreadable',
          error: `Saved ${provider} connection could not be decrypted. Reconnect it before continuing.`,
          connection: summary,
        };
      }
    },

    resolveProject(projectRef?: string) {
      const project = projectRef
        ? ctx.resolveProjectOrThrow({ project: projectRef, readOnly: true })
        : ctx.resolveProject({ readOnly: true });
      if (!project) return null;
      return {
        id: project.id,
        name: project.name,
        ...(project.gitRemoteUrl ? { gitRemoteUrl: project.gitRemoteUrl } : {}),
      };
    },

    inspectEnvironment(projectIdOrName: string, environmentName: string): PluginEnvironmentInspection {
      const project = ctx.resolveProject({ project: projectIdOrName, readOnly: true });
      if (!project) return { hasSpec: false, exists: false, availableEnvironments: [] };
      const spec = new SpecStore().inspect(project);
      if (!spec) return { hasSpec: false, exists: false, availableEnvironments: [] };
      const availableEnvironments = Object.keys(spec.environments);
      if (!Object.hasOwn(spec.environments, environmentName)) {
        return { hasSpec: true, exists: false, availableEnvironments };
      }
      return {
        hasSpec: true,
        exists: true,
        production: spec.environments[environmentName]!.production,
        availableEnvironments,
      };
    },

    connectionSetupOptions(provider, context) {
      assertAllowedProvider(provider);
      return connectionSetupOptions(provider, context);
    },

    connectionVerificationMessage(connection) {
      assertAllowedProvider(connection.provider);
      return connectionVerificationMessage(connection);
    },

    redactExactValues,
    requestingAgent,
  };
}

/**
 * Create a connection-capable context for `hv_connections action="connect"`.
 * Derives a host-owned paste-page cache key isolated per plugin, provider, and scope.
 */
export function createPluginConnectContext(
  ctx: CommandContext,
  pluginName: string,
  allowedProviders: ReadonlySet<string>
): PluginConnectContext {
  const base = createPluginReadContext(ctx, allowedProviders);
  const assertAllowedProvider = (provider: string) => {
    if (!allowedProviders.has(provider)) {
      throw new Error(`Plugin attempted to access undeclared provider "${provider}".`);
    }
  };

  return {
    ...base,

    async saveVerifiedConnection(params) {
      assertAllowedProvider(params.provider);
      const registered = providerRegistry.get(params.provider);
      if (!registered) {
        return { ok: false, error: `Provider "${params.provider}" is not registered.` };
      }
      const parsed = registered.metadata.credentialsSchema.safeParse(params.credentials);
      if (!parsed.success) {
        return { ok: false, error: `Invalid ${params.provider} credentials: ${parsed.error.issues[0]?.message ?? 'schema validation failed'}.` };
      }
      // Verify live with the provider adapter BEFORE persisting or overwriting any saved connection (OWASP A01/A07).
      const adapter = registered.factory(parsed.data) as { verify?: () => Promise<{ success: boolean; error?: string }> };
      if (!adapter || typeof adapter.verify !== 'function') {
        return { ok: false, error: `Provider "${params.provider}" does not implement credential verification.` };
      }
      let check: { success: boolean; error?: string };
      try {
        check = await adapter.verify();
      } catch (error) {
        return { ok: false, error: describeError(error) };
      }
      if (!check.success) {
        return { ok: false, error: check.error ?? `${params.provider} rejected the supplied credentials.` };
      }
      const saved = await saveConnection(
        params.provider,
        parsed.data as Record<string, unknown>,
        params.scope,
        { credentialsSource: params.credentialsSource ?? 'plugin' }
      );
      if (!saved.success || !saved.connection) {
        return { ok: false, error: saved.error ?? `Hypervibe could not save the ${params.provider} connection.` };
      }
      new ConnectionRepository().updateStatus(saved.connection.id, 'verified');
      return { ok: true, id: saved.connection.id };
    },

    async servePastePage(params) {
      assertAllowedProvider(params.provider);
      const { context, requiredCredentialKeys, ...pasteParams } = params;
      const hostOwnedKey = `plugin:${pluginName}:${params.provider}:${params.scope || 'default'}`;
      const result = await servePastePage({
        ...pasteParams,
        key: hostOwnedKey,
      });
      if (result.status !== 'waiting') return result;
      const setup = connectionSetupDetails(params.provider, {
        ...(params.scope ? { scope: params.scope } : {}),
        ...(context?.project ? { project: context.project } : {}),
        ...(context?.environment ? { environment: context.environment } : {}),
        ...(requiredCredentialKeys?.length ? { requiredCredentialKeys } : {}),
      });
      return { ...result, connectionSetup: setup };
    },
  };
}

/**
 * Create a scoped command execution context for plugin-contributed MCP/CLI commands.
 */
export function createPluginCommandContext(
  ctx: CommandContext,
  allowedProviders: ReadonlySet<string>,
  options: { allowAppStoreSubmit?: boolean } = {}
): PluginCommandContext {
  const base = createPluginReadContext(ctx, allowedProviders);
  return {
    ...base,
    commandSuccess,
    commandError,
    throwError(code, message, errOptions): never {
      throw new HvError(code, message, errOptions);
    },
    describeError,
    ignoredOptionWarnings,
    ...(options.allowAppStoreSubmit
      ? {
        submitAppStoreRelease: async (input) => {
          const { submitAppStoreRelease } = await import('../application/appstore-submit.js');
          return submitAppStoreRelease(ctx, input);
        },
      }
      : {}),
  };
}
