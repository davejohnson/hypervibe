import { createHash } from 'node:crypto';
import type { EngineConfiguration } from '../../../../domain/ports/infrastructure-engine.port.js';
import type { MonitoredGcpService } from '../../../../domain/spec/runtime-observation.js';
import type { EnvironmentSpec } from '../../../../domain/spec/spec.schema.js';

export interface GcpMetricTarget {
  kind: 'database' | 'cache' | 'queue' | 'storage';
  name: string;
  native: string;
  region: string;
  /** Bound tenant name on a shared Cloud SQL instance. */
  tenantDatabase?: string;
}

type DashboardScope = { repository: string; environmentName: string; services: Record<string, MonitoredGcpService>; gcp: { projectId: string }; alarmEmail?: EnvironmentSpec['alarmEmail'] };

/** Project-owner-reviewed charts and alert policies for one environment’s applied resource identities. */
export function buildGcpObservationDashboard(binding: DashboardScope, key: string, targets: GcpMetricTarget[] = []): EngineConfiguration {
  const project = binding.gcp.projectId;
  const title = binding.repository + ' / ' + binding.environmentName;
  const depends_on = ['google_project_service.monitoring_googleapis_com'];
  const dashboard: Record<string, unknown> = {};
  const alerts: Record<string, unknown> = {};
  const widgets: unknown[] = [];
  const resources: EngineConfiguration['resources'] = {};
  // Give a new recipient a distinct channel. Never redirect another policy that uses the old channel.
  const emails = binding.alarmEmail;
  const channels: Record<string, unknown> = {};
  for (const email of Array.isArray(emails) ? [...emails].sort() : emails ? [emails] : []) {
    const id = key + '_' + createHash('sha256').update(email).digest('hex').slice(0, 16);
    channels[id] = {
      project, type: 'email', display_name: title + ' / Incident email', labels: { email_address: email }, enabled: true, force_delete: false, depends_on,
    };
    resources['google_monitoring_notification_channel.' + id] = {
      kind: 'service', actionId: 'monitor:email:' + id, name: title + ' incident email', requiresConfirm: true,
    };
  }
  const delivery = emails ? {
    notification_channels: Object.keys(channels).map(id => '${google_monitoring_notification_channel.' + id + '.id}'),
    alert_strategy: [{ notification_prompts: ['OPENED', 'CLOSED'] }],
  } : {};
  for (const [name, service] of Object.entries(binding.services).sort(([a], [b]) => a.localeCompare(b))) {
    const job = service.workloadKind === 'cron';
    const worker = service.workloadKind === 'worker' && !service.serviceId.includes('/services/');
    const type = job ? 'cloud_run_job' : worker ? 'cloud_run_worker_pool' : 'cloud_run_revision';
    const label = job ? 'job_name' : worker ? 'worker_pool_name' : 'service_name';
    const nativeName = service.serviceId.split('/').at(-1)!;
    const scope = `resource.type = "${type}" AND resource.labels.project_id = "${project}" AND resource.labels.location = "${service.region}" AND resource.labels.${label} = "${nativeName}"`;
    const metric = (value: string) => `metric.type = "run.googleapis.com/${value}" AND ${scope}`;
    const base = metric(job ? 'job/completed_execution_count' : worker ? 'container/instance_count' : 'request_count');
    widgets.push({
      title: name + (job ? ' — completed executions by result' : worker ? ' — instances' : ' — requests by status class'),
      xyChart: { dataSets: [{ plotType: 'LINE', timeSeriesQuery: { timeSeriesFilter: { filter: base, aggregation: {
        alignmentPeriod: '300s', perSeriesAligner: worker ? 'ALIGN_MEAN' : 'ALIGN_SUM', crossSeriesReducer: 'REDUCE_SUM',
        ...(!worker ? { groupByFields: [job ? 'metric.label.result' : 'metric.label.response_code_class'] } : {}),
      } } } }] },
    });
    const signal = job ? 'failed execution' : worker ? 'failed health probe' : 'HTTP 5xx response';
    const filter = job ? base + ' AND metric.labels.result = monitoring.regex.full_match("(?i)(fail(ed|ure)?|cancel(l)?ed)")'
      : worker ? metric('container/completed_probe_count') + ' AND metric.labels.is_healthy = "false"'
      : base + ' AND metric.labels.response_code_class = "5xx"';
    const alertKey = key + '_' + createHash('sha256').update(name).digest('hex').slice(0, 16);
    const alertTitle = name + ' — ' + signal;
    // Dashboard counts still include every 5xx. Preserve existing dashboard-only policies on upgrade.
    const threshold = emails && !worker && !job ? 2 : 0;
    alerts[alertKey] = { project, display_name: title + ' / ' + alertTitle, enabled: true, combiner: 'OR', ...delivery,
      conditions: [{ display_name: alertTitle, condition_threshold: [{ filter, comparison: 'COMPARISON_GT', threshold_value: threshold, duration: '0s',
        aggregations: [{ alignment_period: '300s', per_series_aligner: 'ALIGN_SUM', cross_series_reducer: 'REDUCE_SUM' }] }] }],
      documentation: [{ mime_type: 'text/markdown', content:
        (emails ? `Ask Hypervibe to investigate **${name}** in **${title}** around the incident time.\n\n` : '')
        + `Review the Cloud Run ${job ? 'executions' : 'logs'} for **${nativeName}** in **${service.region}** around the incident time.` }],
      depends_on };
    resources['google_monitoring_alert_policy.' + alertKey] = { kind: 'service', actionId: 'monitor:alert:' + alertKey, name: alertTitle + ' alert', billable: true, requiresConfirm: true, costAttributes: ['conditions'] };
    // A pool can restart between health probes. Google requires a separate,
    // rate-limited log policy. Ignore messages printed by application code.
    if (worker) {
      const id = key + '_' + createHash('sha256').update(JSON.stringify(['worker-oom', name])).digest('hex').slice(0, 16);
      const label = name + ' — worker ran out of memory';
      alerts[id] = { project, display_name: title + ' / ' + label, enabled: true, combiner: 'OR',
        ...(emails && { notification_channels: delivery.notification_channels }),
        alert_strategy: [{ notification_rate_limit: [{ period: '300s' }], notification_prompts: ['OPENED'] }],
        conditions: [{ display_name: label, condition_matched_log: [{
          filter: scope + ' AND log_id("run.googleapis.com/varlog/system") AND "Out-of-memory event detected in container"',
        }] }],
        documentation: [{ mime_type: 'text/markdown', content:
          `Check the logs for **${nativeName}** in **${service.region}** for repeated restarts and unfinished jobs.` }],
        depends_on };
      resources['google_monitoring_alert_policy.' + id] = { kind: 'service', actionId: 'monitor:alert:' + id, name: label + ' alert', billable: true, requiresConfirm: true, costAttributes: ['conditions'] };
    }
  }
  // Metric filters follow Google's metric descriptors and monitored-resource labels. Only applied native IDs enter them.
  const types = {
    database: { type: 'cloudsql_database', label: 'database_id', metric: 'cloudsql.googleapis.com/database/cpu/utilization', problem: 'high CPU utilization', threshold: 0.85 },
    cache: { type: 'redis_instance', label: 'instance_id', metric: 'redis.googleapis.com/stats/memory/usage_ratio', problem: 'high memory usage', threshold: 0.80 },
    queue: { type: 'pubsub_subscription', label: 'subscription_id', metric: 'pubsub.googleapis.com/subscription/oldest_unacked_message_age_by_region', problem: 'oldest unacknowledged message age', threshold: 600 },
    storage: { type: 'gcs_bucket', label: 'bucket_name', metric: 'storage.googleapis.com/api/request_count', problem: 'server errors', threshold: 0 },
  };
  for (const target of targets) {
    const shared = target.kind === 'database' && target.tenantDatabase;
    const { type, label } = types[target.kind];
    const { metric, problem, threshold } = shared
      ? { metric: 'cloudsql.googleapis.com/database/postgresql/deadlock_count', problem: 'detected deadlocks', threshold: 0 }
      : types[target.kind];
    const id = target.kind === 'database' ? project + ':' + target.native : target.native;
    const base = [`metric.type = "${metric}"`, `resource.type = "${type}"`, 'resource.labels.project_id = ' + JSON.stringify(project),
      'resource.labels.' + label + ' = ' + JSON.stringify(id),
      ...(shared ? ['metric.labels.database = ' + JSON.stringify(target.tenantDatabase)] : []),
      ...(['cache', 'database'].includes(target.kind) ? ['resource.labels.region = ' + JSON.stringify(target.region)] : [])].join(' AND ');
    const count = target.kind === 'storage' || Boolean(shared);
    const filter = target.kind === 'storage' ? base + ' AND metric.labels.response_code = monitoring.regex.full_match("(?i)(INTERNAL|UNAVAILABLE|DEADLINE_EXCEEDED)")' : base;
    const aligner = count ? 'ALIGN_SUM' : target.kind === 'queue' ? 'ALIGN_MAX' : 'ALIGN_MEAN';
    const reducer = count ? 'REDUCE_SUM' : 'REDUCE_MAX';
    const labelText = target.kind + ' ' + target.name + ' — ' + problem;
    widgets.push({ title: labelText, xyChart: { dataSets: [{ plotType: 'LINE', timeSeriesQuery: { timeSeriesFilter: {
      filter, aggregation: { alignmentPeriod: '300s', perSeriesAligner: aligner, crossSeriesReducer: reducer },
    } } }] } });
    // Keep the logical address stable across native replacement; the monitored resource filter changes in place.
    const alertKey = key + '_' + createHash('sha256').update(JSON.stringify([target.kind, target.name])).digest('hex').slice(0, 16);
    alerts[alertKey] = { project, display_name: title + ' / ' + labelText, enabled: true, combiner: 'OR', ...delivery, conditions: [{
      display_name: labelText, condition_threshold: [{ filter, comparison: 'COMPARISON_GT', threshold_value: threshold,
        duration: count ? '0s' : '300s', aggregations: [{ alignment_period: '300s', per_series_aligner: aligner, cross_series_reducer: reducer }] }],
    }], depends_on };
    resources['google_monitoring_alert_policy.' + alertKey] = { kind: target.kind, actionId: 'monitor:alert:' + alertKey, name: labelText + ' alert', billable: true, requiresConfirm: true, costAttributes: ['conditions'] };
  }
  if (!widgets.length) return { files: {}, resources: {} };
  dashboard[key] = { project, dashboard_json: JSON.stringify({ displayName: title + ' / Runtime', gridLayout: { columns: '2', widgets } }), depends_on };
  resources['google_monitoring_dashboard.' + key] = { kind: 'service', actionId: 'monitor:dashboard:' + key, name: title + ' Cloud Monitoring dashboard', requiresConfirm: true };
  const resource = { google_monitoring_dashboard: dashboard, google_monitoring_alert_policy: alerts,
    ...(emails && { google_monitoring_notification_channel: channels }),
  };
  return { files: { ['observer-dashboard-' + key.replaceAll('_', '-') + '.tf.json']: { resource } }, resources };
}
