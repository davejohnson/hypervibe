import type { Project } from '../../../domain/entities/project.entity.js';
import type { EngineDatabaseObservationOptions, IEngineDatabaseAccess } from '../../../domain/ports/engine-database-access.port.js';
import { AzureWorkloadDiagnostics } from './azure-diagnostics.client.js';
import type { Environment } from '../../../domain/entities/environment.entity.js';
import type { ProviderRuntimeLogsRequest } from '../../../domain/ports/provider-logs.port.js';
import { z } from 'zod';
import type { VerifyResult } from '../../../domain/ports/provider.port.js';
import { providerRegistry } from '../../../domain/registry/provider.registry.js';

/**
 * Hypervibe's own Azure access, created by one-time setup: the project's
 * deploy app (hypervibe-deploy-<project>) with a client secret, holding roles
 * on the project's resource group only. OpenTofu deploys as this identity.
 */
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const projectStateAccess = z.object({
  resourceGroup: z.string().regex(/^hv-state-[a-f0-9]{20}$/), clientId: uuid, principalId: uuid,
  clientSecret: z.string().min(16), clientSecretExpiresAt: z.string().datetime({ offset: true }),
}).strict();
export type AzureProjectStateAccess = z.infer<typeof projectStateAccess>;

export const AzureEngineCredentialsSchema = z.object({
  projectStateAccess: projectStateAccess.optional(),
  tenantId: uuid,
  subscriptionId: uuid,
  clientId: uuid,
  monitoringResourceProviders: z.literal(true).optional(),
  /** Object id of the deploy app's service principal (the database's Entra administrator). */
  deployPrincipalId: uuid,
  clientSecret: z.string().min(16),
  /** When Microsoft expires the secret; setup runs again before then. */
  clientSecretExpiresAt: z.string().datetime({ offset: true }),
  resourceGroup: z.string().regex(/^hv-[a-z0-9-]{1,60}$/),
  location: z.string().regex(/^[a-z][a-z0-9]{2,30}$/),
}).strict();
export type AzureEngineCredentials = z.infer<typeof AzureEngineCredentialsSchema>;

export type AzureDeployAccess = Pick<AzureEngineCredentials, 'tenantId' | 'subscriptionId' | 'clientId' | 'clientSecret' | 'resourceGroup'>;

type Fetch = typeof fetch;

class InvalidAzureClientSecret extends Error {}

/** A Resource Manager token for the deploy app (client credentials). */
export async function azureDeployToken(access: Pick<AzureDeployAccess, 'tenantId' | 'clientId' | 'clientSecret'>, fetchImpl: Fetch = fetch,
  signal = AbortSignal.timeout(20_000)): Promise<string> {
  const response = await fetchImpl(`https://login.microsoftonline.com/${access.tenantId}/oauth2/v2.0/token`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: access.clientId, client_secret: access.clientSecret, grant_type: 'client_credentials', scope: 'https://management.azure.com/.default' }).toString(),
    signal,
  });
  const body = (await response.json().catch(() => ({}))) as { access_token?: unknown; error?: string; error_codes?: unknown };
  if (response.ok && typeof body.access_token === 'string' && body.access_token) return body.access_token;
  const message = `Microsoft did not issue a deploy token (HTTP ${response.status}${body.error ? `, ${body.error}` : ''}).`;
  if ([400, 401].includes(response.status) && body.error === 'invalid_client' && Array.isArray(body.error_codes) &&
    body.error_codes.some(code => code === 7000215 || code === 7000222)) throw new InvalidAzureClientSecret(message);
  throw new Error(message);
}

/** A role failure, an unreadable group, and an Entra outage do not establish that a password is invalid. */
export async function inspectAzureCredential(access: AzureDeployAccess, fetchImpl: Fetch = fetch,
  checkGroup?: (group: Record<string, unknown>) => void): Promise<'verified' | 'invalid' | 'unknown'> {
  const scope = '/subscriptions/' + access.subscriptionId + '/resourceGroups/' + access.resourceGroup;
  try {
    const token = await azureDeployToken(access, fetchImpl);
    const read = await fetchImpl('https://management.azure.com' + scope + '?api-version=2021-04-01', {
      method: 'GET', headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(20_000),
    });
    if (read.status !== 200) return 'unknown';
    const group = await read.json() as Record<string, unknown>;
    if (typeof group?.id !== 'string' || group.id.toLowerCase() !== scope.toLowerCase()) return 'unknown';
    checkGroup?.(group);
    return 'verified';
  } catch (error) {
    return error instanceof InvalidAzureClientSecret ? 'invalid' : 'unknown';
  }
}

