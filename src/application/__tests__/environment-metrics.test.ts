import { describe, expect, it, vi } from 'vitest';
import { readGcpMetrics } from '../../adapters/providers/gcp/gcp-metrics.js';
import { readAwsMetrics } from '../../adapters/providers/aws/aws-metrics.js';
import { readAzureMetrics } from '../../adapters/providers/azure/azure-metrics.js';
import { formatBytes, formatDurationShort } from '../../domain/services/runtime-metrics.js';
import { liveOverlayFromCommands } from '../../presentation/terminal-diagram-live.js';
import { environmentDiagram } from '../../presentation/terminal-diagram.js';
import type { ProjectSpec } from '../../domain/spec/spec.schema.js';
import { commandSuccess } from '../results.js';

describe('cloud runtime metrics readers', () => {
  it('formats byte sizes and lag durations cleanly', () => {
    expect(formatBytes(0)).toBe('empty');
    expect(formatBytes(668_991_488)).toBe('638 MB');
    expect(formatBytes(1_610_612_736)).toBe('1.5 GB');
    expect(formatDurationShort(42)).toBe('42s');
    expect(formatDurationShort(480)).toBe('8m');
    expect(formatDurationShort(5400)).toBe('1.5h');
  });

  it('reads GCP Cloud Run, Cloud SQL, GCS, Redis, and Pub/Sub metrics from Cloud Monitoring', async () => {
    const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = decodeURIComponent(String(input));
      const ok = (timeSeries: unknown[]) => new Response(JSON.stringify({ timeSeries }), { status: 200 });
      if (url.includes('container/cpu/utilizations') && url.includes('svc-web')) {
        return ok([{ points: [{ value: { doubleValue: 0.34 } }] }]);
      }
      if (url.includes('container/memory/utilizations') && url.includes('svc-web')) {
        return ok([{ points: [{ value: { doubleValue: 0.62 } }] }]);
      }
      if (url.includes('container/instance_count') && url.includes('svc-web')) {
        return ok([{ points: [{ value: { doubleValue: 2 } }] }]);
      }
      if (url.includes('run.googleapis.com/request_count')) {
        return ok([
          { metric: { labels: { response_code_class: '2xx' } }, points: [{ value: { int64Value: '588' } }] },
          { metric: { labels: { response_code_class: '5xx' } }, points: [{ value: { int64Value: '12' } }] },
        ]);
      }
      if (url.includes('job/completed_execution_count')) {
        return ok([
          { metric: { labels: { result: 'succeeded' } }, points: [{ value: { int64Value: '4' } }] },
        ]);
      }
      if (url.includes('database/cpu/utilization')) return ok([{ points: [{ value: { doubleValue: 0.28 } }] }]);
      if (url.includes('database/memory/utilization')) return ok([{ points: [{ value: { doubleValue: 0.51 } }] }]);
      if (url.includes('database/disk/utilization')) return ok([{ points: [{ value: { doubleValue: 0.19 } }] }]);
      if (url.includes('database/postgresql/num_backends')) return ok([{ points: [{ value: { doubleValue: 14 } }] }]);
      if (url.includes('storage/total_bytes')) return ok([{ points: [{ value: { doubleValue: 668_991_488 } }] }]);
      if (url.includes('redis.googleapis.com/stats/memory/usage_ratio')) return ok([{ points: [{ value: { doubleValue: 0.45 } }] }]);
      if (url.includes('oldest_unacked_message_age_by_region')) return ok([{ points: [{ value: { int64Value: '180' } }] }]);
      return ok([]);
    }) as unknown as typeof fetch;

    const report = await readGcpMetrics('token', {
      gcpProjectId: 'demo-proj',
      region: 'us-central1',
      services: [
        { logicalName: 'web', kind: 'web', nativeName: 'svc-web', region: 'us-central1' },
        { logicalName: 'cron', kind: 'cron', nativeName: 'job-cron', region: 'us-central1' },
      ],
      database: { gcpProjectId: 'demo-proj', instanceName: 'pg-main', region: 'us-central1' },
      storage: [{ logicalName: 'documents', bucketName: 'demo-proj-prod-documents' }],
      cache: { instanceName: 'redis-main', region: 'us-central1' },
      queues: [{ logicalName: 'jobs', subscriptionId: 'jobs-sub' }],
    }, { fetchImpl, windowMinutes: 10 });

    expect(report.state).toBe('reported');
    expect(report.services?.web).toEqual({ cpuPct: 34, memoryPct: 62, instances: 2, rps: 1, errorRatePct: 2 });
    expect(report.services?.cron).toEqual({ lastExecution: '4 ok (24h)' });
    expect(report.database).toEqual({ cpuPct: 28, memoryPct: 51, storagePct: 19, connections: 14 });
    expect(report.storage?.documents).toEqual({ sizeBytes: 668_991_488 });
    expect(report.cache).toEqual({ memoryPct: 45 });
    expect(report.queues?.jobs).toEqual({ oldestUnackedSeconds: 180 });
  });

  it('sums Google Cloud Storage total_bytes across multiple storage classes', async () => {
    const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = decodeURIComponent(String(input));
      if (url.includes('storage/total_bytes')) {
        return new Response(JSON.stringify({
          timeSeries: [
            { metric: { labels: { storage_class: 'STANDARD' } }, points: [{ value: { doubleValue: 1024 } }] },
            { metric: { labels: { storage_class: 'NEARLINE' } }, points: [{ value: { doubleValue: 2048 } }] },
          ],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ timeSeries: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    const report = await readGcpMetrics('token', {
      gcpProjectId: 'demo-proj',
      region: 'us-central1',
      services: [],
      storage: [{ logicalName: 'documents', bucketName: 'demo-proj-prod-documents' }],
      queues: [],
    }, { fetchImpl });

    expect(report.state).toBe('reported');
    expect(report.storage?.documents).toEqual({ sizeBytes: 3072 });
  });

  it('reports honest unavailability on GCP 403 permission errors', async () => {
    const fetchImpl = vi.fn(async () => new Response('Forbidden', { status: 403 })) as unknown as typeof fetch;
    const report = await readGcpMetrics('token', {
      gcpProjectId: 'demo-proj',
      region: 'us-central1',
      services: [{ logicalName: 'web', kind: 'web', nativeName: 'svc-web', region: 'us-central1' }],
      storage: [],
      queues: [],
    }, { fetchImpl });

    expect(report.state).toBe('unavailable');
    expect(report.reason).toContain('Monitoring viewer access');
    expect(report.services).toBeUndefined();
  });

  it('reads AWS ECS, Aurora writer, and S3 bucket metrics in batched CloudWatch queries', async () => {
    const send = vi.fn(async (cmd: { input: { MetricDataQueries: Array<{ Id: string; MetricStat: { Metric: { MetricName: string } } }> } }) => {
      const results = cmd.input.MetricDataQueries.map((q) => {
        const name = q.MetricStat.Metric.MetricName;
        const map: Record<string, number> = {
          CPUUtilization: 41.5,
          MemoryUtilization: 58.2,
          ACUUtilization: 33.0,
          DatabaseConnections: 9,
          BucketSizeBytes: 12_582_912,
          NumberOfObjects: 420,
        };
        return { Id: q.Id, Values: [map[name] ?? 0] };
      });
      return { MetricDataResults: results };
    });

    const report = await readAwsMetrics(
      { accessKeyId: 'ak', secretAccessKey: 'sk' },
      {
        region: 'us-east-1',
        clusterName: 'hv-demo-prod',
        services: [{ logicalName: 'web', serviceName: 'hv-demo-prod-web' }],
        databaseWriterId: 'hv-demo-shared-1',
        storage: [{ logicalName: 'uploads', bucketName: 'hv-demo-prod-uploads-123456789012' }],
      },
      { client: { send } as never },
    );

    expect(report.state).toBe('reported');
    expect(report.services?.web).toEqual({ cpuPct: 41.5, memoryPct: 58.2 });
    expect(report.database).toEqual({ cpuPct: 41.5, capacityPct: 33, connections: 9 });
    expect(report.storage?.uploads).toEqual({ sizeBytes: 12_582_912, objectCount: 420 });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('reads Azure Container Apps, PostgreSQL, and Storage metrics and renders them in diagrams', async () => {
    const restImpl = vi.fn(async (_t: unknown, _s: unknown, _m: string, url: string) => {
      if (url.includes('containerApps/web')) {
        return {
          status: 200,
          body: {
            value: [
              { name: { value: 'UsageNanoCores' }, timeseries: [{ data: [{ average: 250_000_000 }] }] },
              { name: { value: 'WorkingSetBytes' }, timeseries: [{ data: [{ average: 536_870_912 }] }] },
              { name: { value: 'Requests' }, timeseries: [{ data: [{ total: 900 }] }] },
              { name: { value: 'Replicas' }, timeseries: [{ data: [{ average: 2 }] }] },
            ],
          },
        };
      }
      if (url.includes('flexibleServers/pg')) {
        return {
          status: 200,
          body: {
            value: [
              { name: { value: 'cpu_percent' }, timeseries: [{ data: [{ average: 22 }] }] },
              { name: { value: 'memory_percent' }, timeseries: [{ data: [{ average: 44 }] }] },
              { name: { value: 'storage_percent' }, timeseries: [{ data: [{ average: 31 }] }] },
              { name: { value: 'active_connections' }, timeseries: [{ data: [{ average: 7 }] }] },
            ],
          },
        };
      }
      return {
        status: 200,
        body: {
          value: [
            { name: { value: 'UsedCapacity' }, timeseries: [{ data: [{ average: 0 }] }] },
          ],
        },
      };
    });

    const report = await readAzureMetrics(
      {} as never,
      {
        services: [{ logicalName: 'web', kind: 'web', resourceId: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.App/containerApps/web', cpuCores: 0.5, memoryGi: 1 }],
        databaseResourceId: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.DBforPostgreSQL/flexibleServers/pg',
        storageAccountResourceId: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Storage/storageAccounts/files',
        storageNames: ['uploads'],
      },
      { restImpl: restImpl as never },
    );

    expect(report.state).toBe('reported');
    expect(report.services?.web).toEqual({ cpuPct: 50, memoryPct: 50, rps: 3, instances: 2 });
    expect(report.database).toEqual({ cpuPct: 22, memoryPct: 44, storagePct: 31, connections: 7 });
    expect(report.storage?.uploads).toEqual({ sizeBytes: 0 });

    // End-to-end overlay -> diagram rendering
    const overlay = liveOverlayFromCommands(
      'production',
      commandSuccess({ environment: 'production', database: { status: 'available' } }),
      commandSuccess({ service: 'web', check: { ok: true, status: 200, latencyMs: 39 } }),
      report,
    );
    const spec = {
      version: 1,
      project: 'demo',
      environments: {
        production: {
          hosting: { provider: 'azure' },
          domain: 'demo.example.com',
          services: { web: { workloadKind: 'web' } },
          database: { placement: 'dedicated' },
          storage: { uploads: { provider: 'azureblob', type: 'bucket', injectInto: ['web'] } },
          cache: { provider: 'redis' },
          queues: { jobs: { provider: 'postgres' } },
          envVars: {},
          email: { enabled: false },
        },
      },
    } as unknown as ProjectSpec;

    const diagram = environmentDiagram(spec, 'production', spec.environments.production!, {
      width: 92,
      live: { ...overlay, cache: { memoryPct: 45 }, queues: { jobs: { lagLabel: '3m', oldestUnackedSeconds: 180 } } },
    });

    expect(diagram).toContain('CPU ███░░░ 50%');
    expect(diagram).toContain('MEM ███░░░ 50%');
    expect(diagram).toContain('3.0 req/s');
    expect(diagram).toContain('7 conn');
    expect(diagram).toContain('DSK ██░░░░ 31%');
    expect(diagram).toContain('empty');
    expect(diagram).toContain('MEM ███░░░ 45%');
    expect(diagram).toContain('lag 3m');
    expect(diagram).toContain('Metrics window: last 10m');
  });
});
