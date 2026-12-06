import { ARM, AZURE_SCOPES, azureRest, type AzureTokenProvider } from './azure-ops.client.js';
import type {
  DatabaseMetricsReading,
  EnvironmentMetricsReport,
  ServiceMetricsReading,
  StorageMetricsReading,
} from '../../../domain/services/runtime-metrics.js';

export interface AzureMetricsTarget {
  services: Array<{ logicalName: string; kind: 'web' | 'worker' | 'cron'; resourceId: string; cpuCores?: number; memoryGi?: number }>;
  databaseResourceId?: string;
  storageAccountResourceId?: string;
  storageNames: string[];
}

interface AzureMetricResponse {
  value?: Array<{
    name?: { value?: string };
    timeseries?: Array<{
      data?: Array<{ average?: number; total?: number; maximum?: number }>;
    }>;
  }>;
}

function latestAzureValue(
  response: AzureMetricResponse,
  metricName: string,
  field: 'average' | 'total' | 'maximum',
): number | undefined {
  const entry = response.value?.find(m => m.name?.value?.toLowerCase() === metricName.toLowerCase());
  const points = entry?.timeseries?.[0]?.data;
  if (!Array.isArray(points)) return undefined;
  for (let i = points.length - 1; i >= 0; i--) {
    const value = points[i]?.[field];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

function clampPct(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

/**
 * Reads bounded recent Azure Monitor metrics for Container Apps, PostgreSQL Flexible Server,
 * and Storage Accounts using the environment's verified ARM token provider.
 */
export async function readAzureMetrics(
  tokens: AzureTokenProvider,
  target: AzureMetricsTarget,
  options: {
    now?: Date;
    windowMinutes?: number;
    restImpl?: typeof azureRest;
  } = {},
): Promise<EnvironmentMetricsReport> {
  const rest = options.restImpl ?? azureRest;
  const now = options.now ?? new Date();
  const windowMinutes = options.windowMinutes ?? 10;
  const start = new Date(now.getTime() - windowMinutes * 60 * 1000).toISOString();
  const end = now.toISOString();
  const timespan = `${start}/${end}`;

  const services: Record<string, ServiceMetricsReading> = {};
  const storage: Record<string, StorageMetricsReading> = {};
  let database: DatabaseMetricsReading | undefined;
  const warnings: string[] = [];

  const fetchMetrics = async (
    resourceId: string,
    metricNames: string[],
    aggregation: string,
    interval = 'PT5M',
    overrideTimespan = timespan,
  ): Promise<AzureMetricResponse> => {
    const qs = new URLSearchParams({
      'api-version': '2023-10-01',
      timespan: overrideTimespan,
      interval,
      metricnames: metricNames.join(','),
      aggregation,
    });
    const path = `${resourceId}/providers/Microsoft.Insights/metrics?${qs.toString()}`;
    const response = await rest(tokens, AZURE_SCOPES.arm, 'GET', ARM + path);
    if (response.status !== 200) {
      throw new Error(`Azure Monitor read failed (HTTP ${response.status}).`);
    }
    return response.body as AzureMetricResponse;
  };

  const tasks: Array<Promise<void>> = [];

  for (const svc of target.services) {
    if (svc.kind === 'cron') continue;
    tasks.push((async () => {
      try {
        const names = svc.kind === 'web'
          ? ['UsageNanoCores', 'WorkingSetBytes', 'Requests', 'Replicas']
          : ['UsageNanoCores', 'WorkingSetBytes', 'Replicas'];
        const body = await fetchMetrics(svc.resourceId, names, 'Average,Total');
        const reading: ServiceMetricsReading = {};
        const nanoCores = latestAzureValue(body, 'UsageNanoCores', 'average');
        if (nanoCores !== undefined && svc.cpuCores && svc.cpuCores > 0) {
          reading.cpuPct = clampPct((nanoCores / (svc.cpuCores * 1_000_000_000)) * 100);
        }
        const workingBytes = latestAzureValue(body, 'WorkingSetBytes', 'average');
        if (workingBytes !== undefined && svc.memoryGi && svc.memoryGi > 0) {
          reading.memoryPct = clampPct((workingBytes / (svc.memoryGi * 1024 * 1024 * 1024)) * 100);
        }
        const replicas = latestAzureValue(body, 'Replicas', 'average');
        if (replicas !== undefined) reading.instances = Math.round(replicas);
        const requests = latestAzureValue(body, 'Requests', 'total');
        if (requests !== undefined) reading.rps = Math.round((requests / 300) * 100) / 100;
        if (Object.keys(reading).length) services[svc.logicalName] = reading;
      } catch (err) {
        warnings.push(`${svc.logicalName}: ${err instanceof Error ? err.message : String(err)}`);
      }
    })());
  }

  if (target.databaseResourceId) {
    tasks.push((async () => {
      try {
        const body = await fetchMetrics(
          target.databaseResourceId!,
          ['cpu_percent', 'memory_percent', 'storage_percent', 'active_connections'],
          'Average',
        );
        const reading: DatabaseMetricsReading = {};
        const cpu = latestAzureValue(body, 'cpu_percent', 'average');
        const mem = latestAzureValue(body, 'memory_percent', 'average');
        const disk = latestAzureValue(body, 'storage_percent', 'average');
        const conns = latestAzureValue(body, 'active_connections', 'average');
        if (cpu !== undefined) reading.cpuPct = clampPct(cpu);
        if (mem !== undefined) reading.memoryPct = clampPct(mem);
        if (disk !== undefined) reading.storagePct = clampPct(disk);
        if (conns !== undefined) reading.connections = Math.round(conns);
        if (Object.keys(reading).length) database = reading;
      } catch (err) {
        warnings.push(`database: ${err instanceof Error ? err.message : String(err)}`);
      }
    })());
  }

  if (target.storageAccountResourceId && target.storageNames.length === 1) {
    const storageName = target.storageNames[0]!;
    tasks.push((async () => {
      try {
        const dailyTimespan = `${new Date(now.getTime() - 24 * 3600 * 1000).toISOString()}/${end}`;
        const body = await fetchMetrics(target.storageAccountResourceId!, ['UsedCapacity'], 'Average', 'PT1H', dailyTimespan);
        const used = latestAzureValue(body, 'UsedCapacity', 'average');
        if (used !== undefined) {
          storage[storageName] = { sizeBytes: Math.max(0, Math.round(used)) };
        }
      } catch (err) {
        warnings.push(`storage ${storageName}: ${err instanceof Error ? err.message : String(err)}`);
      }
    })());
  }

  await Promise.all(tasks);

  const hasData = Object.keys(services).length > 0 || Boolean(database) || Object.keys(storage).length > 0;
  return {
    state: warnings.length > 0 ? (hasData ? 'partial' : 'unavailable') : hasData ? 'reported' : 'unavailable',
    windowMinutes,
    observedAt: end,
    ...(Object.keys(services).length ? { services } : {}),
    ...(database ? { database } : {}),
    ...(Object.keys(storage).length ? { storage } : {}),
    ...(!hasData ? { reason: warnings[0] ?? 'No recent Azure Monitor metric data points were returned.' } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}
