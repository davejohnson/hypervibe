import { isDeepStrictEqual } from 'node:util';
import {
  auditSafeDiagnostic,
  classifyErrorToDiagnostic,
  failureDiagnosticSchema,
  redactDiagnostic,
  type FailureDiagnostic,
} from '../errors/failure-diagnostic.js';
import { ConnectionRepository } from '../../adapters/db/repositories/connection.repository.js';
import { AuditRepository } from '../../adapters/db/repositories/audit.repository.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import { providerRegistry } from '../registry/provider.registry.js';
import { secretManagerRegistry } from '../registry/secretmanager.registry.js';
import { githubCiDeployPermissionProblem } from './ci-deploy.service.js';
import { normalizeConnectionScope, type Connection } from '../entities/connection.entity.js';
import { collectSecretStrings, redactExactValues } from '../../utils/redact-exact-values.js';
import { redactSensitiveString } from '../../utils/redact-sensitive-string.js';

const connectionRepo = new ConnectionRepository();
const auditRepo = new AuditRepository();

export interface SaveConnectionOutcome {
  success: boolean;
  error?: string;
  connection?: {
    id: string;
    provider: string;
    scope: string | null;
    status: string;
    createdAt: Date;
  };
  dependenciesInstalled?: string[];
  dependencyErrors?: string[];
  /** A secondary update was verified before the atomic write; do not verify destructively afterward. */
  verification?: Extract<VerifyConnectionOutcome, { kind: 'verified' }>;
}

const suppliedStrings = (value: unknown): string[] => typeof value === 'string' ? [value]
  : value && typeof value === 'object' ? Object.values(value).flatMap(suppliedStrings) : [];

/**
 * Validate, encrypt, and upsert provider credentials for hv_connections.
 * Runs provider dependency
 * installation hooks and writes an audit entry.
 */
