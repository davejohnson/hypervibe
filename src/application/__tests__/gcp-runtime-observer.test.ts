import { describe, expect, it, beforeEach, vi } from 'vitest';
import { ensureGcpRuntimeObserver, gcpObserverNeedsRevocation, planGcpRuntimeObserver } from '../gcp-runtime-observer.js';
import { runGcpProjectSetup, getGcpProjectSetupContribution } from '../../domain/services/gcp-project-setup.service.js';
import { disableGcpObserverConfiguration, observerKey, retainObserverRemovals } from '../../adapters/providers/gcp/tofu/gcp-observer.config.js';
import type { EngineConfiguration } from '../../domain/ports/infrastructure-engine.port.js';
import type { ProjectSpec } from '../../domain/spec/spec.schema.js';
import type { CommandContext } from '../context.js';
import type { Project } from '../../domain/entities/project.entity.js';

vi.mock('../../domain/services/gcp-project-setup.service.js', () => ({ runGcpProjectSetup: vi.fn(), getGcpProjectSetupContribution: vi.fn() }));
vi.mock('../../domain/services/cloud-prepare.execute.js', () => ({ getDefaultAdminAccessToken: vi.fn(async () => 'admin-token') }));

const project = { id: 'project-x', name: 'app' } as Project;
const spec = (enabled = true) => ({ project: 'app', environments: { dev: {
  hosting: { provider: 'cloudrun', region: 'us-central1' }, services: { api: {}, daily: { workloadKind: 'cron' } },
  ...(enabled ? { alarms: true } : {}),
} } }) as unknown as ProjectSpec;
const setup = vi.mocked(runGcpProjectSetup);
let previous: EngineConfiguration | undefined;
let scope: Record<string, unknown>;
const record = vi.fn((_id: string, changed: Record<string, unknown>) => { Object.assign(scope, changed); });
const context = { repos: { environments: { findByProjectAndName: () => ({ id: 'env-x', platformBindings: scope }), updatePlatformBindings: record } } } as unknown as CommandContext;
const run = (enabled?: boolean, approve?: boolean) => ensureGcpRuntimeObserver(context, {
  spec: spec(enabled), project, environmentName: 'dev', ...(approve && { approveAccess: ['runtime-observer'], gcpSetupPlanId: 'reviewed' }),
});
const resource = (configuration: EngineConfiguration) => Object.assign({}, ...Object.entries(configuration.files)
  .filter(([file]) => /^observer-[0-9a-f]+\.tf\.json$/.test(file)).map(([, doc]) => (doc as { resource: object }).resource)) as Record<string, Record<string, Record<string, unknown>>>;

beforeEach(() => {
  vi.clearAllMocks();
  previous = undefined;
  scope = { provider: 'cloudrun', projectId: 'hv-test-project', environmentId: 'us-central1', services: { api: { serviceId: 'web-v2' }, daily: { jobName: 'daily-902' } } };
  vi.mocked(getGcpProjectSetupContribution).mockImplementation(() => previous);
  setup.mockImplementation(async (params) => {
    if (params.confirm) previous = params.contribution.configuration;
    return { success: true, mode: params.confirm ? 'confirm' : 'preview', planId: 'reviewed', actions: [] };
  });
});

