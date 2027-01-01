import { afterEach, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ConnectionRepository } from '../../adapters/db/repositories/connection.repository.js';
import { CloudRunAdapter } from '../../adapters/providers/gcp/cloudrun.adapter.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { createCommandContext } from '../context.js';
import { engineWorkerStatus } from '../infrastructure-engine.js';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); SqliteAdapter.resetInstance(); });

it('reports explicit Cloud Run worker counts and leaves an omitted count unknown', async () => {
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(':memory:').migrate();
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'pause-status', defaultPlatform: 'cloudrun', gitRemoteUrl: 'https://github.com/example/pause-status' });
  const env = ctx.repos.environments.create({ projectId: project.id, name: 'staging' });
  ctx.repos.environments.replacePlatformBindingsIfUnchanged(env, { projectId: 'demo-project', environmentId: 'us-central1',
    engine: { kind: 'opentofu' }, services: { worker: { workerPoolName: 'fixed-worker' } } });
  const connections = new ConnectionRepository();
  const connection = connections.create({ provider: 'cloudrun', scope: 'example/pause-status', credentialsEncrypted: getSecretStore().encryptObject({
    projectId: 'demo-project', runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com',
    credentials: JSON.stringify({ type: 'service_account', private_key: 'test-key', client_email: 'deploy@demo-project.iam.gserviceaccount.com' }),
  }) });
  connections.updateStatus(connection.id, 'verified');
  vi.spyOn(CloudRunAdapter.prototype, 'engineAccessToken').mockResolvedValue('test-token');
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: { staging: {
    hosting: { provider: 'cloudrun' }, services: { worker: { workloadKind: 'worker', workerPaused: true } },
  } } });
  for (const count of [1, 0, undefined]) {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      expect(url).toBe('https://run.googleapis.com/v2/projects/demo-project/locations/us-central1/workerPools/fixed-worker');
      return Response.json({ scaling: { scalingMode: 'MANUAL', manualInstanceCount: count } });
    }));
    const status = await engineWorkerStatus(ctx, project, spec, 'staging');
    expect(status).toEqual({ workers: [{ service: 'worker', mode: 'pause-requested', ...(count === undefined ? {} : { instances: count }) }], warnings: [] });
  }
  for (const unverified of [{ name: 'projects/elsewhere/locations/us-central1/workerPools/fixed-worker' },
    { deleteTime: '2026-12-12T00:00:00Z' }, { reconciling: true }, { generation: '2', observedGeneration: '1' }]) {
    vi.stubGlobal('fetch', async () => Response.json({ ...unverified, scaling: { manualInstanceCount: 2 } }));
    const result = await engineWorkerStatus(ctx, project, spec, 'staging');
    if ('blocked' in result) throw new Error(result.blocked);
    expect(result.workers[0]?.instances).toBeUndefined();
  }
  const saved = ctx.repos.environments.findById(env.id);
  if (!saved) throw new Error('Missing environment');
  ctx.repos.environments.updatePlatformBindings(saved.id, { services: { worker: {
    workerPoolName: 'fixed-worker', resourceUid: 'original', environmentLabel: 'env-prod',
  } } });
  for (const [uid, reconciling] of [['replacement', false], ['original', true], ['original', false]] as const) {
    vi.stubGlobal('fetch', async () => Response.json({
      name: 'projects/demo-project/locations/us-central1/workerPools/fixed-worker', uid, reconciling,
      generation: '3', observedGeneration: reconciling ? '2' : '3', terminalCondition: { state: 'CONDITION_SUCCEEDED' },
      labels: { 'hv-environment': 'env-prod', 'managed-by': 'hypervibe', 'hv-service': 'worker' },
      scaling: { manualInstanceCount: 2 },
    }));
    const result = await engineWorkerStatus(ctx, project, spec, 'staging');
    if ('blocked' in result) throw new Error(result.blocked);
    expect(result.workers[0]?.instances).toBe(uid === 'original' && !reconciling ? 2 : undefined);
  }
});

