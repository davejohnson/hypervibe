import { ConnectionRepository } from '../adapters/db/repositories/connection.repository.js';
import { EnvironmentRepository } from '../adapters/db/repositories/environment.repository.js';
import { ProjectRepository } from '../adapters/db/repositories/project.repository.js';
import { getSecretStore } from '../adapters/secrets/secret-store.js';
import { requestingAgent } from '../application/requesting-agent.js';
import {
  connectionSetupOptions,
  connectionVerificationMessage,
  formatConnectionGuidance,
} from '../domain/services/connection-guidance.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import { redactExactValues } from '../utils/redact-exact-values.js';
import type {
  PluginConnectionResolution,
  PluginConnectionSummary,
  PluginDecryptedCredentials,
  PluginEnvironmentInspection,
  PluginIosApplyContext,
  PluginIosPlanContext,
  PluginReadContext,
  PluginVerifiedConnectionResolution,
} from './types.js';

/**
 * Shared host-owned connection resolver used by both standalone and command-scoped
 * plugin contexts. Preserves exact scope casing, uses ConnectionRepository matching,
 * decrypts credentials safely, and attaches an onCredentialRejected callback.
 */
export function resolvePluginConnection<T = Record<string, unknown>>(
  connectionRepo: ConnectionRepository,
  secretStore: ReturnType<typeof getSecretStore>,
  assertAllowedProvider: (provider: string) => void,
  provider: string,
  options: { scope?: string; scopeHints?: string[]; verifiedOnly?: boolean; exactScope?: boolean } = {},
  isActive?: () => boolean
): PluginConnectionResolution<T> {
  assertAllowedProvider(provider);
  const verifiedOnly = options.verifiedOnly === true;
  const explicitScope = options.scope?.trim() || undefined;
  const rawHints = (options.scopeHints ?? []).map((hint) => hint.trim()).filter((hint) => hint.length > 0);
  // Explicit scope always takes precedence over fallback scopeHints.
  const combinedHints = explicitScope
    ? [explicitScope, ...rawHints.filter((hint) => hint !== explicitScope)]
    : rawHints;
  const hasHints = combinedHints.length > 0;
  const guidanceScope = explicitScope ?? combinedHints[0];

  const record = options.exactScope
    ? connectionRepo.findByProviderAndScope(provider, explicitScope && explicitScope.toLowerCase() !== 'global' ? explicitScope : null)
    : hasHints && rawHints.length > 0
      ? (verifiedOnly
        ? connectionRepo.findBestVerifiedMatchFromHints(provider, combinedHints)
        : connectionRepo.findBestMatchFromHints(provider, combinedHints))
      : (verifiedOnly
        ? connectionRepo.findPreferredMatch(provider, explicitScope)
        : connectionRepo.findBestMatch(provider, explicitScope));

  if (!record) {
    if (verifiedOnly && hasHints && rawHints.length > 0 && !options.exactScope) {
      const unverified = connectionRepo.findBestMatchFromHints(provider, combinedHints);
      if (unverified) {
        return {
          kind: 'unverified',
          error: connectionVerificationMessage(unverified),
          connection: {
            id: unverified.id,
            provider: unverified.provider,
            scope: unverified.scope,
            status: unverified.status,
          },
        };
      }
    }
    return {
      kind: 'missing',
      error: `No ${verifiedOnly ? 'verified ' : ''}${provider} connection found${guidanceScope ? ` for scope "${guidanceScope}"` : ''}. ${formatConnectionGuidance(provider, { scope: guidanceScope })}`,
    };
  }

  const summary: PluginConnectionSummary = {
    id: record.id,
    provider: record.provider,
    scope: record.scope,
    status: record.status,
  };
  if (verifiedOnly && record.status !== 'verified') {
    return {
      kind: 'unverified',
      error: connectionVerificationMessage(record),
      connection: summary,
    };
  }
  try {
    const rawOnRejected = connectionRepo.onCredentialRejected(record);
    return {
      kind: 'ok',
      credentials: secretStore.decryptObject<T>(record.credentialsEncrypted),
      connection: summary,
      // Revoked plugins must never mutate connection status after removal (OWASP A01).
      onCredentialRejected: () => (isActive && !isActive() ? false : rawOnRejected()),
    };
  } catch {
    return {
      kind: 'unreadable',
      error: `Saved ${provider} connection could not be decrypted. Reconnect it before continuing.`,
      connection: summary,
    };
  }
}

/**
 * Create a standalone read-only, provider-scoped context for plugin lifecycle
 * hooks that run outside a CommandContext (such as iOS plan/apply/CI/submission).
 *
 * Kept separate from runtime-context.ts so src/plugin/registry.ts does not
 * transitively pull provider adapters or connection-ops at module load time.
 */
export function createStandalonePluginReadContext(
  allowedProviders: ReadonlySet<string>,
  isActive?: () => boolean
): PluginReadContext {
  const connectionRepo = new ConnectionRepository();
  const projectRepo = new ProjectRepository();
  const secretStore = getSecretStore();

  const assertAllowedProvider = (provider: string) => {
    if (!allowedProviders.has(provider)) {
      throw new Error(`Plugin attempted to access undeclared provider "${provider}".`);
    }
  };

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
      const resolved = resolvePluginConnection<T>(connectionRepo, secretStore, assertAllowedProvider, provider, {
        ...(scopeHint !== undefined ? { scope: scopeHint } : {}),
        verifiedOnly: true,
      });
      if (resolved.kind === 'ok') {
        return { kind: 'ok', credentials: resolved.credentials, connection: resolved.connection };
      }
      return resolved;
    },

    resolveConnection<T = Record<string, unknown>>(
      provider: string,
      options?: { scope?: string; scopeHints?: string[]; verifiedOnly?: boolean; exactScope?: boolean }
    ): PluginConnectionResolution<T> {
      return resolvePluginConnection<T>(connectionRepo, secretStore, assertAllowedProvider, provider, options, isActive);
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
