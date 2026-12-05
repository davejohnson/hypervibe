import { AzureEngineCredentialsSchema } from './azure-engine.adapter.js';
import { environmentResourceName } from '../../../domain/services/resource-names.js';
import type { Component } from '../../../domain/entities/component.entity.js';
import type { Environment } from '../../../domain/entities/environment.entity.js';
import type {
  DatabaseCapabilities,
  DatabaseTargetOptions,
  IDatabaseOperations,
} from '../../../domain/ports/database.port.js';
import type { ObservedDatabase } from '../../../domain/ports/observe.port.js';
import { parseHostingBindings } from '../../../domain/ports/hosting.port.js';
import type { VerifyResult } from '../../../domain/ports/provider.port.js';
import {
  providerRegistry,
  standardDatabaseRuntimeProjection,
  type ProviderInspectionRequest,
} from '../../../domain/registry/provider.registry.js';
import {
  AzurePostgresCredentialsSchema,
  type AzurePostgresCredentials,
} from './azure-datastore.credentials.js';
import {
  AzurePostgresClient,
  type AzurePostgresServer,
} from './azure-postgres.client.js';
import { AzureResourceManagerClient } from './azure-resource-manager.client.js';
import {
  azureContainerAppsResourceGroupScopeFromBinding,
  azureEnvironmentResourceGroupScope,
  explicitAzureResourceGroupScope,
  parseAzureResourceGroupScope,
  type AzureEnvironmentResourceGroupScope,
} from './azure-environment-scope.js';

const PROVIDER = 'azure-postgres';
const RESOURCE_GROUP_API_VERSION = '2024-11-01';

interface AzureResourceGroup {
  id: string;
  tags?: Record<string, string>;
}

export class AzurePostgresAdapter implements IDatabaseOperations {
  readonly name = PROVIDER;

  readonly capabilities: DatabaseCapabilities = {
    supportedDatabases: ['postgres'],
    supportsPooling: false,
    supportsReadReplicas: false,
    supportsPointInTimeRecovery: false,
    serverlessOptimized: false,
  };

  private credentials: AzurePostgresCredentials | null = null;
  private arm: AzureResourceManagerClient | null = null;
  private client: AzurePostgresClient | null = null;
  private target: DatabaseTargetOptions | null = null;

  async connect(credentials: unknown): Promise<void> {
    this.credentials = AzurePostgresCredentialsSchema.parse(credentials);
    this.arm = new AzureResourceManagerClient(this.credentials);
    this.client = new AzurePostgresClient(this.arm);
  }

  configureTarget(target: DatabaseTargetOptions): void {
    if (target.projectName !== undefined && target.projectName.trim().length === 0) {
      throw new Error('Azure PostgreSQL target projectName cannot be empty.');
    }
    if (target.region !== undefined && !/^[a-z0-9]+$/.test(target.region)) {
      throw new Error('Azure PostgreSQL region must be an Azure location slug.');
    }
    this.target = {
      ...(target.projectName ? { projectName: target.projectName } : {}),
      ...(target.region ? { region: target.region } : {}),
    };
  }

  async verify(): Promise<VerifyResult> {
    if (!this.client) {
      return { success: false, error: 'Not connected. Call connect() first.' };
    }
    try {
      await this.client.verifyScope();
      return { success: true };
    } catch (error) {
      return { success: false, error: this.formatError(error) };
    }
  }

  async disconnect(): Promise<void> {
    this.credentials = null;
    this.arm = null;
    this.client = null;
    this.target = null;
  }

  async getConnectionUrl(component: Component): Promise<string | null> {
    const stored = component.bindings.connectionString;
    return typeof stored === 'string' ? stored : null;
  }

  async getStatus(component: Component): Promise<{
    status: 'running' | 'stopped' | 'provisioning' | 'error' | 'unknown';
    message?: string;
  }> {
    if (!this.client || !component.externalId) {
      return { status: 'unknown' };
    }
    try {
      const server = await this.client.getServer(component.externalId);
      if (!server) {
        return { status: 'stopped', message: 'Server is absent' };
      }
      return {
        status: this.normalizedStatus(server.properties?.state),
        message: server.properties?.state,
      };
    } catch (error) {
      return { status: 'unknown', message: this.formatError(error) };
    }
  }

