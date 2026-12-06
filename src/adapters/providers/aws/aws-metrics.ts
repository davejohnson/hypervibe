import { CloudWatchClient, GetMetricDataCommand, type MetricDataQuery } from '@aws-sdk/client-cloudwatch';
import type {
  DatabaseMetricsReading,
  EnvironmentMetricsReport,
  ServiceMetricsReading,
  StorageMetricsReading,
} from '../../../domain/services/runtime-metrics.js';

export interface AwsMetricsTarget {
  region: string;
  clusterName: string;
  services: Array<{ logicalName: string; serviceName: string }>;
  databaseWriterId?: string;
  storage: Array<{ logicalName: string; bucketName: string }>;
}

function clampPct(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

/**
 * Fetches recent ECS CPU/memory, Aurora writer CPU/ACU/connections, and S3 bucket sizes
 * in a single batched CloudWatch GetMetricData request.
 */
export async function readAwsMetrics(
  credentials: { accessKeyId: string; secretAccessKey: string; sessionToken?: string },
  target: AwsMetricsTarget,
  options: {
    signal?: AbortSignal;
    now?: Date;
    windowMinutes?: number;
    client?: Pick<CloudWatchClient, 'send'>;
  } = {},
): Promise<EnvironmentMetricsReport> {
  const now = options.now ?? new Date();
  const windowMinutes = options.windowMinutes ?? 10;
  const startTime = new Date(now.getTime() - Math.max(windowMinutes, 15) * 60 * 1000);
  const dailyStartTime = new Date(now.getTime() - 48 * 3600 * 1000);
  const queries: MetricDataQuery[] = [];
  const handlers = new Map<string, (value: number) => void>();

  const services: Record<string, ServiceMetricsReading> = {};
  const storage: Record<string, StorageMetricsReading> = {};
  let database: DatabaseMetricsReading | undefined;

  let seq = 0;
  const addQuery = (
    namespace: string,
    metricName: string,
    dimensions: Array<{ Name: string; Value: string }>,
    stat: string,
    period: number,
    onValue: (value: number) => void,
  ) => {
    const id = `m${seq++}`;
    queries.push({
      Id: id,
      MetricStat: {
        Metric: { Namespace: namespace, MetricName: metricName, Dimensions: dimensions },
        Period: period,
        Stat: stat,
      },
      ReturnData: true,
    });
    handlers.set(id, onValue);
  };

  for (const svc of target.services) {
    const dims = [
      { Name: 'ClusterName', Value: target.clusterName },
      { Name: 'ServiceName', Value: svc.serviceName },
    ];
    addQuery('AWS/ECS', 'CPUUtilization', dims, 'Average', 300, (v) => {
      services[svc.logicalName] = { ...services[svc.logicalName], cpuPct: clampPct(v) };
    });
    addQuery('AWS/ECS', 'MemoryUtilization', dims, 'Average', 300, (v) => {
      services[svc.logicalName] = { ...services[svc.logicalName], memoryPct: clampPct(v) };
    });
  }

  if (target.databaseWriterId) {
    const dims = [{ Name: 'DBInstanceIdentifier', Value: target.databaseWriterId }];
    addQuery('AWS/RDS', 'CPUUtilization', dims, 'Average', 300, (v) => {
      database ??= {};
      database.cpuPct = clampPct(v);
    });
    addQuery('AWS/RDS', 'ACUUtilization', dims, 'Average', 300, (v) => {
      database ??= {};
      database.capacityPct = clampPct(v);
    });
    addQuery('AWS/RDS', 'DatabaseConnections', dims, 'Average', 300, (v) => {
      database ??= {};
      database.connections = Math.round(v);
    });
  }

  const s3Queries: MetricDataQuery[] = [];
  for (const bucket of target.storage) {
    const sizeId = `m${seq++}`;
    s3Queries.push({
      Id: sizeId,
      MetricStat: {
        Metric: {
          Namespace: 'AWS/S3',
          MetricName: 'BucketSizeBytes',
          Dimensions: [
            { Name: 'BucketName', Value: bucket.bucketName },
            { Name: 'StorageType', Value: 'StandardStorage' },
          ],
        },
        Period: 86400,
        Stat: 'Average',
      },
      ReturnData: true,
    });
    handlers.set(sizeId, (v) => {
      storage[bucket.logicalName] = { ...storage[bucket.logicalName], sizeBytes: Math.max(0, Math.round(v)) };
    });

    const countId = `m${seq++}`;
    s3Queries.push({
      Id: countId,
      MetricStat: {
        Metric: {
          Namespace: 'AWS/S3',
          MetricName: 'NumberOfObjects',
          Dimensions: [
            { Name: 'BucketName', Value: bucket.bucketName },
            { Name: 'StorageType', Value: 'AllStorageTypes' },
          ],
        },
        Period: 86400,
        Stat: 'Average',
      },
      ReturnData: true,
    });
    handlers.set(countId, (v) => {
      storage[bucket.logicalName] = { ...storage[bucket.logicalName], objectCount: Math.max(0, Math.round(v)) };
    });
  }

  if (!queries.length && !s3Queries.length) {
    return {
      state: 'unavailable',
      windowMinutes,
      observedAt: now.toISOString(),
      reason: 'No applied AWS workloads or storage bindings found for live metrics.',
    };
  }

  const client = options.client ?? new CloudWatchClient({
    region: target.region,
    credentials,
    maxAttempts: 2,
  });

  const applyResults = (results: Array<{ Id?: string; Values?: number[] }> | undefined) => {
    for (const row of results ?? []) {
      const value = row.Values?.[0];
      if (!row.Id || typeof value !== 'number' || !Number.isFinite(value)) continue;
      handlers.get(row.Id)?.(value);
    }
  };

  const warnings: string[] = [];
  const calls: Array<Promise<void>> = [];
  if (queries.length) {
    calls.push(
      client.send(
        new GetMetricDataCommand({
          StartTime: startTime,
          EndTime: now,
          ScanBy: 'TimestampDescending',
          MetricDataQueries: queries,
        }),
        { abortSignal: options.signal },
      ).then(res => applyResults(res.MetricDataResults)).catch((err: unknown) => {
        warnings.push(`CloudWatch runtime metrics failed: ${err instanceof Error ? err.message : String(err)}`);
      }),
    );
  }
  if (s3Queries.length) {
    calls.push(
      client.send(
        new GetMetricDataCommand({
          StartTime: dailyStartTime,
          EndTime: now,
          ScanBy: 'TimestampDescending',
          MetricDataQueries: s3Queries,
        }),
        { abortSignal: options.signal },
      ).then(res => applyResults(res.MetricDataResults)).catch((err: unknown) => {
        warnings.push(`CloudWatch S3 metrics failed: ${err instanceof Error ? err.message : String(err)}`);
      }),
    );
  }

  await Promise.all(calls);

  const hasData = Object.keys(services).length > 0 || Boolean(database) || Object.keys(storage).length > 0;
  return {
    state: warnings.length > 0 ? (hasData ? 'partial' : 'unavailable') : hasData ? 'reported' : 'unavailable',
    windowMinutes,
    observedAt: now.toISOString(),
    ...(Object.keys(services).length ? { services } : {}),
    ...(database ? { database } : {}),
    ...(Object.keys(storage).length ? { storage } : {}),
    ...(!hasData ? { reason: warnings[0] ?? 'No recent CloudWatch metric data points were returned.' } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}