describe('Google Cloud Monitoring alarms setup', () => {
  it('creates service alarms from alarms: true with no GitHub identity, lets the deployment identity read them, and removes them on opt-out', async () => {
    await expect(run(false)).resolves.toBeUndefined();
    expect(setup).not.toHaveBeenCalled();
    const owner = { ...project, policies: { cloudPreparation: { cloudrun: { provider: 'cloudrun', version: 'gcp-cloudrun-v2', preparedAt: '2026-12-01T00:00:00.000Z',
      gcpProjectId: 'hv-test-project', deployServiceAccountEmail: 'hypervibe-deploy@hv-test-project.iam.gserviceaccount.com' } } } } as typeof project;
    const plan = await ensureGcpRuntimeObserver(context, { project: owner, spec: spec(true), environmentName: 'dev' });
    expect(plan).toMatchObject({ status: 'needs_access', accessId: 'runtime-observer', grants: { planId: 'reviewed' } });
    expect(record).not.toHaveBeenCalled();
    const input = setup.mock.lastCall![0];
    const graph = JSON.stringify(input.contribution.configuration.files);
    expect(graph).toContain('api — HTTP 5xx response');
    expect(graph).toContain('daily — failed execution');
    expect(graph).toContain('"role":"roles/monitoring.viewer"');
    expect(graph).toContain('serviceAccount:hypervibe-deploy@hv-test-project.iam.gserviceaccount.com');
    expect(graph).not.toContain('google_iam_workload_identity_pool');
    expect(JSON.stringify(input.runtimeObservationAccess)).toContain('No GitHub repository is used');
    await ensureGcpRuntimeObserver(context, { project: owner, spec: spec(true), environmentName: 'dev', approveAccess: ['runtime-observer'], gcpSetupPlanId: 'reviewed' });
    expect(gcpObserverNeedsRevocation(project.id, 'dev', scope)).toBe(true);
    await ensureGcpRuntimeObserver(context, { project: owner, spec: spec(false), environmentName: 'dev', approveAccess: ['runtime-observer'], gcpSetupPlanId: 'reviewed' });
    const removed = setup.mock.lastCall![0];
    expect(JSON.stringify(removed.contribution.configuration.files)).not.toContain('roles/monitoring.viewer');
    expect(removed.runtimeObservationAccess!.join(' ')).toContain('Remove the read-only Cloud Monitoring access');
    expect(gcpObserverNeedsRevocation(project.id, 'dev', scope)).toBe(false);
  });

  it('cleanly disables a legacy GCP observer WIF pool and service account when upgrading or opting out', async () => {
    const key = observerKey(project.id, 'dev');
    const file = key.replaceAll('_', '-') + '.tf.json';
    previous = {
      files: {
        [file]: {
          resource: {
            google_service_account: { [key]: { project: 'hv-test-project', account_id: 'hv-obs-1234', disabled: false } },
            google_iam_workload_identity_pool: { [key]: { project: 'hv-test-project', disabled: false } },
            google_iam_workload_identity_pool_provider: { [key]: { project: 'hv-test-project', disabled: false } },
            google_service_account_iam_member: { [key]: { role: 'roles/iam.workloadIdentityUser' } },
            google_project_iam_member: { [key]: { role: 'projects/hv-test-project/roles/' + key + '_logs' } },
          },
        },
      },
      resources: {
        ['google_service_account.' + key]: { actionId: 'observer:sa', kind: 'ci', name: 'sa' },
        ['google_service_account_iam_member.' + key]: { actionId: 'observer:impersonate', kind: 'ci', name: 'impersonate' },
        ['google_project_iam_member.' + key]: { actionId: 'observer:logs', kind: 'ci', name: 'logs' },
      },
    };
    scope.runtimeObserver = { provider: 'gcp' };
    const off = await run(false);
    expect(off?.status).toBe('needs_access');
    expect(setup.mock.lastCall![0].allowDestroyAddresses).toContain('google_service_account_iam_member.' + key);
    await run(false, true);
    expect(scope.runtimeObserver).toBeNull();
    expect(gcpObserverNeedsRevocation(project.id, 'dev', scope)).toBe(false);
    const disabled = resource(previous!);
    expect(disabled.google_service_account?.[key]?.disabled).toBe(true);
    expect(disabled.google_iam_workload_identity_pool_provider?.[key]?.disabled).toBe(true);
    expect(Object.keys(disabled).filter(t => t.endsWith('_iam_member'))).toEqual([]);
    const retry = disableGcpObserverConfiguration(previous!, key);
    expect(retainObserverRemovals(retry, previous, key)).toContain('google_service_account_iam_member.' + key);
  });

  it('rejects missing native workloads and failed access changes without publishing bindings', async () => {
    const native = scope.services;
    scope.services = {};
    await expect(run(true)).rejects.toThrow(/applied Cloud Run workload identity/);
    expect(setup).not.toHaveBeenCalled();
    scope.services = native;
    setup.mockResolvedValueOnce({ success: false, mode: 'confirm', error: 'Outcome unknown' });
    await expect(run(true, true)).resolves.toEqual({ status: 'blocked', message: 'Outcome unknown' });
    expect(record).not.toHaveBeenCalled();
    expect(scope.runtimeObserver).toBeUndefined();
    expect(JSON.stringify(setup.mock.lastCall![0].contribution)).not.toContain('admin-token');
  });
});

