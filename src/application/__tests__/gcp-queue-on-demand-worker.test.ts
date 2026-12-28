import { describe, expect, it, vi } from 'vitest';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { engineEnvironmentProblems } from '../../domain/services/infrastructure-engine-selection.js';
import { isCloudPreparedForQueueWorker, WORKER_QUEUE_PREPARE_ADDON } from '../../domain/services/cloud-prepare.js';
import {
  buildCloudRunConfiguration,
  WORKER_DRAIN_PATH,
  WORKER_DRAIN_TIMEOUT,
  WORKER_FALLBACK_SCHEDULE,
  workerFallbackScheduleName,
  workerWakeBufferUrl,
  workerWakeQueueName,
} from '../../adapters/providers/gcp/tofu/gcp-engine.backend.js';
import { readFallbackScheduleState, releaseImage, startJobSchedule } from '../../adapters/providers/gcp/gcp-cloud-run.client.js';
import { readTeardownResource, teardownResourceIds } from '../../adapters/providers/gcp/gcp-data.client.js';
import { readGoogleProjectManagementAccess } from '../../adapters/providers/gcp/gcp-project-management-access.js';
import { parseEnginePlan, translateEnginePlan } from '../../adapters/engine/opentofu/plan-mapping.js';
import { buildEngineInput } from '../infrastructure-engine.js';
import { resolveHostSqlWakerState } from '../gcp-database-host.js';
import { buildGcpObservationDashboard } from '../../adapters/providers/gcp/tofu/gcp-observer-dashboard.config.js';
import { gcpCostReview } from '../environment-costs.js';
import { describeCloudChanges } from '../../presentation/plan-cloud-changes.js';

const runtimeSa = 'runtime@demo-project.iam.gserviceaccount.com';
const scopedSa = 'hv-staging-worker-12345678@demo-project.iam.gserviceaccount.com';