  async observeDatabase(
    environment: Environment,
    component?: Component | null,
    options?: { resourceName?: string }
  ): Promise<ObservedDatabase | null> {
    if (!this.client || !this.arm) {
      throw new Error('Not connected. Call connect() first.');
    }
    let server: AzurePostgresServer | null;
    let client: AzurePostgresClient;
    if (component?.externalId) {
      this.assertComponentScope(component, component.externalId);
      client = this.client;
      server = await client.getServer(component.externalId);
    } else {
      const scope = this.environmentScope(environment, false);
      if (!(await this.resourceGroupExists(scope, environment))) return null;
      client = this.scopedClient(scope.resourceGroup);
      const name = this.resourceName(
        options?.resourceName ?? environmentResourceName('postgres', environment)
      );
      const matches = await client.findServersByName(name);
      if (matches.length > 1) {
        throw new Error(
          `Multiple Azure PostgreSQL servers match "${name}": ${matches
            .map((candidate) => candidate.id)
            .join(', ')}`
        );
      }
      server = matches[0] ?? null;
    }
    if (!server) return null;
    return {
      provider: PROVIDER,
      engine: 'postgres',
      externalId: server.id,
      providerScope: this.serverScope(server),
      name: server.name,
      status: this.normalizedStatus(server.properties?.state),
    };
  }

  async inspectDatabaseResources(
    request: ProviderInspectionRequest
  ): Promise<Record<string, unknown>> {
    if (!this.client || !this.credentials || !this.arm) {
      throw new Error('Not connected. Call connect() first.');
    }
    let servers: AzurePostgresServer[];
    if (request.id) {
      servers = [await this.client.getServer(request.id)]
        .filter((server): server is AzurePostgresServer => Boolean(server));
    } else {
      const scope = request.scope
        ? explicitAzureResourceGroupScope(request.scope, this.credentials.subscriptionId)
        : azureContainerAppsResourceGroupScopeFromBinding(
          request.binding,
          this.credentials.subscriptionId
        );
      if (!scope) {
        throw new Error('Azure PostgreSQL list/name inspection requires an explicit Azure resource-group scope or compatible Azure Container Apps environment binding.');
      }
      const exists = await this.arm.getNullable<AzureResourceGroup>(
        scope.resourceGroupId,
        RESOURCE_GROUP_API_VERSION
      );
      servers = exists ? await this.scopedClient(scope.resourceGroup).listServers() : [];
    }
    servers = servers.filter((server) => (
        !request.name || server.name.toLowerCase() === request.name.toLowerCase()
      ));
    const databases = servers.slice(0, request.limit).map((server) => ({
      id: server.id,
      name: server.name,
      engine: 'postgres',
      status: this.normalizedStatus(server.properties?.state),
      region: server.location,
      ...(server.properties?.version ? { databaseVersion: server.properties.version } : {}),
      network: {
        publicNetworkAccess: server.properties?.network?.publicNetworkAccess ?? 'unknown',
      },
      providerScope: this.serverScope(server),
    }));
    const ambiguous = Boolean(request.name && servers.length > 1);
    return {
      observation: ambiguous ? 'ambiguous' : servers.length > 0 ? 'present' : 'absent',
      resource: 'database',
      databases,
      ...(servers.length === 0 && (request.id || request.name)
        ? { [request.id ? 'id' : 'name']: request.id ?? request.name }
        : {}),
      truncated: servers.length > request.limit,
      partial: false,
    };
  }

  private scopedClient(resourceGroup: string): AzurePostgresClient {
    if (!this.credentials) throw new Error('Not connected. Call connect() first.');
    return new AzurePostgresClient(new AzureResourceManagerClient({
      ...this.credentials,
      resourceGroup,
    }));
  }

  private environmentScope(
    environment: Environment,
    requireBound: boolean
  ): AzureEnvironmentResourceGroupScope {
    if (!this.credentials) throw new Error('Not connected. Call connect() first.');
    const bindings = parseHostingBindings(environment);
    const boundScope = azureContainerAppsResourceGroupScopeFromBinding(
      bindings,
      this.credentials.subscriptionId
    );
    if (boundScope) return boundScope;
    if (requireBound) {
      throw new Error(
        'Azure PostgreSQL provisioning requires the same environment to have a durable Azure Container Apps project binding. Apply the hosting project action, then re-run hv_plan.'
      );
    }
    if (!this.target?.projectName) {
      throw new Error(
        'Azure PostgreSQL observation requires an Azure Container Apps project binding or configured logical projectName.'
      );
    }
    return azureEnvironmentResourceGroupScope({
      subscriptionId: this.credentials.subscriptionId,
      projectName: this.target.projectName,
      environmentId: environment.projectId,
      environmentName: environment.name,
    });
  }

  private async resourceGroupExists(
    scope: AzureEnvironmentResourceGroupScope,
    environment: Environment
  ): Promise<boolean> {
    if (!this.arm) throw new Error('Not connected. Call connect() first.');
    const group = await this.arm.getNullable<AzureResourceGroup>(
      scope.resourceGroupId,
      RESOURCE_GROUP_API_VERSION
    );
    if (!group) return false;
    const observed = parseAzureResourceGroupScope(group.id, scope.subscriptionId);
    if (observed.resourceGroup.toLowerCase() !== scope.resourceGroup.toLowerCase()) {
      throw new Error(`Azure returned resource group ${group.id} for ${scope.resourceGroupId}.`);
    }
    if (
      group.tags?.['managed-by'] !== 'hypervibe'
      || group.tags?.['hypervibe-environment-id'] !== environment.id
    ) {
      throw new Error(
        `Azure resource group ${scope.resourceGroupId} exists but is not owned by this Hypervibe environment.`
      );
    }
    return true;
  }

