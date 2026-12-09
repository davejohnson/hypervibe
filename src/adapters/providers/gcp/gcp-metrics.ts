import type {
  CacheMetricsReading,
  DatabaseMetricsReading,
  EnvironmentMetricsReport,
  QueueMetricsReading,
  ServiceMetricsReading,
  StorageMetricsReading,
} from '../../../domain/services/runtime-metrics.js';

const API = 'https://monitoring.googleapis.com/v3';

export interface GcpMetricsTarget {
  gcpProjectId: string;
  region: string;
  services: Array<{ logicalName: string; kind: 'web' | 'worker' | 'cron'; nativeName: string; region: string }>;
  database?: { gcpProjectId: string; instanceName: string; region: string };
  storage: Array<{ logicalName: string; bucketName: string }>;
  cache?: { instanceName: string; region: string };
  queues: Array<{ logicalName: string; subscriptionId: string }>;
}

interface TimeSeriesPoint {
  value?: {
    doubleValue?: number;
    int64Value?: string | number;
    distributionValue?: { mean?: number; count?: string | number };
  };
}

interface TimeSeriesEntry {
  metric?: { labels?: Record<string, string> };
  resource?: { labels?: Record<string, string> };
  points?: TimeSeriesPoint[];
}

function pointNumber(point: TimeSeriesPoint | undefined): number | undefined {
  const val = point?.value;
  if (!val) return undefined;
  if (typeof val.doubleValue === 'number' && Number.isFinite(val.doubleValue)) return val.doubleValue;
  if (val.int64Value !== undefined) {
    const parsed = Number(val.int64Value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  if (typeof val.distributionValue?.mean === 'number' && Number.isFinite(val.distributionValue.mean)) {
    return val.distributionValue.mean;
  }
  return undefined;
}

function latestPoint(series: TimeSeriesEntry[]): number | undefined {
  for (const entry of series) {
    const v = pointNumber(entry.points?.[0]);
    if (v !== undefined) return v;
  }
  return undefined;
}

/** Sums the latest point from every returned series (e.g., GCS total_bytes split by storage_class). */
function sumLatestPoints(series: TimeSeriesEntry[]): number | undefined {
  let total = 0;
  let seen = false;
  for (const entry of series) {
    const v = pointNumber(entry.points?.[0]);
    if (v !== undefined) {
      total += v;
      seen = true;
    }
  }
  return seen ? total : undefined;
}

function clampPct(ratioOrPct: number, isRatio = true): number {
  const pct = isRatio ? ratioOrPct * 100 : ratioOrPct;
  return Math.max(0, Math.min(100, Math.round(pct * 10) / 10));
}

async function querySeries(
  token: string,
  gcpProjectId: string,
  params: {
    filter: string;
    startTime: string;
    endTime: string;
    alignmentPeriod?: string;
    perSeriesAligner?: string;
    crossSeriesReducer?: string;
    groupByFields?: string[];
  },
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<TimeSeriesEntry[]> {
  const qs = new URLSearchParams({
    filter: params.filter,
    'interval.startTime': params.startTime,
    'interval.endTime': params.endTime,
    pageSize: '200',
  });
  if (params.alignmentPeriod) qs.set('aggregation.alignmentPeriod', params.alignmentPeriod);
  if (params.perSeriesAligner) qs.set('aggregation.perSeriesAligner', params.perSeriesAligner);
  if (params.crossSeriesReducer) qs.set('aggregation.crossSeriesReducer', params.crossSeriesReducer);
  for (const field of params.groupByFields ?? []) {
    qs.append('aggregation.groupByFields', field);
  }
  const url = `${API}/projects/${gcpProjectId}/timeSeries?${qs.toString()}`;
  const response = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal,
  });
  if (!response.ok) {
    throw new Error(`Google Cloud Monitoring read failed (HTTP ${response.status}).`);
  }
  const body = await response.json() as { timeSeries?: TimeSeriesEntry[] };
  return Array.isArray(body.timeSeries) ? body.timeSeries : [];
}

/**
 * Reads bounded recent runtime metrics from Cloud Monitoring v3 for an applied GCP environment.
 * Requires read-only `roles/monitoring.viewer` access; returns honest unavailability on 403 or missing data.
 */
export async function readGcpMetrics(
  token: string,
  target: GcpMetricsTarget,
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal; now?: Date; windowMinutes?: number } = {},
): Promise<EnvironmentMetricsReport> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? new Date();
  const windowMinutes = options.windowMinutes ?? 10;
  const windowSeconds = windowMinutes * 60;
  const endTime = now.toISOString();
  const startTime = new Date(now.getTime() - windowSeconds * 1000).toISOString();
  const dailyStart = new Date(now.getTime() - 48 * 3600 * 1000).toISOString();
  const jobStart = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();
  const align = `${windowSeconds}s`;

  const services: Record<string, ServiceMetricsReading> = {};
  const storage: Record<string, StorageMetricsReading> = {};
  const queues: Record<string, QueueMetricsReading> = {};
  let database: DatabaseMetricsReading | undefined;
  let cache: CacheMetricsReading | undefined;
  const warnings: string[] = [];
  let forbidden = false;
  let hadSuccess = false;

  const safeQuery = async (
    label: string,
    fn: () => Promise<void>,
  ) => {
    try {
      await fn();
      hadSuccess = true;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/HTTP 403/.test(msg)) {
        forbidden = true;
        return;
      }
      warnings.push(`${label}: ${msg}`);
    }
  };

  const tasks: Array<Promise<void>> = [];

  for (const svc of target.services) {
    if (svc.kind === 'cron') {
      tasks.push(safeQuery(`job ${svc.logicalName}`, async () => {
        const series = await querySeries(token, target.gcpProjectId, {
          filter: `metric.type = "run.googleapis.com/job/completed_execution_count" AND resource.type = "cloud_run_job" AND resource.labels.location = ${JSON.stringify(svc.region)} AND resource.labels.job_name = ${JSON.stringify(svc.nativeName)}`,
          startTime: jobStart,
          endTime,
          alignmentPeriod: '86400s',
          perSeriesAligner: 'ALIGN_SUM',
          crossSeriesReducer: 'REDUCE_SUM',
          groupByFields: ['metric.label.result'],
        }, fetchImpl, options.signal);
        let succeeded = 0;
        let failed = 0;
        for (const entry of series) {
          const count = pointNumber(entry.points?.[0]) ?? 0;
          const res = (entry.metric?.labels?.result ?? '').toLowerCase();
          if (res.includes('fail') || res.includes('cancel')) failed += count;
          else if (count > 0) succeeded += count;
        }
        if (succeeded > 0 || failed > 0) {
          const summary = failed > 0
            ? `${failed} failed / ${succeeded} ok (24h)`
            : `${succeeded} ok (24h)`;
          services[svc.logicalName] = { ...services[svc.logicalName], lastExecution: summary };
        }
      }));
      continue;
    }

    const resType = svc.kind === 'worker' ? 'cloud_run_worker_pool' : 'cloud_run_revision';
    const nameLabel = svc.kind === 'worker' ? 'worker_pool_name' : 'service_name';
    const scope = `resource.type = "${resType}" AND resource.labels.location = ${JSON.stringify(svc.region)} AND resource.labels.${nameLabel} = ${JSON.stringify(svc.nativeName)}`;

    tasks.push(safeQuery(`${svc.logicalName} cpu`, async () => {
      const series = await querySeries(token, target.gcpProjectId, {
        filter: `metric.type = "run.googleapis.com/container/cpu/utilizations" AND ${scope}`,
        startTime,
        endTime,
        alignmentPeriod: align,
        perSeriesAligner: 'ALIGN_PERCENTILE_50',
        crossSeriesReducer: 'REDUCE_MEAN',
      }, fetchImpl, options.signal);
      const val = latestPoint(series);
      if (val !== undefined) {
        services[svc.logicalName] = { ...services[svc.logicalName], cpuPct: clampPct(val, true) };
      }
    }));

    tasks.push(safeQuery(`${svc.logicalName} memory`, async () => {
      const series = await querySeries(token, target.gcpProjectId, {
        filter: `metric.type = "run.googleapis.com/container/memory/utilizations" AND ${scope}`,
        startTime,
        endTime,
        alignmentPeriod: align,
        perSeriesAligner: 'ALIGN_PERCENTILE_50',
        crossSeriesReducer: 'REDUCE_MEAN',
      }, fetchImpl, options.signal);
      const val = latestPoint(series);
      if (val !== undefined) {
        services[svc.logicalName] = { ...services[svc.logicalName], memoryPct: clampPct(val, true) };
      }
    }));

    tasks.push(safeQuery(`${svc.logicalName} instances`, async () => {
      const series = await querySeries(token, target.gcpProjectId, {
        filter: `metric.type = "run.googleapis.com/container/instance_count" AND ${scope}`,
        startTime,
        endTime,
        alignmentPeriod: align,
        perSeriesAligner: 'ALIGN_MEAN',
        crossSeriesReducer: 'REDUCE_SUM',
      }, fetchImpl, options.signal);
      const val = latestPoint(series);
      if (val !== undefined) {
        services[svc.logicalName] = { ...services[svc.logicalName], instances: Math.round(val) };
      }
    }));

    if (svc.kind === 'web') {
      tasks.push(safeQuery(`${svc.logicalName} requests`, async () => {
        const series = await querySeries(token, target.gcpProjectId, {
          filter: `metric.type = "run.googleapis.com/request_count" AND ${scope}`,
          startTime,
          endTime,
          alignmentPeriod: align,
          perSeriesAligner: 'ALIGN_SUM',
          crossSeriesReducer: 'REDUCE_SUM',
          groupByFields: ['metric.label.response_code_class'],
        }, fetchImpl, options.signal);
        let total = 0;
        let errors5xx = 0;
        for (const entry of series) {
          const count = pointNumber(entry.points?.[0]) ?? 0;
          total += count;
          if (entry.metric?.labels?.response_code_class === '5xx') errors5xx += count;
        }
        if (series.length > 0) {
          const rps = Math.round((total / windowSeconds) * 100) / 100;
          const errorRatePct = total > 0 ? Math.round((errors5xx / total) * 1000) / 10 : 0;
          services[svc.logicalName] = { ...services[svc.logicalName], rps, errorRatePct };
        }
      }));
    }
  }

  const dbTarget = target.database;
  if (dbTarget) {
    const dbProject = dbTarget.gcpProjectId;
    const dbId = `${dbProject}:${dbTarget.instanceName}`;
    const dbScope = `resource.type = "cloudsql_database" AND resource.labels.database_id = ${JSON.stringify(dbId)}`;
    const readDbMetric = (metric: string, assign: (val: number) => void) =>
      safeQuery(`database ${metric}`, async () => {
        const series = await querySeries(token, dbProject, {
          filter: `metric.type = "cloudsql.googleapis.com/${metric}" AND ${dbScope}`,
          startTime,
          endTime,
          alignmentPeriod: align,
          perSeriesAligner: 'ALIGN_MEAN',
          crossSeriesReducer: 'REDUCE_MAX',
        }, fetchImpl, options.signal);
        const val = latestPoint(series);
        if (val !== undefined) {
          database ??= {};
          assign(val);
        }
      });

    tasks.push(
      readDbMetric('database/cpu/utilization', v => { database!.cpuPct = clampPct(v, true); }),
      readDbMetric('database/memory/utilization', v => { database!.memoryPct = clampPct(v, true); }),
      readDbMetric('database/disk/utilization', v => { database!.storagePct = clampPct(v, true); }),
      readDbMetric('database/postgresql/num_backends', v => { database!.connections = Math.round(v); }),
    );
  }

  for (const bucket of target.storage) {
    tasks.push(safeQuery(`storage ${bucket.logicalName}`, async () => {
      const series = await querySeries(token, target.gcpProjectId, {
        filter: `metric.type = "storage.googleapis.com/storage/total_bytes" AND resource.type = "gcs_bucket" AND resource.labels.bucket_name = ${JSON.stringify(bucket.bucketName)}`,
        startTime: dailyStart,
        endTime,
      }, fetchImpl, options.signal);
      const val = sumLatestPoints(series);
      if (val !== undefined) {
        storage[bucket.logicalName] = { sizeBytes: Math.max(0, Math.round(val)) };
      }
    }));
  }

  if (target.cache) {
    tasks.push(safeQuery('cache memory', async () => {
      const series = await querySeries(token, target.gcpProjectId, {
        filter: `metric.type = "redis.googleapis.com/stats/memory/usage_ratio" AND resource.type = "redis_instance" AND resource.labels.instance_id = ${JSON.stringify(target.cache!.instanceName)}`,
        startTime,
        endTime,
        alignmentPeriod: align,
        perSeriesAligner: 'ALIGN_MEAN',
        crossSeriesReducer: 'REDUCE_MAX',
      }, fetchImpl, options.signal);
      const val = latestPoint(series);
      if (val !== undefined) {
        cache = { memoryPct: clampPct(val, true) };
      }
    }));
  }

  for (const queue of target.queues) {
    tasks.push(safeQuery(`queue ${queue.logicalName}`, async () => {
      const series = await querySeries(token, target.gcpProjectId, {
        filter: `metric.type = "pubsub.googleapis.com/subscription/oldest_unacked_message_age_by_region" AND resource.type = "pubsub_subscription" AND resource.labels.subscription_id = ${JSON.stringify(queue.subscriptionId)}`,
        startTime,
        endTime,
        alignmentPeriod: align,
        perSeriesAligner: 'ALIGN_MAX',
        crossSeriesReducer: 'REDUCE_MAX',
      }, fetchImpl, options.signal);
      const val = latestPoint(series);
      if (val !== undefined) {
        queues[queue.logicalName] = { oldestUnackedSeconds: Math.max(0, Math.round(val)) };
      }
    }));
  }

  await Promise.all(tasks);

  if (forbidden && !hadSuccess) {
    return {
      state: 'unavailable',
      windowMinutes,
      observedAt: endTime,
      reason: 'Google Cloud Monitoring viewer access is not granted yet. Enable alarms via hv_launch to allow live metrics reads.',
    };
  }

  const hasData = Object.keys(services).length > 0
    || Boolean(database)
    || Object.keys(storage).length > 0
    || Boolean(cache)
    || Object.keys(queues).length > 0;

  if (!hasData && warnings.length > 0) {
    return {
      state: 'unavailable',
      windowMinutes,
      observedAt: endTime,
      reason: warnings[0],
      warnings,
    };
  }

  return {
    state: warnings.length > 0 ? 'partial' : hasData ? 'reported' : 'unavailable',
    windowMinutes,
    observedAt: endTime,
    ...(Object.keys(services).length ? { services } : {}),
    ...(database ? { database } : {}),
    ...(Object.keys(storage).length ? { storage } : {}),
    ...(cache ? { cache } : {}),
    ...(Object.keys(queues).length ? { queues } : {}),
    ...(!hasData ? { reason: 'No recent Cloud Monitoring data points were returned for this environment.' } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}
