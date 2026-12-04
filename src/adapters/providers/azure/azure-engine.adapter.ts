import { azureClientToken, AZURE_SCOPES, InvalidAzureClientSecret } from './azure-ops.client.js';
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

/** A Resource Manager token for the deploy app (client credentials). */
export async function azureDeployToken(access: Pick<AzureDeployAccess, 'tenantId' | 'clientId' | 'clientSecret'>, fetchImpl: Fetch = fetch,
  signal = AbortSignal.timeout(20_000), onCredentialRejected?: () => boolean): Promise<string> {
  return (await azureClientToken(access, AZURE_SCOPES.arm, fetchImpl, signal, onCredentialRejected)).token;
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

  private onCredentialRejected?: () => boolean;

  async connect(credentials: unknown, onCredentialRejected?: () => boolean): Promise<void> {
    this.onCredentialRejected = onCredentialRejected;
    this.credentials = AzureEngineCredentialsSchema.parse(credentials);
  }

  readProviderLogs(request: ProviderRuntimeLogsRequest) {
    if (!this.credentials) throw new Error('Not connected.');
    return new AzureWorkloadDiagnostics(this.credentials, this.onCredentialRejected).readProviderLogs(request);
  }

  readDeployment(environment: Environment, serviceName: string) {
    if (!this.credentials) throw new Error('Not connected.');
    return new AzureWorkloadDiagnostics(this.credentials, this.onCredentialRejected).readDeployment(environment, serviceName);
  }

  async acquireManagedDatabaseAccess(project: Project, environment: Environment) {
    if (!this.credentials) throw new Error('Not connected.');
    const { acquireNativeEngineDatabaseAccess } = await import('../database/engine-database-access.js');
    return acquireNativeEngineDatabaseAccess(project, environment, { provider: 'azure', credentials: this.credentials, onCredentialRejected: this.onCredentialRejected });
  }

  async observeManagedDatabase(project: Project, environment: Environment, options?: EngineDatabaseObservationOptions) {
    if (!this.credentials) throw new Error('Not connected.');
    const { observeNativeEngineDatabase } = await import('../database/engine-database-access.js');
    return observeNativeEngineDatabase(project, environment, { provider: 'azure', credentials: this.credentials, onCredentialRejected: this.onCredentialRejected }, options);
  }

  async recoverManagedDatabaseBinding(project: Project, environment: Environment) {
    if (!this.credentials) throw new Error('Not connected.');
    const { recoverNativeEngineDatabaseBinding } = await import('../database/engine-database-state.js');
    return recoverNativeEngineDatabaseBinding(project, environment, 'azure', this.credentials, this.onCredentialRejected);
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
  factory: async (credentials, onCredentialRejected) => {
    const adapter = new AzureEngineAdapter();
    await adapter.connect(credentials, onCredentialRejected);
    return adapter as never;
  },
});