it('observes GCP scheduled job pause state and reports drift accurately', async () => {
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(':memory:').migrate();
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'cron-status', defaultPlatform: 'cloudrun', gitRemoteUrl: 'https://github.com/example/cron-status' });
  const env = ctx.repos.environments.create({ projectId: project.id, name: 'production' });
  ctx.repos.environments.replacePlatformBindingsIfUnchanged(env, { projectId: 'demo-project', environmentId: 'us-west1',
    engine: { kind: 'opentofu' }, services: { catchup: { jobName: 'catchup-prod' } } });
  const connections = new ConnectionRepository();
  const connection = connections.create({ provider: 'cloudrun', scope: 'example/cron-status', credentialsEncrypted: getSecretStore().encryptObject({
    projectId: 'demo-project', runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com',
    credentials: JSON.stringify({ type: 'service_account', private_key: 'test-key', client_email: 'deploy@demo-project.iam.gserviceaccount.com' }),
  }) });
  connections.updateStatus(connection.id, 'verified');
  vi.spyOn(CloudRunAdapter.prototype, 'engineAccessToken').mockResolvedValue('test-token');

  const specFor = (cronPaused?: boolean) => projectSpecSchema.parse({ version: 1, project: project.name, environments: { production: {
    hosting: { provider: 'cloudrun', region: 'us-west1' },
    services: { catchup: { workloadKind: 'cron', cronSchedule: '0 4 * * *', startCommand: 'npm run catchup', ...(cronPaused !== undefined ? { cronPaused } : {}) } },
  } } });

  const schedUrl = 'https://cloudscheduler.googleapis.com/v1/projects/demo-project/locations/us-west1/jobs/catchup-prod-schedule';
  const jobUrl = 'https://run.googleapis.com/v2/projects/demo-project/locations/us-west1/jobs/catchup-prod';

  // Converged paused schedule: zero warnings.
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    expect(url).toBe(schedUrl);
    return Response.json({ state: 'PAUSED' });
  }));
  expect(await engineWorkerStatus(ctx, project, specFor(true), 'production')).toEqual({
    workers: [],
    schedules: [{ service: 'catchup', mode: 'pause-requested', schedule: 'PAUSED' }],
    warnings: [],
  });

  // Drift: cronPaused: true while live schedule is still ENABLED.
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ state: 'ENABLED' })));
  expect(await engineWorkerStatus(ctx, project, specFor(true), 'production')).toEqual({
    workers: [],
    schedules: [{ service: 'catchup', mode: 'pause-requested', schedule: 'ENABLED' }],
    warnings: [expect.stringContaining('still enabled even though cronPaused is true')],
  });

  // Drift: active desired schedule while live schedule is PAUSED on a released image.
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === schedUrl) return Response.json({ state: 'PAUSED' });
    if (url === jobUrl) return Response.json({ template: { template: { containers: [{ image: 'us-west1-docker.pkg.dev/demo/app@sha256:' + 'a'.repeat(64) }] } } });
    return new Response(null, { status: 404 });
  }));
  expect(await engineWorkerStatus(ctx, project, specFor(false), 'production')).toEqual({
    workers: [],
    schedules: [{ service: 'catchup', mode: 'scheduled', schedule: 'PAUSED' }],
    warnings: [expect.stringContaining('hv_plan')],
  });

  // Unreleased job on holding image: directs the user to hv_deploy.
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === schedUrl) return Response.json({ state: 'PAUSED' });
    if (url === jobUrl) return Response.json({ template: { template: { containers: [{ image: 'us-docker.pkg.dev/cloudrun/container/hello@sha256:' + 'b'.repeat(64) }] } } });
    return new Response(null, { status: 404 });
  }));
  expect(await engineWorkerStatus(ctx, project, specFor(undefined), 'production')).toEqual({
    workers: [],
    schedules: [{ service: 'catchup', mode: 'scheduled', schedule: 'PAUSED' }],
    warnings: [expect.stringContaining('hv_deploy')],
  });

  // Missing job or unreadable Cloud Run response fails closed without crashing hv_status.
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === schedUrl) return Response.json({ state: 'PAUSED' });
    return new Response(null, { status: 404 });
  }));
  expect(await engineWorkerStatus(ctx, project, specFor(false), 'production')).toEqual({
    workers: [],
    schedules: [{ service: 'catchup', mode: 'scheduled', schedule: 'PAUSED' }],
    warnings: [expect.stringContaining('was not found')],
  });

  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === schedUrl) return Response.json({ state: 'PAUSED' });
    throw new Error('transient network failure');
  }));
  expect(await engineWorkerStatus(ctx, project, specFor(false), 'production')).toEqual({
    workers: [],
    schedules: [{ service: 'catchup', mode: 'scheduled', schedule: 'PAUSED' }],
    warnings: [expect.stringContaining('could not verify')],
  });
});