it('reconciles native dashboards and alerts for an applied resource-only environment', async () => {
  const selected = spec();
  const env = selected.environments.dev!;
  env.services = {};
  Object.assign(env, { database: { engine: 'postgres' }, storage: { photos: {} }, cache: { engine: 'redis' }, queues: { events: {} } });
  scope.services = {};
  scope.engine = { kind: 'opentofu', database: { instanceName: 'app-pg-1' }, cache: { instanceName: 'app-cache' }, storage: ['photos'], queues: ['events'] };
  const plan = await ensureGcpRuntimeObserver(context, { project, spec: selected, environmentName: 'dev' });
  expect(plan?.status).toBe('needs_access');
  const input = setup.mock.lastCall![0];
  const graph = JSON.stringify(input.contribution.configuration.files);
  for (const metric of ['database/cpu/utilization', 'stats/memory/usage_ratio', 'storage.googleapis.com/api/request_count', 'subscription/oldest_unacked_message_age_by_region']) expect(graph).toContain(metric);
  expect(graph).not.toContain('google_iam_workload_identity_pool');
  expect(record).not.toHaveBeenCalled();
});

it('retires only its former alert addresses and updates replacement filters', async () => {
  const selected = spec();
  const env = selected.environments.dev!;
  env.services = {};
  Object.assign(env, { storage: { photos: {} }, cache: {} });
  scope.services = {};
  scope.engine = { cache: { instanceName: 'redis-one' }, storage: ['photos'] };
  const params = { project, spec: selected, environmentName: 'dev' };
  const approval = { approveAccess: ['runtime-observer'], gcpSetupPlanId: 'reviewed' };
  await ensureGcpRuntimeObserver(context, { ...params, ...approval });
  const key = setup.mock.lastCall![0].contribution.id;
  const chart = (config: EngineConfiguration) => config.files['observer-dashboard-' + key.replaceAll('_', '-') + '.tf.json'] as {
    resource: { google_monitoring_alert_policy: Record<string, { display_name: string; conditions: { condition_threshold: { filter: string }[] }[] }> };
  };
  const first = chart(previous!).resource.google_monitoring_alert_policy;
  const cache = Object.keys(first).find(id => first[id]!.display_name.includes('cache redis'))!;
  const bucket = Object.keys(first).find(id => first[id]!.display_name.includes('storage photos'))!;
  expect(first[cache]!.conditions[0]!.condition_threshold[0]!.filter).toContain('"redis-one"');
  Object.assign(env, { storage: { uploads: {} } });
  scope.engine = { cache: { instanceName: 'redis-two' }, storage: ['uploads'] };
  await ensureGcpRuntimeObserver(context, params);
  const renamed = setup.mock.lastCall![0];
  const next = chart(renamed.contribution.configuration).resource.google_monitoring_alert_policy;
  expect(next[cache]!.conditions[0]!.condition_threshold[0]!.filter).toContain('"redis-two"');
  expect(next[bucket]).toBeUndefined();
  expect(Object.values(next).some(item => item.display_name.includes('storage uploads'))).toBe(true);
  expect(renamed.allowDestroyAddresses).toContain('google_monitoring_alert_policy.' + bucket);
  await ensureGcpRuntimeObserver(context, { ...params, ...approval });
  await expect(ensureGcpRuntimeObserver(context, params)).resolves.toBeUndefined();
  const unknown = 'google_monitoring_alert_policy.observer_0000000000000000_1111111111111111';
  previous!.resources[unknown] = { kind: 'service', name: 'foreign alarm', actionId: 'foreign-alarm' };
  await expect(ensureGcpRuntimeObserver(context, params)).rejects.toThrow(/unrecognized resource/);
});