/**
 * Proves the stored secret signs in and can read the project's resource group.
 * New secrets and role assignments take up to a few minutes to apply.
 */
export async function verifyAzureDeployAccess(access: AzureDeployAccess, options: { fetchImpl?: Fetch; attempts?: number; delayMs?: number } = {}): Promise<{ ok: true } | { ok: false; message: string }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  let lastError = '';
  for (let attempt = 0; attempt < (options.attempts ?? 24); attempt++) {
    try {
      const token = await azureDeployToken(access, fetchImpl);
      const response = await fetchImpl(`https://management.azure.com/subscriptions/${access.subscriptionId}/resourceGroups/${access.resourceGroup}?api-version=2021-04-01`, {
        headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000),
      });
      if (response.ok) return { ok: true };
      lastError = `HTTP ${response.status} reading ${access.resourceGroup}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((done) => setTimeout(done, options.delayMs ?? 5000));
  }
  return { ok: false, message: `The deploy identity was not usable yet (${lastError}).` };
}

export class AzureEngineAdapter implements IEngineDatabaseAccess {
  readonly name = 'azure';
  readonly capabilities = { supportedBuilders: ['dockerfile'], supportedComponents: [], supportsAutoWiring: false, supportsHealthChecks: true };
  private credentials: AzureEngineCredentials | null = null;

  async connect(credentials: unknown): Promise<void> {
    this.credentials = AzureEngineCredentialsSchema.parse(credentials);
  }

  readProviderLogs(request: ProviderRuntimeLogsRequest) {
    if (!this.credentials) throw new Error('Not connected.');
    return new AzureWorkloadDiagnostics(this.credentials).readProviderLogs(request);
  }

  readDeployment(environment: Environment, serviceName: string) {
    if (!this.credentials) throw new Error('Not connected.');
    return new AzureWorkloadDiagnostics(this.credentials).readDeployment(environment, serviceName);
  }

  async acquireManagedDatabaseAccess(project: Project, environment: Environment) {
    if (!this.credentials) throw new Error('Not connected.');
    const { acquireNativeEngineDatabaseAccess } = await import('../database/engine-database-access.js');
    return acquireNativeEngineDatabaseAccess(project, environment, { provider: 'azure', credentials: this.credentials });
  }

  async observeManagedDatabase(project: Project, environment: Environment, options?: EngineDatabaseObservationOptions) {
    if (!this.credentials) throw new Error('Not connected.');
    const { observeNativeEngineDatabase } = await import('../database/engine-database-access.js');
    return observeNativeEngineDatabase(project, environment, { provider: 'azure', credentials: this.credentials }, options);
  }

  async recoverManagedDatabaseBinding(project: Project, environment: Environment) {
    if (!this.credentials) throw new Error('Not connected.');
    const { recoverNativeEngineDatabaseBinding } = await import('../database/engine-database-state.js');
    return recoverNativeEngineDatabaseBinding(project, environment, 'azure', this.credentials);
  }

  async verify(): Promise<VerifyResult> {
    if (!this.credentials) return { success: false, error: 'Not connected.' };
    const verified = await verifyAzureDeployAccess(this.credentials);
    return verified.ok ? { success: true } : { success: false, error: verified.message };
  }
}

providerRegistry.register({
  metadata: {
    name: 'azure',
    displayName: 'Microsoft Azure',
    category: 'deployment',
    orchestration: { logs: { runtime: true } },
    credentialsSchema: AzureEngineCredentialsSchema,
    credentials: { agentManagedKeys: ['monitoringResourceProviders', 'projectStateAccess'] },
    setupHelpUrl: 'https://portal.azure.com/',
    maturity: {
      lifecycle: {
        hosting: { status: 'planned', reason: 'The OpenTofu engine manages Azure infrastructure; this connection provides Hypervibe\'s access only.' },
      },
    },
  },
  factory: async (credentials) => {
    const adapter = new AzureEngineAdapter();
    await adapter.connect(credentials);
    return adapter as never;
  },
});