describe('GCP queue-triggered on-demand workers', () => {
  it('admits queue-triggered mode "on-demand" without DB, on shared Cloud SQL, with per-service secret scoping, and with 0.5 vCPU / 512Mi', () => {
    const noDb = projectSpecSchema.parse({
      version: 1, project: 'app',
      environments: { staging: {
        hosting: { provider: 'cloudrun' },
        services: { worker: { workloadKind: 'worker', mode: 'on-demand', startCommand: 'npm run worker', cpu: '0.5', memory: '512Mi' } },
      } },
    });
    expect(engineEnvironmentProblems(noDb, 'staging')).toEqual([]);

    const sharedDbAndSecrets = projectSpecSchema.parse({
      version: 1, project: 'app',
      secrets: { API_KEY: { ownership: 'hypervibe', generator: 'random-base64url-32-v1', environments: ['staging'], services: ['worker'] } },
      environments: { staging: {
        hosting: { provider: 'cloudrun' },
        database: { provider: 'cloudsql', placement: 'app' },
        services: {
          web: {},
          worker: { workloadKind: 'worker', mode: 'on-demand', startCommand: 'npm run worker' },
        },
      } },
    });
    expect(engineEnvironmentProblems(sharedDbAndSecrets, 'staging')).toEqual([]);

    const badCpuMemory = projectSpecSchema.parse({
      version: 1, project: 'app',
      environments: { staging: {
        hosting: { provider: 'cloudrun' },
        services: { worker: { workloadKind: 'worker', mode: 'on-demand', cpu: '0.5', memory: '1Gi' } },
      } },
    });
    expect(engineEnvironmentProblems(badCpuMemory, 'staging')).toContainEqual(expect.stringContaining('more than 512Mi memory'));

    const aliasCollision = projectSpecSchema.parse({
      version: 1, project: 'app',
      environments: { staging: {
        hosting: { provider: 'cloudrun' },
        database: { provider: 'cloudsql' },
        services: {
          web: { databaseEnvAliases: { WORKER_WAKE_URL: 'DATABASE_URL' } },
          worker: { workloadKind: 'worker', mode: 'on-demand' },
        },
      } },
    });
    expect(engineEnvironmentProblems(aliasCollision, 'staging')).toContainEqual(expect.stringContaining('reserves "WORKER_WAKE_URL"'));
  });

  it('generates an internal Cloud Run service, Cloud Tasks queue with OIDC http_target, queue-scoped enqueuer grants, paused 5-min fallback, and wake env vars', () => {
    const spec = projectSpecSchema.parse({
      version: 1, project: 'billforge',
      environments: { staging: {
        hosting: { provider: 'cloudrun' },
        services: {
          web: {},
          worker: { workloadKind: 'worker', mode: 'on-demand', startCommand: 'npm run worker', cpu: '1', memory: '1Gi' },
        },
      } },
    });
    const input = buildEngineInput(spec, 'staging', {
      gcpProjectId: 'demo-project', region: 'us-central1', runtimeServiceAccountEmail: runtimeSa,
      resourceNameFor: (name) => `${name}-staging`,
      serviceIdentities: { worker: scopedSa },
    });
    const config = buildCloudRunConfiguration({ ...input, runtimeServiceAccountEmail: runtimeSa });
    const files = config.files as Record<string, any>;

    expect(files['workerpools.tf.json']).toEqual({});
    const workerService = files['cloudrun.tf.json'].resource.google_cloud_run_v2_service.worker;
    expect(workerService).toMatchObject({
      name: 'worker-staging',
      ingress: 'INGRESS_TRAFFIC_INTERNAL_ONLY',
      template: [{
        service_account: scopedSa,
        timeout: WORKER_DRAIN_TIMEOUT,
        max_instance_request_concurrency: 1,
        scaling: [{ min_instance_count: 0, max_instance_count: 1 }],
      }],
    });
    expect(workerService.template[0].containers[0].resources[0]).toEqual({
      limits: { cpu: '1', memory: '1Gi' },
      cpu_idle: true,
    });
    expect(workerService.template[0].containers[0].ports).toEqual([{ container_port: 8080 }]);

    // No public invoker on the private worker service; only the worker's own identity may invoke it.
    const serviceIam = files['cloudrun.tf.json'].resource.google_cloud_run_v2_service_iam_member;
    expect(serviceIam.worker_public).toBeUndefined();
    expect(serviceIam.worker_invoker).toEqual({
      project: 'demo-project',
      location: 'us-central1',
      name: '${google_cloud_run_v2_service.worker.name}',
      role: 'roles/run.invoker',
      member: `serviceAccount:${scopedSa}`,
    });

    // Cloud Tasks wake queue with OIDC queue-level http_target and queue-scoped enqueuer grants.
    const queue = files['cloudtasks.tf.json'].resource.google_cloud_tasks_queue.worker_wake;
    expect(queue).toMatchObject({
      name: workerWakeQueueName('worker-staging'),
      project: 'demo-project',
      location: 'us-central1',
      rate_limits: [{ max_concurrent_dispatches: 1, max_dispatches_per_second: 1 }],
      retry_config: [{ max_attempts: 3, min_backoff: '10s', max_backoff: '60s' }],
      http_target: [{
        http_method: 'POST',
        uri_override: [{
          scheme: 'HTTPS',
          host: '${trimsuffix(trimprefix(google_cloud_run_v2_service.worker.uri, "https://"), "/")}',
          path_override: [{ path: WORKER_DRAIN_PATH }],
          uri_override_enforce_mode: 'ALWAYS',
        }],
        oidc_token: [{
          service_account_email: scopedSa,
          audience: '${google_cloud_run_v2_service.worker.uri}',
        }],
      }],
    });
    const queueIam = files['cloudtasks.tf.json'].resource.google_cloud_tasks_queue_iam_member;
    expect(queueIam.worker_enqueuer_runtime).toEqual({
      project: 'demo-project',
      location: 'us-central1',
      name: '${google_cloud_tasks_queue.worker_wake.name}',
      role: 'roles/cloudtasks.enqueuer',
      member: `serviceAccount:${runtimeSa}`,
    });
    expect(queueIam.worker_enqueuer_service_worker).toEqual({
      project: 'demo-project',
      location: 'us-central1',
      name: '${google_cloud_tasks_queue.worker_wake.name}',
      role: 'roles/cloudtasks.enqueuer',
      member: `serviceAccount:${scopedSa}`,
    });

    // Paused 5-minute fallback schedule targeting tasks:buffer.
    const fallback = files['jobs.tf.json'].resource.google_cloud_scheduler_job.worker_fallback;
    expect(fallback).toMatchObject({
      name: workerFallbackScheduleName('worker-staging'),
      schedule: WORKER_FALLBACK_SCHEDULE,
      time_zone: 'Etc/UTC',
      paused: true,
      lifecycle: [{ ignore_changes: ['paused'] }],
      http_target: [{
        http_method: 'POST',
        uri: 'https://cloudtasks.googleapis.com/v2beta3/projects/demo-project/locations/us-central1/queues/${google_cloud_tasks_queue.worker_wake.name}/tasks:buffer',
        oauth_token: [{ service_account_email: runtimeSa, scope: 'https://www.googleapis.com/auth/cloud-platform' }],
      }],
    });

    // Literal buffer URL injected into web and worker env (no OpenTofu cycle back to the queue).
    const expectedUrl = workerWakeBufferUrl('demo-project', 'us-central1', 'worker-staging');
    const webEnv = files['cloudrun.tf.json'].resource.google_cloud_run_v2_service.web.template[0].containers[0].env;
    const workerEnv = workerService.template[0].containers[0].env;
    expect(webEnv).toEqual(expect.arrayContaining([
      { name: 'WORKER_WAKE_URL', value: expectedUrl },
      { name: 'WORKER_WAKE_URL_WORKER', value: expectedUrl },
    ]));
    expect(workerEnv).toEqual(expect.arrayContaining([
      { name: 'WORKER_WAKE_URL', value: expectedUrl },
      { name: 'WORKER_WAKE_URL_WORKER', value: expectedUrl },
    ]));
  });

  it('omits singular WORKER_WAKE_URL when multiple queue workers exist, injecting named wake URLs only', () => {
    const spec = projectSpecSchema.parse({
      version: 1, project: 'app',
      environments: { staging: {
        hosting: { provider: 'cloudrun' },
        services: {
          web: {},
          fast: { workloadKind: 'worker', mode: 'on-demand' },
          heavy: { workloadKind: 'worker', mode: 'on-demand' },
        },
      } },
    });
    const input = buildEngineInput(spec, 'staging', {
      gcpProjectId: 'demo-project', region: 'us-central1', runtimeServiceAccountEmail: runtimeSa,
      resourceNameFor: (name) => `${name}-staging`,
    });
    const config = buildCloudRunConfiguration({ ...input, runtimeServiceAccountEmail: runtimeSa });
    const webEnv = (config.files['cloudrun.tf.json'] as any).resource.google_cloud_run_v2_service.web.template[0].containers[0].env as Array<{ name: string; value: string }>;
    expect(webEnv.map((e) => e.name)).not.toContain('WORKER_WAKE_URL');
    expect(webEnv).toEqual(expect.arrayContaining([
      { name: 'WORKER_WAKE_URL_FAST', value: workerWakeBufferUrl('demo-project', 'us-central1', 'fast-staging') },
      { name: 'WORKER_WAKE_URL_HEAVY', value: workerWakeBufferUrl('demo-project', 'us-central1', 'heavy-staging') },
    ]));
  });

  it('maps a legacy Worker Pool + SQL waker replacement cleanly onto service:worker with each resource operation', () => {
    const spec = projectSpecSchema.parse({
      version: 1, project: 'billforge',
      environments: { staging: {
        hosting: { provider: 'cloudrun' },
        services: { worker: { workloadKind: 'worker', mode: 'on-demand', startCommand: 'npm run worker' } },
      } },
    });
    const input = buildEngineInput(spec, 'staging', {
      gcpProjectId: 'demo-project', region: 'us-central1', runtimeServiceAccountEmail: runtimeSa,
      resourceNameFor: (name) => `${name}-staging`,
    });
    const configuration = buildCloudRunConfiguration({ ...input, runtimeServiceAccountEmail: runtimeSa });
    const parsed = parseEnginePlan(JSON.stringify({
      resource_changes: [
        { address: 'google_cloud_run_v2_worker_pool.worker', type: 'google_cloud_run_v2_worker_pool', mode: 'managed', change: { actions: ['delete'], before: { name: 'worker-staging' }, after: null } },
        { address: 'google_workflows_workflow.worker_waker', type: 'google_workflows_workflow', mode: 'managed', change: { actions: ['delete'], before: { name: 'worker-staging-waker' }, after: null } },
        { address: 'google_cloud_scheduler_job.worker_waker', type: 'google_cloud_scheduler_job', mode: 'managed', change: { actions: ['delete'], before: { name: 'worker-staging-waker' }, after: null } },
        { address: 'google_cloud_run_v2_worker_pool_iam_member.worker_waker', type: 'google_cloud_run_v2_worker_pool_iam_member', mode: 'managed', change: { actions: ['delete'], before: {}, after: null } },
        { address: 'google_cloud_run_v2_service.worker', type: 'google_cloud_run_v2_service', mode: 'managed', change: { actions: ['create'], before: null, after: { name: 'worker-staging', ingress: 'INGRESS_TRAFFIC_INTERNAL_ONLY' } } },
        { address: 'google_cloud_run_v2_service_iam_member.worker_invoker', type: 'google_cloud_run_v2_service_iam_member', mode: 'managed', change: { actions: ['create'], before: null, after: { role: 'roles/run.invoker', member: `serviceAccount:${runtimeSa}` } } },
        { address: 'google_cloud_tasks_queue.worker_wake', type: 'google_cloud_tasks_queue', mode: 'managed', change: { actions: ['create'], before: null, after: { name: 'worker-staging-wake' } } },
        { address: 'google_cloud_tasks_queue_iam_member.worker_enqueuer_runtime', type: 'google_cloud_tasks_queue_iam_member', mode: 'managed', change: { actions: ['create'], before: null, after: { role: 'roles/cloudtasks.enqueuer', member: `serviceAccount:${runtimeSa}` } } },
        { address: 'google_cloud_scheduler_job.worker_fallback', type: 'google_cloud_scheduler_job', mode: 'managed', change: { actions: ['create'], before: null, after: { name: 'worker-staging-fallback' } } },
      ],
    }));
    const translated = translateEnginePlan({
      provider: 'gcp', configuration,
      segment: { id: 'seg', engine: 'opentofu', planDigest: 'p', configurationDigest: 'c', engineVersion: '1', providerVersions: {} },
      parsed,
    });
    expect(translated.blockers).toEqual([]);
    expect(translated.actions).toHaveLength(1);
    expect(translated.actions[0]).toMatchObject({ id: 'service:worker', type: 'replace', requiresConfirm: true });

    const described = describeCloudChanges({
      id: 'service:worker', kind: 'service', name: 'worker', provider: 'gcp',
      type: 'replace', verified: true, reason: translated.actions[0]!.reason,
      addresses: (translated.actions[0]!.metadata as any).engineSegment.addresses,
      fields: [], dependsOn: [], requiresConfirm: true, billable: true, dataBearing: false,
    });
    const changes = described?.components.filter(item => item.subject).map(({ operation, address }) => [operation, address]);
    expect(changes).toEqual(expect.arrayContaining([
      ['delete', 'google_cloud_run_v2_worker_pool.worker'],
      ['create', 'google_cloud_tasks_queue.worker_wake'],
      ['create', 'google_cloud_tasks_queue_iam_member.worker_enqueuer_runtime'],
      ['create', 'google_cloud_scheduler_job.worker_fallback'],
      ['create', 'google_cloud_run_v2_service_iam_member.worker_invoker'],
    ]));
  });

  it('checks Cloud Tasks preparation separately from legacy Workflows setup and verifies queue access for shared project state', async () => {
    const project = {
      policies: {
        cloudPreparation: {
          cloudrun: {
            provider: 'cloudrun', version: 'gcp-cloudrun-v2', preparedAt: '2026-12-06T00:00:00Z',
            requiredApis: [...WORKER_QUEUE_PREPARE_ADDON.requiredApis],
            requiredRoles: [...WORKER_QUEUE_PREPARE_ADDON.requiredRoles],
          },
        },
      },
    };
    expect(isCloudPreparedForQueueWorker(project)).toBe(true);
    expect(isCloudPreparedForQueueWorker({ policies: {} })).toBe(false);

    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ name: 'projects/12345', projectId: 'demo-project', state: 'ACTIVE' }))
      .mockResolvedValueOnce(Response.json({ bindings: [{ role: 'roles/cloudtasks.queueAdmin', members: ['serviceAccount:deploy@demo-project.iam.gserviceaccount.com'] }] }))
      .mockResolvedValueOnce(Response.json({ name: 'projects/12345/services/cloudtasks.googleapis.com', state: 'ENABLED' }));
    const access = await readGoogleProjectManagementAccess({
      project: 'demo-project', deployment: 'deploy@demo-project.iam.gserviceaccount.com',
      runtime: runtimeSa, token: 'tok', storage: false, queues: false, workerQueue: true,
    }, fetcher);
    expect(access).toEqual({ storage: false, queues: false, workerQueue: true });
  });

  it('tracks Cloud Tasks queues during teardown verification and resumes/reads the 5-minute fallback schedule on release', async () => {
    const queueId = 'projects/demo-project/locations/us-central1/queues/worker-staging-wake';
    const schedId = 'projects/demo-project/locations/us-central1/jobs/worker-staging-fallback';
    const ids = teardownResourceIds({
      resource_changes: [
        { type: 'google_cloud_tasks_queue', mode: 'managed', change: { actions: ['delete'], before: { id: queueId } } },
        { type: 'google_cloud_scheduler_job', mode: 'managed', change: { actions: ['delete'], before: { id: schedId } } },
      ],
    }, 'demo-project', 'us-central1');
    expect(ids).toEqual([queueId, schedId]);

    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null, { status: 404 }));
    try {
      const response = await readTeardownResource('tok', 'demo-project', 'us-central1', queueId);
      expect(response.status).toBe(404);
      expect(spy).toHaveBeenCalledWith(`https://cloudtasks.googleapis.com/v2/${queueId}`, expect.anything());
    } finally {
      spy.mockRestore();
    }

    const calls: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      calls.push(`${init?.method ?? 'GET'} ${String(input)}`);
      if (String(input).endsWith(':resume')) return Response.json({ state: 'ENABLED' });
      return Response.json({ state: 'PAUSED' });
    };
    expect(await startJobSchedule('tok', { gcpProjectId: 'demo-project', region: 'us-central1' }, 'worker-staging', true, mockFetch, 'fallback')).toBe('started');
    expect(calls).toEqual([
      'GET https://cloudscheduler.googleapis.com/v1/projects/demo-project/locations/us-central1/jobs/worker-staging-fallback',
      'POST https://cloudscheduler.googleapis.com/v1/projects/demo-project/locations/us-central1/jobs/worker-staging-fallback:resume',
    ]);
    expect(await readFallbackScheduleState('tok', { gcpProjectId: 'demo-project', region: 'us-central1' }, 'worker-staging', async () => Response.json({ state: 'ENABLED' }))).toBe('ENABLED');
    expect(await readFallbackScheduleState('tok', { gcpProjectId: 'demo-project', region: 'us-central1' }, 'worker-staging', async () => new Response(null, { status: 404 }))).toBe('ABSENT');

    // Releasing onto the holding image automatically triggers fallback resume (including after an interrupted prior release).
    const baseUrl = 'https://run.googleapis.com/v2/projects/demo-project/locations/us-central1/services/worker-staging';
    const schedUrl = 'https://cloudscheduler.googleapis.com/v1/projects/demo-project/locations/us-central1/jobs/worker-staging-fallback';
    const targetImage = `us-central1-docker.pkg.dev/demo-project/app/worker@sha256:${'c'.repeat(64)}`;
    const releaseFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === baseUrl && (!init?.method || init.method === 'GET')) {
        const callsSoFar = releaseFetch.mock.calls.filter(([u]) => String(u) === baseUrl).length;
        const img = callsSoFar === 1 ? 'us-docker.pkg.dev/cloudrun/container/hello@sha256:123' : targetImage;
        return Response.json({ name: 'projects/demo-project/locations/us-central1/services/worker-staging', uid: 'u1', etag: 'e1', uri: 'https://worker-staging-abc-uc.a.run.app',
          latestReadyRevision: 'rev2', latestCreatedRevision: 'rev2', terminalCondition: { state: 'CONDITION_SUCCEEDED' },
          template: { containers: [{ image: img }] } });
      }
      if (url.startsWith(`${baseUrl}?updateMask=`)) return Response.json({ done: true });
      if (url === schedUrl) return Response.json({ state: 'PAUSED' });
      if (url === `${schedUrl}:resume`) return Response.json({ state: 'ENABLED' });
      return new Response(null, { status: 404 });
    });
    try {
      const released = await releaseImage('tok', { gcpProjectId: 'demo-project', region: 'us-central1' }, 'worker-staging', targetImage, 'services', { startCommand: 'npm run worker' }, false, undefined, { resumeFallbackSchedule: true });
      expect(released).toMatchObject({ status: 'released', message: expect.stringContaining('5-minute fallback schedule is now switched on') });
    } finally {
      releaseFetch.mockRestore();
    }
  });

  it('prices queue-triggered on-demand workers at $0 fixed compute and shows the ~8,760 monthly fallback checks', () => {
    const spec = projectSpecSchema.parse({
      version: 1, project: 'billforge',
      environments: { staging: {
        hosting: { provider: 'cloudrun' },
        services: { worker: { workloadKind: 'worker', mode: 'on-demand', startCommand: 'npm run worker' } },
      } },
    });
    const review = gcpCostReview(spec.environments.staging!);
    expect(review).toMatchObject({ modeledFixedCostsUsd: 0 });
    const workerLine = review.items.find((item) => item.item.startsWith('Worker worker'));
    expect(workerLine).toMatchObject({
      fixedMonthlyUsd: 0,
      item: expect.stringContaining('8,760 checks/month'),
      estimate: expect.stringContaining('$0 fixed compute floor'),
    });
  });

  it('preserves hosted-database SQL-waker grants when a tenant transitions from pendingWorkQuery to queue-triggered on-demand', () => {
    const queueServices = projectSpecSchema.parse({
      version: 1, project: 'billforge',
      environments: { staging: {
        hosting: { provider: 'cloudrun' },
        services: { web: {}, worker: { workloadKind: 'worker', mode: 'on-demand', startCommand: 'npm run worker' } },
      } },
    }).environments.staging!.services;
    expect(resolveHostSqlWakerState({ savedOnDemand: true, removing: false, services: queueServices }))
      .toEqual({ onDemand: true, legacySqlWakerRetained: true });
    expect(resolveHostSqlWakerState({ savedOnDemand: false, removing: false, services: queueServices }))
      .toEqual({ onDemand: false, legacySqlWakerRetained: false });

    const continuousServices = projectSpecSchema.parse({
      version: 1, project: 'billforge',
      environments: { staging: {
        hosting: { provider: 'cloudrun' },
        services: { web: {}, worker: { workloadKind: 'worker', mode: 'continuous', startCommand: 'npm run worker' } },
      } },
    }).environments.staging!.services;
    expect(resolveHostSqlWakerState({ savedOnDemand: true, removing: false, services: continuousServices }))
      .toEqual({ onDemand: false, legacySqlWakerRetained: false });
    expect(resolveHostSqlWakerState({ savedOnDemand: true, removing: true, services: queueServices }))
      .toEqual({ onDemand: true, legacySqlWakerRetained: false });
  });

  it('monitors a GCP queue-triggered on-demand worker as a Cloud Run service rather than a worker pool', () => {
    const config = buildGcpObservationDashboard({
      repository: 'owner/app', environmentName: 'staging',
      gcp: { projectId: 'demo-project' },
      services: {
        queueworker: {
          workloadKind: 'worker',
          region: 'us-central1',
          serviceId: 'projects/demo-project/locations/us-central1/services/queueworker-staging',
        },
      },
    } as never, 'obs');
    const serialized = JSON.stringify(config.files);
    expect(serialized).toContain('cloud_run_revision');
    expect(serialized).toContain('service_name');
    expect(serialized).not.toContain('cloud_run_worker_pool');
  });
});
