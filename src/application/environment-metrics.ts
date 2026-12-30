import { RejectedCloudCredential } from '../domain/errors/rejected-cloud-credential.js';
import { hostingWorkloadTarget, parseHostingBindings } from '../domain/ports/hosting.port.js';
import { gcpDatabaseLocation, type GcpDatabaseBinding } from '../domain/services/gcp-database-location.js';
import { pubsubQueueResourceIds } from '../domain/services/queue-env.js';
import { engineBucketName } from '../domain/services/resource-names.js';
import { unavailableMetrics, type EnvironmentMetricsReport } from '../domain/services/runtime-metrics.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';
import { isQueueOnDemandWorker } from '../domain/spec/worker-mode.js';
import { azureWorkloadSize } from '../domain/services/scaling-availability.service.js';
import type { CommandContext } from './context.js';
import type { SpendContext } from './environment-spend.js';
import { cloudEngineFor } from './cloud-engines.js';

export async function gcpMetrics({ ctx, project, environment, spec, signal }: SpendContext): Promise<EnvironmentMetricsReport> {
  const { resolveEngineContext } = await import('./infrastructure-engine.js');
  const context = await resolveEngineContext(ctx, project, spec, environment.name);
  if ('blocked' in context || context.environment.id !== environment.id) {
    return unavailableMetrics('The Google Cloud connection for this environment could not be verified.');
  }
  const desired = spec.environments[environment.name];
  if (!desired) return unavailableMetrics('Environment not found in project spec.');

  const bindings = environment.platformBindings;
  const region = typeof bindings.environmentId === 'string' && bindings.environmentId
    ? bindings.environmentId
    : desired.hosting.region ?? 'us-central1';
  const boundServices = parseHostingBindings(environment).services;

  const services: Array<{ logicalName: string; kind: 'web' | 'worker' | 'cron'; nativeName: string; region: string }> = [];
  for (const [logicalName, svc] of Object.entries(desired.services)) {
    const kind = svc.workloadKind ?? 'web';
    const isQueueWorker = isQueueOnDemandWorker(svc);
    const native = hostingWorkloadTarget(boundServices?.[logicalName]);
    const collection = kind === 'cron' ? 'jobs' : kind === 'worker' && !isQueueWorker ? 'workerPools' : 'services';
    const nativeName = native?.kind === collection ? native.resource : undefined;
    if (nativeName) services.push({ logicalName, kind: isQueueWorker ? 'web' : kind, nativeName, region });
  }

  const engine = bindings.engine as (GcpDatabaseBinding & { cache?: { instanceName?: string }; storage?: string[]; queues?: string[] }) | undefined;
  const dbLoc = desired.database ? gcpDatabaseLocation(context.gcpProjectId, engine) : undefined;
  const storage = Object.keys(desired.storage ?? {}).sort()
    .filter(name => !engine?.storage || engine.storage.includes(name))
    .map(logicalName => ({ logicalName, bucketName: engineBucketName(context.gcpProjectId, environment.name, logicalName) }));
  const cache = desired.cache && engine?.cache?.instanceName
    ? { instanceName: engine.cache.instanceName, region }
    : undefined;
  const queues = Object.keys(desired.queues ?? {}).sort()
    .filter(name => !engine?.queues || engine.queues.includes(name))
    .map(logicalName => ({
      logicalName,
      subscriptionId: pubsubQueueResourceIds({ name: environment.name, platformBindings: { projectId: context.gcpProjectId } }, logicalName, context.gcpProjectId).subscriptionId,
    }));

  const { readGcpMetrics } = await import('../adapters/providers/gcp/gcp-metrics.js');
  const token = await context.adapter.engineAccessToken();
  return readGcpMetrics(token, {
    gcpProjectId: context.gcpProjectId,
    region,
    services,
    ...(dbLoc?.instanceName ? { database: { gcpProjectId: dbLoc.gcpProjectId, instanceName: dbLoc.instanceName, region: dbLoc.region ?? region } } : {}),
    storage,
    ...(cache ? { cache } : {}),
    queues,
  }, { signal });
}

export async function awsMetrics({ ctx, project, environment, spec, signal }: SpendContext): Promise<EnvironmentMetricsReport> {
  const { resolveAwsEngineContext } = await import('./infrastructure-engine-aws.js');
  const context = await resolveAwsEngineContext(ctx, project, environment.name, spec, signal);
  if ('blocked' in context || context.environment.id !== environment.id) {
    return unavailableMetrics('blocked' in context && context.credentialRejected
      ? context.blocked
      : 'The AWS connection for this environment could not be verified.');
  }
  const desired = spec.environments[environment.name];
  if (!desired) return unavailableMetrics('Environment not found in project spec.');

  const boundServices = parseHostingBindings(environment).services;
  const services: Array<{ logicalName: string; serviceName: string }> = [];
  for (const [logicalName, svc] of Object.entries(desired.services)) {
    if (svc.workloadKind === 'cron') continue;
    const target = hostingWorkloadTarget(boundServices?.[logicalName]);
    if (target?.kind !== 'services') continue;
    const rawId = target.resource;
    const serviceName = rawId.includes('/') ? rawId.split('/').at(-1)! : rawId;
    if (serviceName) services.push({ logicalName, serviceName });
  }

  const databaseWriterId = desired.database && context.shared.clusterIdentifier
    ? `${context.shared.clusterIdentifier}-1`
    : undefined;

  const storage = Object.keys(desired.storage ?? {}).sort().map(logicalName => ({
    logicalName,
    bucketName: `${context.prefix}-${logicalName}-${context.connection.accountId}`.slice(0, 63),
  }));

  const { readAwsMetrics } = await import('../adapters/providers/aws/aws-metrics.js');
  return readAwsMetrics(context.credentials, {
    region: context.connection.region,
    clusterName: context.prefix,
    services,
    ...(databaseWriterId ? { databaseWriterId } : {}),
    storage,
  }, { signal });
}