export async function saveConnection(
  provider: string,
  credentials: Record<string, unknown>,
  scope?: string,
  options: { expectedConnection?: Connection | null; credentialsSource?: string; credentialsRef?: string; credentialsKey?: string; credentialsMap?: Record<string, string>;
    credentialsResolution?: Record<string, { resolvedRef: string; sourceKey?: string; sourceField?: string }> } = {}
): Promise<SaveConnectionOutcome> {
  scope = normalizeConnectionScope(scope) ?? undefined;
  const secretStore = getSecretStore();
  const registeredProvider = providerRegistry.get(provider);
  const storage = registeredProvider?.credentialStorage;
  const sourceDetails = {
    provider, scope: scope || null,
    ...(options.credentialsSource ? { credentialsSource: options.credentialsSource } : {}),
    ...(options.credentialsRef ? { credentialsRef: options.credentialsRef } : {}),
    ...(options.credentialsKey ? { credentialsKey: options.credentialsKey } : {}),
    ...(options.credentialsMap ? { credentialsMap: options.credentialsMap } : {}),
    ...(options.credentialsResolution ? { credentialsResolution: options.credentialsResolution } : {}),
  };

  const updater = registeredProvider?.credentialUpdate;
  if (updater?.matches(credentials)) {
    // Never inherit another repository, wildcard, or unverified primary.
    const existing = connectionRepo.findByProviderAndScope(provider, scope || null);
    if (!existing || existing.status !== 'verified') return { success: false,
      error: 'A secondary credential update requires an existing verified connection at this exact provider scope.' };
    const privateValues = suppliedStrings(credentials);
    try {
      const stored = secretStore.decryptObject<Record<string, unknown>>(existing.credentialsEncrypted);
      const current = storage ? storage.decode(stored) : stored;
      privateValues.push(...updater.secretKeys.flatMap(key => suppliedStrings(current[key])));
      const currentValidation = providerRegistry.validateCredentials(provider, current);
      if (!currentValidation.success || !currentValidation.data || typeof currentValidation.data !== 'object'
        || Array.isArray(currentValidation.data)) return { success: false, error: 'The existing primary credential shape is invalid. It was preserved.' };
      const proposed = await updater.prepare({ existing: currentValidation.data as Record<string, unknown>, supplied: credentials, scope: existing.scope });
      if (!proposed.success) return redactExactValues({ success: false, error: proposed.error }, privateValues);
      const merged = providerRegistry.validateCredentials(provider, proposed.credentials);
      if (!merged.success || !merged.data || typeof merged.data !== 'object' || Array.isArray(merged.data) || proposed.credentialKeys.length === 0
        || proposed.credentialKeys.some(key => !Object.hasOwn(credentials, key))) return { success: false,
        error: 'The secondary credential update did not preserve a valid connection. Nothing was written.' };
      // A secondary update preserves stored fields outside the current provider schema.
      const next = { ...current, ...merged.data };
      const nextStored = storage ? storage.encode(next) : next;
      const unchanged = !proposed.primaryVerified && isDeepStrictEqual(stored, nextStored);
      const encrypted = unchanged ? existing.credentialsEncrypted : secretStore.encryptObject(nextStored);
      const connection = connectionRepo.updateVerifiedCredentialsIfUnchanged(existing, encrypted, {
        action: 'connection.credentials.updated', resourceType: 'connection', resourceId: existing.id,
        details: redactExactValues({ ...sourceDetails, credentialKeys: proposed.credentialKeys }, privateValues),
      }, proposed.primaryVerified);
      if (!connection) return { success: false, error: 'The connection changed during credential verification. Nothing was overwritten; retry against its current identity.' };
      return redactExactValues({ success: true,
        connection: { id: connection.id, provider: connection.provider, scope: connection.scope,
          status: connection.status, createdAt: connection.createdAt },
        verification: { kind: 'verified', message: unchanged ? 'The supplied settings already match the saved connection.' : proposed.message,
          data: { updatedCredentialKeys: unchanged ? [] : proposed.credentialKeys } },
      }, privateValues);
    } catch {
      return { success: false, error: 'The secondary credential update could not complete. The existing connection was preserved.' };
    }
  }

  // Validate credentials using the provider's schema. Secret managers
  // (aws-secrets, stripe-projects) live in their own registry.
  const isSecretManager = !providerRegistry.get(provider) && secretManagerRegistry.has(provider);
  const validation = isSecretManager
    ? secretManagerRegistry.validateCredentials(provider, credentials)
    : providerRegistry.validateCredentials(provider, credentials);
  if (!validation.success) {
    const privateValues = collectSecretStrings(credentials);
    return { success: false, error: redactSensitiveString(redactExactValues(validation.error!, privateValues)) };
  }

  // Encrypt credentials
  const credentialsEncrypted = secretStore.encryptObject(storage ? storage.encode(validation.data) : validation.data);

  // Upsert connection
  const input = { provider, scope: scope || null, credentialsEncrypted };
  const connection = options.expectedConnection === undefined ? connectionRepo.upsert(input)
    : connectionRepo.upsertIfUnchanged(input, options.expectedConnection);
  if (!connection) return { success: false, error: 'The saved connection changed during setup. Preview its current access before retrying.' };

  // Run provider dependency installation if needed
  let depsResult: { installed: string[]; errors: string[] } | undefined;
  if (registeredProvider?.ensureDependencies) {
    depsResult = await registeredProvider.ensureDependencies();
  }

  auditRepo.create({
    action: 'connection.created',
    resourceType: 'connection',
    resourceId: connection.id,
    details: redactExactValues(sourceDetails, suppliedStrings(credentials)),
  });

  return {
    success: true,
    connection: {
      id: connection.id,
      provider: connection.provider,
      scope: connection.scope,
      status: connection.status,
      createdAt: connection.createdAt,
    },
    ...(depsResult?.installed.length ? { dependenciesInstalled: depsResult.installed } : {}),
    ...(depsResult?.errors.length ? { dependencyErrors: depsResult.errors } : {}),
  };
}

export type VerifyConnectionOutcome =
  | { kind: 'not_found'; error: string }
  | { kind: 'unknown_provider'; error: string }
  | { kind: 'changed'; error: string }
  | { kind: 'verified'; message: string; data: Record<string, unknown> }
  | { kind: 'failed'; error: string; diagnostic?: FailureDiagnostic }
  | { kind: 'threw'; error: string; diagnostic?: FailureDiagnostic };

/**
 * Verify a stored provider connection by instantiating its adapter and
 * calling verify() for hv_connections action="verify". Updates the
 * connection status and writes audit entries.
 */
