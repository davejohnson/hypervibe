import { ignoredOptionWarnings } from '../application/command-options.js';
import type { CommandContext } from '../application/context.js';
import { servePastePage } from '../application/local-paste-page.js';
import { requestingAgent } from '../application/requesting-agent.js';
import { commandError, commandSuccess, describeError, HvError } from '../application/results.js';
import { normalizeConnectionScope } from '../domain/entities/connection.entity.js';
import { providerRegistry } from '../domain/registry/provider.registry.js';
import { connectionSetupDetails, connectionSetupOptions, connectionVerificationMessage, formatConnectionGuidance } from '../domain/services/connection-guidance.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import { redactExactValues } from '../utils/redact-exact-values.js';
import { redactSensitiveString } from '../utils/redact-sensitive-string.js';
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
      // Snapshot primitive inputs once so caller mutation during async verification cannot switch providers or scopes.
      const provider = String(params.provider);
      const credentialsSource = params.credentialsSource ?? 'plugin';
      assertAllowedProvider(provider);
      const registered = providerRegistry.get(provider);
      if (!registered) {
        return { ok: false, error: `Provider "${provider}" is not registered.` };
      }
      const normalizedScope = normalizeConnectionScope(params.scope) ?? undefined;
      const secretValues: string[] = [];
      const collectSecrets = (value: unknown): void => {
        if (typeof value === 'string' && value.length > 0) secretValues.push(value);
        else if (value && typeof value === 'object') Object.values(value).forEach(collectSecrets);
      };
      // Collect raw credentials BEFORE schema parsing so custom validator messages can never disclose secrets.
      collectSecrets(params.credentials);
      const scrub = (text: string): string => redactSensitiveString(redactExactValues(text, secretValues));

      const parsed = registered.metadata.credentialsSchema.safeParse(params.credentials);
      if (!parsed.success) {
        return { ok: false, error: scrub(`Invalid ${provider} credentials: ${parsed.error.issues[0]?.message ?? 'schema validation failed'}.`) };
      }
      collectSecrets(parsed.data);

      // Snapshot the current row BEFORE awaiting live provider verification so a concurrent
      // credential rotation or replacement cannot be overwritten or misattributed (OWASP A08).
      const expectedConnection = ctx.repos.connections.findByProviderAndScope(provider, normalizedScope ?? null);

      // Verify live with the provider adapter (including scope and async factory support)
      // BEFORE persisting or marking verified (OWASP A01/A07).
      let adapter: { verify?: (scope?: string) => Promise<unknown> };
      try {
        adapter = await registered.factory(parsed.data) as {
          verify?: (scope?: string) => Promise<unknown>;
        };
      } catch (error) {
        return { ok: false, error: scrub(describeError(error)) };
      }
      if (!adapter || typeof adapter.verify !== 'function') {
        return { ok: false, error: `Provider "${provider}" does not implement credential verification.` };
      }
      let check: unknown;
      try {
        check = await adapter.verify(normalizedScope);
      } catch (error) {
        return { ok: false, error: scrub(describeError(error)) };
      }
      if (!check || typeof check !== 'object' || (check as { success?: unknown }).success !== true) {
        const rawError = check && typeof check === 'object' && typeof (check as { error?: unknown }).error === 'string'
          ? (check as { error: string }).error
          : `${provider} rejected the supplied credentials.`;
        return { ok: false, error: scrub(rawError) };
      }

      if (typeof params.verifyExtra === 'function') {
        let extra: { ok: true } | { ok: false; error: string };
        try {
          extra = await params.verifyExtra();
        } catch (error) {
          return { ok: false, error: scrub(describeError(error)) };
        }
        if (!extra || extra.ok !== true) {
          return { ok: false, error: scrub(extra?.error || `${provider} rejected the supplied credentials.`) };
        }
      }

      // Recheck exact provider registration identity immediately before persisting so a plugin
      // removed or replaced while verification was in flight cannot save credentials (OWASP A01).
      if (providerRegistry.get(provider) !== registered) {
        return { ok: false, error: `Provider "${provider}" is no longer active.` };
      }

      // Encrypt the exact verified parsed payload (without re-running schema transforms) and commit
      // atomically with status='verified' only if the connection snapshot is unchanged.
      const encoded = registered.credentialStorage ? registered.credentialStorage.encode(parsed.data) : parsed.data;
      const credentialsEncrypted = ctx.secretStore.encryptObject(encoded);
      const saved = ctx.repos.connections.upsertVerifiedIfUnchanged(
        { provider, scope: normalizedScope ?? null, credentialsEncrypted },
        expectedConnection,
        {
          action: 'connection.verified',
          resourceType: 'connection',
          details: redactExactValues({
            provider,
            scope: normalizedScope ?? null,
            credentialsSource,
          }, secretValues),
        }
      );
      if (!saved) {
        return {
          ok: false,
          conflict: true,
          error: `The saved ${provider} connection changed during verification. Retry against its current state.`,
        };
      }
      const rawWarning = typeof (check as { warning?: unknown }).warning === 'string'
        ? scrub((check as { warning: string }).warning)
        : undefined;
      return { ok: true, id: saved.id, ...(rawWarning ? { warning: rawWarning } : {}) };
    },

    async servePastePage(params) {
      assertAllowedProvider(params.provider);
      const { context, requiredCredentialKeys, setupScope, ...pasteParams } = params;
      const hostOwnedKey = `plugin:${pluginName}:${params.provider}:${params.scope || 'default'}`;
      const result = await servePastePage({
        ...pasteParams,
        key: hostOwnedKey,
      });
      if (result.status !== 'waiting') return result;
      const guidanceScope = setupScope ?? params.scope;
      const setup = connectionSetupDetails(params.provider, {
        ...(guidanceScope ? { scope: guidanceScope } : {}),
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