it('updates alert filters when a deployed workload changes kind', async () => {
  await run(true, true);
  const selected = spec();
  selected.environments.dev!.services.daily!.workloadKind = 'worker';
  scope.services = { api: { serviceId: 'web-v2' }, daily: { workerPoolName: 'daily-worker-1' } };
  await ensureGcpRuntimeObserver(context, { project, spec: selected, environmentName: 'dev' });
  const input = setup.mock.lastCall![0];
  const desired = JSON.stringify(input.contribution.configuration.files);
  expect(desired).toContain('daily-worker-1');
  expect(desired).toContain('container/completed_probe_count');
  expect(desired).not.toContain('daily-902');
});

it('previews without forwarding launch approval and permits an empty, never-applied environment', async () => {
  const selected = spec();
  const params = { project, spec: selected, environmentName: 'dev', approveAccess: ['runtime-observer'], gcpSetupPlanId: 'prior-review' };
  const preview = await planGcpRuntimeObserver(context, params);
  expect(preview).toMatchObject({ requiresConfirm: true });
  expect(setup.mock.lastCall![0].confirm).toBe(false);
  expect(previous).toBeUndefined();
  selected.environments.dev!.services = {};
  scope = {};
  await expect(planGcpRuntimeObserver(context, params)).resolves.toBeUndefined();
});

it('filters shared Cloud SQL deadlocks by the exact bound tenant database on the instance', async () => {
  const selected = spec();
  Object.assign(selected.environments.dev!, { services: {}, database: { provider: 'cloudsql', placement: 'app' } });
  scope.engine = { database: { instanceName: 'shared-pg', placement: 'app', databaseName: 'tenant_dev', region: 'us-central1', gcpProjectId: 'hv-test-project', tenantId: 'env-x' } };
  const preview = await ensureGcpRuntimeObserver(context, { project, spec: selected, environmentName: 'dev' });
  expect(preview?.status).toBe('needs_access');
  const doc = setup.mock.lastCall![0].contribution.configuration;
  const dashboards = Object.entries(doc.files).find(([filename]) => filename.startsWith('observer-dashboard-'))![1] as {
    resource: { google_monitoring_alert_policy: Record<string, { conditions: Array<{ condition_threshold: Array<{ filter: string; threshold_value: number }> }> }> };
  };
  const threshold = Object.values(dashboards.resource.google_monitoring_alert_policy)[0]!.conditions[0]!.condition_threshold[0]!;
  expect(threshold.threshold_value).toEqual(0);
  expect(threshold.filter).toContain('cloudsql.googleapis.com/database/postgresql/deadlock_count');
  expect(threshold.filter).toContain('resource.labels.database_id = "hv-test-project:shared-pg"');
  expect(threshold.filter).toContain('metric.labels.database = "tenant_dev"');
  expect(JSON.stringify(doc.files)).not.toContain('database/cpu/utilization');
  expect(Object.values(doc.resources).every(r => r.name !== 'Dedicated runtime observer identity')).toBe(true);
  const db = scope.engine as { database: { tenantId: string } };
  db.database.tenantId = 'env-other';
  await expect(ensureGcpRuntimeObserver(context, { project, spec: selected, environmentName: 'dev' })).rejects.toThrow(/different environment/);
});