  private assertComponentScope(component: Component, externalId: string): void {
    if (!this.client) throw new Error('Not connected. Call connect() first.');
    if (component.bindings.provider !== PROVIDER) {
      throw new Error('Azure PostgreSQL component provider does not match this adapter.');
    }
    const identity = this.client.parseServerId(externalId);
    const instanceId = component.bindings.instanceId;
    if (typeof instanceId === 'string' && instanceId !== externalId) {
      throw new Error('Azure PostgreSQL component instanceId does not match its externalId.');
    }
    const scope = component.bindings.providerScope;
    if (!scope || typeof scope !== 'object' || Array.isArray(scope)) {
      throw new Error(
        'Azure PostgreSQL binding is missing its durable subscription/resource-group provider scope; inspect and explicitly import the exact server before using it.'
      );
    }
    const record = scope as Record<string, unknown>;
    if (
      typeof record.subscriptionId !== 'string'
      || record.subscriptionId.toLowerCase() !== identity.subscriptionId.toLowerCase()
      || typeof record.resourceGroup !== 'string'
      || record.resourceGroup.toLowerCase() !== identity.resourceGroup.toLowerCase()
    ) {
      throw new Error('Azure PostgreSQL durable provider scope does not match its ARM resource ID.');
    }
  }

  private serverScope(server: AzurePostgresServer): Record<string, string> {
    return this.resourceScope(server.id);
  }

  private resourceScope(resourceId: string): Record<string, string> {
    if (!this.client) throw new Error('Not connected. Call connect() first.');
    const identity = this.client.parseServerId(resourceId);
    return {
      subscriptionId: identity.subscriptionId,
      resourceGroup: identity.resourceGroup,
    };
  }

  private resourceName(value: string): string {
    const normalized = value
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 63)
      .replace(/-$/g, '');
    return normalized.length >= 3 ? normalized : `hv-${normalized || 'db'}`;
  }

  private normalizedStatus(
    value?: string
  ): 'running' | 'stopped' | 'provisioning' | 'error' | 'unknown' {
    const state = value?.toLowerCase();
    if (state === 'ready') return 'running';
    if (['stopped', 'disabled'].includes(state ?? '')) return 'stopped';
    if (['failed', 'inaccessible'].includes(state ?? '')) return 'error';
    if (state) return 'provisioning';
    return 'unknown';
  }

  private formatError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}

providerRegistry.register({
  metadata: {
    name: PROVIDER,
    connectionAliases: ['azure'],
    displayName: 'Azure Database for PostgreSQL',
    category: 'database',
    credentialsSchema: AzurePostgresCredentialsSchema,
    setupHelpUrl:
      'https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade',
    credentials: {
      environmentVariableAliases: [
        ['AZURE_TENANT_ID', 'HYPERVIBE_AZURE_TENANT_ID'],
        ['AZURE_SUBSCRIPTION_ID', 'HYPERVIBE_AZURE_SUBSCRIPTION_ID'],
        ['AZURE_CLIENT_ID', 'HYPERVIBE_AZURE_CLIENT_ID'],
        ['AZURE_CLIENT_SECRET', 'HYPERVIBE_AZURE_CLIENT_SECRET'],
      ],
    },
    maturity: {
      lifecycle: {
        database: {
          status: 'planned', reason: 'The OpenTofu engine manages this resource lifecycle; this adapter provides connections and existing-resource operations only.',
        },
      },
    },
  },
  inspection: {
    resources: ['database'],
    defaultResource: 'database',
    selectors: {
      database: {
        mode: 'provider-resource',
        optional: ['id', 'name', 'limit'],
        oneOf: [['id', 'scope']],
        mutuallyExclusive: [['id', 'name']],
        list: true,
        scopeKeys: ['subscriptionId', 'resourceGroup'],
      },
    },
    inspect: (adapter, request) => (
      adapter as AzurePostgresAdapter
    ).inspectDatabaseResources(request),
  },
  databaseRuntime: standardDatabaseRuntimeProjection,
  factory: async (credentials) => {
    const engine = AzureEngineCredentialsSchema.safeParse(credentials);
    const validated = AzurePostgresCredentialsSchema.parse(engine.success ? { tenantId: engine.data.tenantId, subscriptionId: engine.data.subscriptionId, clientId: engine.data.clientId, clientSecret: engine.data.clientSecret } : credentials);
    const adapter = new AzurePostgresAdapter();
    await adapter.connect(validated);
    return adapter;
  },
});
