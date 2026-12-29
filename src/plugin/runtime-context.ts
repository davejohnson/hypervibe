import { ConnectionRepository } from '../adapters/db/repositories/connection.repository.js';
import { EnvironmentRepository } from '../adapters/db/repositories/environment.repository.js';
import { ProjectRepository } from '../adapters/db/repositories/project.repository.js';
import { getSecretStore } from '../adapters/secrets/secret-store.js';
import { ignoredOptionWarnings } from '../application/command-options.js';
import type { CommandContext } from '../application/context.js';
import { servePastePage } from '../application/local-paste-page.js';
import { requestingAgent } from '../application/requesting-agent.js';
import { commandError, commandSuccess, describeError, HvError } from '../application/results.js';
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
  PluginIosApplyContext,
  PluginIosPlanContext,
  PluginReadContext,
  PluginVerifiedConnectionResolution,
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

/**
 * Standalone read-only context used by domain-level integration hooks (such as iOS plan/CI/submission)
 * where no full CommandContext is passed, while preserving strict provider-scoped credential access.
 */
export function createStandalonePluginReadContext(
  allowedProviders: ReadonlySet<string>
): PluginReadContext {
  const assertAllowedProvider = (provider: string) => {
    if (!allowedProviders.has(provider)) {
      throw new Error(`Plugin attempted to access undeclared provider "${provider}".`);
    }
  };
  const connectionRepo = new ConnectionRepository();
  const projectRepo = new ProjectRepository();
  const secretStore = getSecretStore();

  return {
    listConnections(provider?: string): PluginConnectionSummary[] {
      if (provider !== undefined) assertAllowedProvider(provider);
      return connectionRepo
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
      const record = connectionRepo.findById(connection.id);
      if (!record || record.provider !== connection.provider) return { kind: 'unreadable' };
      try {
        return { kind: 'ok', credentials: secretStore.decryptObject<T>(record.credentialsEncrypted) };
      } catch {
        return { kind: 'unreadable' };
      }
    },

    resolveVerifiedConnection<T = Record<string, unknown>>(
      provider: string,
      scopeHint?: string
    ): PluginVerifiedConnectionResolution<T> {
      assertAllowedProvider(provider);
      const record = connectionRepo.findPreferredMatch(provider, scopeHint);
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
          credentials: secretStore.decryptObject<T>(record.credentialsEncrypted),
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
      if (!projectRef) return null;
      const project = projectRepo.findByName(projectRef) ?? projectRepo.findById(projectRef);
      if (!project) return null;
      return {
        id: project.id,
        name: project.name,
        ...(project.gitRemoteUrl ? { gitRemoteUrl: project.gitRemoteUrl } : {}),
      };
    },

    inspectEnvironment(projectIdOrName: string, environmentName: string): PluginEnvironmentInspection {
      const project = projectRepo.findByName(projectIdOrName) ?? projectRepo.findById(projectIdOrName);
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
 * Read-only, target-bound context for iOS planning: can read ONLY `platformBindings.ios`
 * on the single target environment resolved by core, and cannot mutate any environment.
 */
export function createPluginIosPlanContext(
  allowedProviders: ReadonlySet<string>,
  targetEnvironmentId: string | null
): PluginIosPlanContext {
  const base = createStandalonePluginReadContext(allowedProviders);
  const envRepo = new EnvironmentRepository();

  const readRecord = (): Record<string, unknown> => {
    if (!targetEnvironmentId) return {};
    const environment = envRepo.findById(targetEnvironmentId);
    const raw = environment?.platformBindings?.ios;
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  };

  return {
    ...base,
    readIosBindings(): Record<string, unknown> {
      return readRecord();
    },
  };
}

/**
 * Writable, target-bound context for iOS apply: resolves the single target environment
 * for `(projectId, envName)` and allows reading/merging ONLY its `platformBindings.ios`.
 */
export function createPluginIosApplyContext(
  allowedProviders: ReadonlySet<string>,
  projectId: string,
  envName: string
): PluginIosApplyContext {
  const envRepo = new EnvironmentRepository();
  const resolveTargetId = (): string | null =>
    envRepo.findByProjectAndName(projectId, envName)?.id ?? null;
  const base = createStandalonePluginReadContext(allowedProviders);

  const readRecord = (environmentId: string | null): Record<string, unknown> => {
    if (!environmentId) return {};
    const environment = envRepo.findById(environmentId);
    const raw = environment?.platformBindings?.ios;
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  };

  return {
    ...base,
    readIosBindings(): Record<string, unknown> {
      return readRecord(resolveTargetId());
    },
    mergeIosBindings(patch: (current: Record<string, unknown>) => Record<string, unknown>): void {
      const environmentId = resolveTargetId();
      if (!environmentId) return;
      const next = patch(readRecord(environmentId));
      envRepo.updatePlatformBindings(environmentId, {
        ios: { ...next, updatedAt: new Date().toISOString() },
      });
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