export async function verifyConnection(provider: string, scope?: string): Promise<VerifyConnectionOutcome> {
  scope = normalizeConnectionScope(scope) ?? undefined;
  const connection = connectionRepo.findByProviderAndScope(provider, scope || null);

  const scopeDisplay = scope || 'global';
  if (!connection) {
    return {
      kind: 'not_found',
      error: `No connection found for provider: ${provider} (${scopeDisplay}).`,
    };
  }

  const secretStore = getSecretStore();
  const registeredProvider = providerRegistry.get(provider);
  const suppliedValues: string[] = [];
  const collectSuppliedValues = (value: unknown): void => {
    if (typeof value === 'string') {
      suppliedValues.push(value);
      // Service-account credentials may themselves be serialized JSON.
      if (/^[\[{]/.test(value.trim())) {
        try { collectSuppliedValues(JSON.parse(value)); } catch { /* Ordinary scalar credential. */ }
      }
    } else if (value && typeof value === 'object') {
      Object.values(value).forEach(collectSuppliedValues);
    }
  };
  const readCredentials = () => {
    const credentials = secretStore.decryptObject<Record<string, unknown>>(connection.credentialsEncrypted);
    collectSuppliedValues(credentials);
    return credentials;
  };
  const scrubValue = <T>(value: T): T => {
    const exactScrubbed = redactExactValues(value, suppliedValues);
    const scrubPatterns = (node: unknown): unknown => {
      if (typeof node === 'string') return redactSensitiveString(node);
      if (Array.isArray(node)) return node.map(scrubPatterns);
      if (node && typeof node === 'object') {
        return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, scrubPatterns(v)]));
      }
      return node;
    };
    return scrubPatterns(exactScrubbed) as T;
  };
  const scrubDiagnostic = (diagnostic: FailureDiagnostic): FailureDiagnostic =>
    redactDiagnostic(diagnostic, (text) => redactSensitiveString(redactExactValues(text, suppliedValues)));
  const registeredSecretManager = !registeredProvider ? secretManagerRegistry.get(provider) : undefined;
  const finish = (outcome: Extract<VerifyConnectionOutcome, { kind: 'verified' | 'failed' | 'threw' }>,
    auditDetails?: Record<string, unknown>, enriched?: Record<string, unknown>): VerifyConnectionOutcome => {
    // Recheck exact registration identity before persisting so a plugin removed or replaced
    // while verification was in flight cannot mutate connection status (OWASP A01).
    if (registeredProvider && providerRegistry.get(provider) !== registeredProvider) {
      return { kind: 'changed', error: `Provider "${provider}" is no longer active. Verify again once the provider is restored.` };
    }
    if (registeredSecretManager && secretManagerRegistry.get(provider) !== registeredSecretManager) {
      return { kind: 'changed', error: `Secret manager "${provider}" is no longer active. Verify again once it is restored.` };
    }
    const status = outcome.kind === 'verified' ? 'verified' : 'failed';
    const safeOutcome: Extract<VerifyConnectionOutcome, { kind: 'verified' | 'failed' | 'threw' }> =
      outcome.kind !== 'verified' && outcome.diagnostic
        ? { ...outcome, diagnostic: scrubDiagnostic(outcome.diagnostic) }
        : outcome;
    const safeAuditDetails = auditDetails
      ? {
          ...auditDetails,
          ...('diagnostic' in safeOutcome && safeOutcome.diagnostic
            ? { diagnostic: auditSafeDiagnostic(safeOutcome.diagnostic) }
            : {}),
        }
      : undefined;
    try {
      const stored = enriched && (registeredProvider?.credentialStorage?.encode(enriched) ?? enriched);
      const encrypted = stored ? secretStore.encryptObject(stored) : connection.credentialsEncrypted;
      const saved = connectionRepo.recordVerificationIfUnchanged(connection, status, encrypted, safeAuditDetails && {
        action: `connection.${status}`, resourceType: 'connection', resourceId: connection.id,
        details: scrubValue({ provider, scope: scope || null, ...safeAuditDetails }),
      });
      if (!saved) return { kind: 'changed', error: 'The connection changed during verification. Verify the current connection to refresh its status.' };
    } catch {
      return { kind: 'threw', error: 'The verification result could not be saved. Retry verification against the current connection.' };
    }
    return scrubValue(safeOutcome);
  };

  // Secret managers verify through their own registry/adapter interface.
  if (!registeredProvider && registeredSecretManager) {
    try {
      const decryptedCreds = readCredentials();
      const adapter = registeredSecretManager.factory(decryptedCreds);
      await adapter.connect(decryptedCreds);
      const result = await adapter.verify();
      if (result.success) {
        return finish({
          kind: 'verified',
          message: `${provider} connection (${scopeDisplay}) verified${result.identity ? ` as ${result.identity}` : ''}`,
          data: { ...(result.identity ? { identity: result.identity } : {}) },
        }, {});
      }
      const parsedDiag = failureDiagnosticSchema.safeParse((result as { diagnostic?: unknown }).diagnostic);
      const diagnostic = parsedDiag.success ? parsedDiag.data : undefined;
      return finish({
        kind: 'failed',
        error: result.error ?? 'Verification failed',
        ...(diagnostic ? { diagnostic } : {}),
      }, diagnostic ? { diagnostic: auditSafeDiagnostic(diagnostic) } : undefined);
    } catch (error) {
      const diagnostic = classifyErrorToDiagnostic(error, { provider, operation: 'verify' });
      return finish({
        kind: 'threw',
        error: error instanceof Error ? error.message : String(error),
        diagnostic,
      }, { diagnostic: auditSafeDiagnostic(diagnostic) });
    }
  }

  if (!registeredProvider) {
    return { kind: 'unknown_provider', error: `Unknown provider: ${provider}` };
  }

  try {
    const decryptedCreds = readCredentials();
    const adapter = await registeredProvider.factory(decryptedCreds);

    // Check if adapter has a verify method
    if (typeof (adapter as { verify?: () => Promise<unknown> }).verify !== 'function') {
      // For providers without verify (like local, tunnel), just mark as verified
      return finish({
        kind: 'verified',
        message: `${provider} connection (${scopeDisplay}) saved`,
        data: {},
      });
    }

    // Call verify on the adapter
    const result = await (adapter as {
      verify: (scope?: string) => Promise<{
        success: boolean;
        error?: string;
        email?: string;
        accountId?: string;
        zones?: string[];
        version?: string;
        warning?: string;
        login?: string;
        scopes?: string[];
        workspaceId?: string;
        workspaces?: Array<{ id: string; name?: string }>;
        tokenKind?: 'user' | 'account' | 'unknown';
        diagnostic?: unknown;
      }>
    }).verify(scope || undefined);

    if (result.success) {
      let enriched: Record<string, unknown> | undefined;
      if (provider === 'railway' && result.workspaceId && !decryptedCreds.workspaceId) {
        enriched = { ...decryptedCreds, workspaceId: result.workspaceId };
      } else if (provider === 'github' && result.login && result.login !== decryptedCreds.login) {
        enriched = { ...decryptedCreds, login: result.login };
      } else if (provider === 'cloudflare' && result.tokenKind && result.tokenKind !== decryptedCreds.apiTokenKind) {
        enriched = { ...decryptedCreds, apiTokenKind: result.tokenKind };
      }

      const displayName = registeredProvider.metadata.displayName;
      let message = `${displayName} connection (${scopeDisplay}) verified successfully`;
      if (result.email) {
        message += ` for ${result.email}`;
      }
      if (result.version) {
        message += ` (v${result.version})`;
      }
      const githubPermissionProblem = provider === 'github'
        ? githubCiDeployPermissionProblem({ scopes: result.scopes }, { connectionScope: scope ?? null })
        : null;
      const warning = [
        result.warning,
        githubPermissionProblem?.hint,
      ].filter(Boolean).join(' ');

      return finish({
        kind: 'verified',
        message,
        data: {
          ...(result.email && { email: result.email }),
          ...(result.accountId && { accountId: result.accountId }),
          ...(result.version && { version: result.version }),
          ...(warning && { warning }),
          ...(result.login && { login: result.login }),
          ...(result.scopes && { scopes: result.scopes }),
          ...(result.workspaceId && { workspaceId: result.workspaceId }),
          ...(result.workspaces && result.workspaces.length > 0 && { workspaces: result.workspaces }),
        },
      }, { email: result.email, accountId: result.accountId, version: result.version }, enriched);
    } else {
      const errorMsg = `${registeredProvider.metadata.displayName} verification failed: ${result.error}.`;
      const parsedDiag = failureDiagnosticSchema.safeParse(result.diagnostic);
      const diagnostic = parsedDiag.success ? parsedDiag.data : undefined;
      return finish(
        { kind: 'failed', error: errorMsg, ...(diagnostic ? { diagnostic } : {}) },
        { reason: result.error, ...(diagnostic ? { diagnostic: auditSafeDiagnostic(diagnostic) } : {}) }
      );
    }
  } catch (error) {
    const diagnostic = classifyErrorToDiagnostic(error, { provider, operation: 'verify' });
    return finish(
      { kind: 'threw', error: `Verification failed: ${error}.`, diagnostic },
      { error: String(error), diagnostic: auditSafeDiagnostic(diagnostic) }
    );
  }
}

export interface DeleteConnectionOutcome {
  success: boolean;
  error?: string;
}

/** Delete a stored provider connection (shared by connection_delete and hv_connections). */
export function deleteConnection(provider: string, scope?: string): DeleteConnectionOutcome {
  scope = normalizeConnectionScope(scope) ?? undefined;
  const connection = connectionRepo.findByProviderAndScope(provider, scope || null);

  const scopeDisplay = scope || 'global';
  if (!connection) {
    return { success: false, error: `No connection found for provider: ${provider} (${scopeDisplay})` };
  }

  connectionRepo.deleteByProviderAndScope(provider, scope || null);

  auditRepo.create({
    action: 'connection.deleted',
    resourceType: 'connection',
    resourceId: connection.id,
    details: { provider, scope: scope || null },
  });

  return { success: true };
}
