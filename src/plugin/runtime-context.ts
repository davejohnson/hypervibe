import { ConnectionRepository } from '../adapters/db/repositories/connection.repository.js';
import type { CommandContext } from '../application/context.js';
import { servePastePage } from '../application/local-paste-page.js';
import { requestingAgent } from '../application/requesting-agent.js';
import { connectionSetupDetails, connectionSetupOptions, connectionVerificationMessage } from '../domain/services/connection-guidance.js';
import { saveConnection } from '../domain/services/connection-ops.service.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import { redactExactValues } from '../utils/redact-exact-values.js';
import type {
  PluginConnectionSummary,
  PluginDecryptedCredentials,
  PluginEnvironmentInspection,
  PluginRuntimeContext,
} from './types.js';

/**
 * Create a tightly-scoped runtime context for one plugin.
 * Every credential read, decryption, and write is restricted strictly to the
 * provider names declared by that plugin so a plugin cannot access another
 * provider's credentials (such as GCP, AWS, Azure, GitHub, or Stripe).
 */
export function createPluginRuntimeContext(
  ctx: CommandContext,
  allowedProviders: ReadonlySet<string>
): PluginRuntimeContext {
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

    async servePastePage(params) {
      assertAllowedProvider(params.provider);
      const { context, ...pasteParams } = params;
      const result = await servePastePage(pasteParams);
      if (result.status !== 'waiting') return result;
      const setup = connectionSetupDetails(params.provider, {
        ...(params.scope ? { scope: params.scope } : {}),
        ...(context?.project ? { project: context.project } : {}),
        ...(context?.environment ? { environment: context.environment } : {}),
      });
      return { ...result, connectionSetup: setup };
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
