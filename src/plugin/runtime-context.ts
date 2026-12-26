import { ConnectionRepository } from '../adapters/db/repositories/connection.repository.js';
import type { CommandContext } from '../application/context.js';
import { servePastePage } from '../application/local-paste-page.js';
import { requestingAgent } from '../application/requesting-agent.js';
import { connectionSetupDetails, connectionSetupOptions, connectionVerificationMessage } from '../domain/services/connection-guidance.js';
import { saveConnection } from '../domain/services/connection-ops.service.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import { redactExactValues } from '../utils/redact-exact-values.js';
import type {
  PluginConnectContext,
  PluginConnectionSummary,
  PluginDecryptedCredentials,
  PluginEnvironmentInspection,
  PluginReadContext,
} from './types.js';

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
      const saved = await saveConnection(
        params.provider,
        params.credentials,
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