export async function azureMetrics({ project, environment, spec }: SpendContext): Promise<EnvironmentMetricsReport> {
  const { resolveAzureConnection, azureBinding, azureEngineLayout, azureLegacyNames, azureResourceName } = await import('./infrastructure-engine-azure.js');
  const access = resolveAzureConnection(project);
  if ('blocked' in access || access.connection.subscriptionId !== environment.platformBindings.projectId
    || access.connection.resourceGroup !== environment.platformBindings.environmentId) {
    return unavailableMetrics('The Azure connection does not match this environment.');
  }
  const desired = spec.environments[environment.name];
  if (!desired) return unavailableMetrics('Environment not found in project spec.');

  const group = `/subscriptions/${access.connection.subscriptionId}/resourceGroups/${access.connection.resourceGroup}`;
  const legacy = azureLegacyNames(environment);
  const layout = azureEngineLayout(project, environment.name, environment.id, access.connection, legacy);
  const boundServices = parseHostingBindings(environment).services;

  const services = Object.entries(desired.services).flatMap(([logicalName, svc]) => {
    const kind = svc.workloadKind ?? 'web';
    const binding = boundServices?.[logicalName];
    const target = hostingWorkloadTarget(binding);
    if (binding && target?.kind !== 'services') return [];
    const rawId = target?.resource;
    const collection = kind === 'cron' ? 'jobs' : 'containerApps';
    const resourceId = rawId?.startsWith('/subscriptions/')
      ? rawId
      : `${group}/providers/Microsoft.App/${collection}/${rawId ?? azureResourceName(layout.prefix, logicalName, legacy)}`;
    const { cpu, memory } = azureWorkloadSize(svc);
    return {
      logicalName,
      kind,
      resourceId,
      cpuCores: cpu,
      memoryGi: memory,
    };
  });

  const binding = azureBinding(environment);
  const databaseResourceId = desired.database
    ? binding.database?.serverId ?? layout.shared.serverId
    : undefined;

  const storageNames = Object.keys(desired.storage ?? {}).sort();
  let storageAccountResourceId: string | undefined;
  if (storageNames.length) {
    const { azureStorageAccountName } = await import('../adapters/providers/azure/tofu/azure-engine.config.js');
    const account = azureStorageAccountName({
      subscriptionId: access.connection.subscriptionId,
      environmentId: environment.id,
      prefix: layout.prefix,
    });
    storageAccountResourceId = `${group}/providers/Microsoft.Storage/storageAccounts/${account}`;
  }

  const { readAzureMetrics } = await import('../adapters/providers/azure/azure-metrics.js');
  return readAzureMetrics(access.tokens, {
    services,
    ...(databaseResourceId ? { databaseResourceId } : {}),
    ...(storageAccountResourceId ? { storageAccountResourceId } : {}),
    storageNames,
  });
}

/**
 * Reads live runtime metrics for an environment on demand with a bounded timeout.
 * Never throws or fabricates readings; returns an honest `unavailable` report on error.
 */
export async function readEnvironmentMetrics(
  ctx: CommandContext,
  projectRef: string,
  spec: ProjectSpec,
  envName: string,
): Promise<EnvironmentMetricsReport> {
  const engine = cloudEngineFor(spec, envName);
  if (!engine?.readMetrics) {
    return unavailableMetrics('Live resource metrics are currently supported on Google Cloud, AWS, and Azure.');
  }
  const project = ctx.resolveProjectOrThrow({ project: projectRef, readOnly: true, bindings: { env: envName, cloudPlacement: true } });
  const environment = ctx.repos.environments.findByProjectAndName(project.id, envName);
  if (!environment || environment.platformBindings.provider !== engine.hostingProvider) {
    return unavailableMetrics('This environment has no applied cloud binding yet.');
  }
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<EnvironmentMetricsReport>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(unavailableMetrics('The live metrics read timed out.'));
    }, 8_000);
  });
  try {
    return await Promise.race([
      deadline,
      engine.readMetrics({ ctx, project, environment, spec, signal: controller.signal }),
    ]);
  } catch (error) {
    return unavailableMetrics(
      RejectedCloudCredential.reason(error, 'Live runtime metrics could not be read from the cloud provider.'),
    );
  } finally {
    clearTimeout(timer);
  }
}
