import type { Connection } from '../entities/connection.entity.js';
import { normalizeGitRemoteIdentity } from '../../lib/git-remote.js';

export const DEFAULT_GCP_REGION = 'us-central1';

/** Keep repository-default Google credentials separate from an explicitly selected project. */
export function gcpConnectionScope(repository: string, gcpProjectId?: string): string {
  return gcpProjectId ? `${repository}#gcp:${gcpProjectId}` : repository;
}

export const GCP_PROJECT_ID_PATTERN = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

/** Verify both the connection's target and the native identity carried by a service-account key. */
export function gcpCredentialsMatchProject(credentials: Record<string, unknown>, projectId: string,
  options: { allowLegacyKey?: boolean } = {},
): boolean {
  if (credentials?.projectId !== projectId || !GCP_PROJECT_ID_PATTERN.test(projectId)) return false;
  const emailPattern = new RegExp(`^[a-z][a-z0-9-]{4,28}[a-z0-9]@${projectId}\\.iam\\.gserviceaccount\\.com$`);
  if (credentials.project_id !== undefined && credentials.project_id !== projectId) return false;
  if (credentials.client_email !== undefined && (typeof credentials.client_email !== 'string' || !emailPattern.test(credentials.client_email))) return false;
  if (credentials.credentials === undefined) return true;
  if (typeof credentials.credentials !== 'string') return false;
  try {
    const account = JSON.parse(credentials.credentials);
    if (!account || typeof account !== 'object' || Array.isArray(account)) return false;
    if (account.project_id !== undefined && account.project_id !== projectId) return false;
    if (options.allowLegacyKey) {
      // Older repository connections may omit the native project or use another email format.
      return typeof account.client_email !== 'string' || !account.client_email.endsWith('.iam.gserviceaccount.com')
        || emailPattern.test(account.client_email);
    }
    return account.type === 'service_account' && account.project_id === projectId
      && typeof account.client_email === 'string' && emailPattern.test(account.client_email);
  } catch {
    return false;
  }
}

/**
 * An explicit project connection always wins, including one that needs repair.
 * Only a verified deployment key for this exact repository and native project can fill an empty slot.
 */
export function findPinnedGcpConnection(
  connections: { findByProviderAndScope(provider: string, scope: string): Connection | null },
  secrets: { decryptObject<T>(encrypted: string): T }, providers: readonly string[], remote: string | undefined, projectId: string,
  allowRepositoryDefault = true,
) {
  if (!remote || !/^(?:(?:https?|git|ssh):\/\/|(?:git@)?github\.com:)/i.test(remote.trim())) return null;
  const repository = /^github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/.exec(normalizeGitRemoteIdentity(remote) ?? '')?.[1];
  if (!repository || !GCP_PROJECT_ID_PATTERN.test(projectId)) return null;
  for (const provider of providers) {
    const scoped = connections.findByProviderAndScope(provider, gcpConnectionScope(repository, projectId));
    if (scoped) return scoped;
  }
  if (!allowRepositoryDefault) return null;
  for (const provider of providers) {
    if (provider !== 'cloudrun' && provider !== 'cloudsql') continue;
    const connection = connections.findByProviderAndScope(provider, repository);
    if (connection?.status !== 'verified') continue;
    try {
      const credentials = secrets.decryptObject<Record<string, unknown>>(connection.credentialsEncrypted);
      if (typeof credentials?.credentials === 'string' && gcpCredentialsMatchProject(credentials, projectId)) return connection;
    } catch {
      // Unreadable credentials cannot establish the repository key's native identity.
    }
  }
  return null;
}

export function recordedGcpProjectId(bindings: Record<string, unknown> | undefined): string | undefined {
  return bindings?.provider === 'cloudrun' && typeof bindings.projectId === 'string' && GCP_PROJECT_ID_PATTERN.test(bindings.projectId)
    ? bindings.projectId : undefined;
}

/** A recorded provider, project, or region cannot move as part of Google project setup. */
export function gcpEnvironmentBindingConflict(
  bindings: Record<string, unknown> | undefined,
  projectId: string | undefined,
  region: string,
  repositoryDefault?: { project: string; environment: string },
): string | undefined {
  if (!bindings) return undefined;
  if (bindings.provider !== undefined && bindings.provider !== 'cloudrun') {
    return 'This environment is already bound to a different hosting provider.';
  }
  if (projectId !== undefined && bindings.projectId !== undefined && bindings.projectId !== projectId) {
    const recorded = recordedGcpProjectId(bindings);
    if (recorded && repositoryDefault) {
      const patch = { environments: { [repositoryDefault.environment]: { hosting: { gcpProjectId: recorded } } } };
      return `Environment ${repositoryDefault.environment} is bound to Google Cloud project ${recorded}. Its saved setup uses the repository default, which selects a different project. To keep the bound project, run hv_spec project=${JSON.stringify(repositoryDefault.project)} spec=${JSON.stringify(patch)} and retry.`;
    }
    const boundProject = typeof bindings.projectId === 'string' && GCP_PROJECT_ID_PATTERN.test(bindings.projectId)
      ? `Google Cloud project ${bindings.projectId}` : 'a different Google Cloud project';
    return `This environment is already bound to ${boundProject}. Choose a separate migration target to change projects.`;
  }
  if ([bindings.environmentId, bindings.region].some(value => value !== undefined && value !== region)) {
    return 'This environment is already bound to a different Google Cloud region.';
  }
  return undefined;
}
