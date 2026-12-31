import { describe, expect, it } from 'vitest';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { engineEnvironmentProblems } from '../../domain/services/infrastructure-engine-selection.js';
import { buildCloudRunConfiguration, planWithCloudRunRevisionMinimums } from '../../adapters/providers/gcp/tofu/gcp-engine.backend.js';
import { buildEngineInput, gcpStorageSettings } from '../infrastructure-engine.js';
import { describeCronSchedulePauseChanges, describeStorageAutoTieringChanges } from '../engine-shared.js';
import { buildAwsEngineInput, awsEngineProblems } from '../infrastructure-engine-aws.js';
import { azureEngineProblems, buildAzureEngineInput } from '../infrastructure-engine-azure.js';
import { buildAwsConfiguration } from '../../adapters/providers/aws/tofu/aws-engine.config.js';
import { buildAzureEnvironmentConfiguration } from '../../adapters/providers/azure/tofu/azure-engine.config.js';
import { parseEnginePlan, translateEnginePlan } from '../../adapters/engine/opentofu/plan-mapping.js';
import { ciReleaseTargets, estimateAwsMonthlyCost, estimateMonthlyCost } from '../launch.js';
import { startCommandFields } from '../../adapters/providers/gcp/gcp-cloud-run.client.js';
import { RELEASE_SCRIPT } from '../../adapters/providers/gcp/gcp-ci-release-script.js';
import { databaseRemovalBlocker, gcpDatabaseShape } from '../gcp-database-shape.js';

// Contract (docs/development/support-matrix.md): settings an app needs to run for real
// on Google Cloud reach the engine configuration; a cloud that cannot build one says so.
function specFor(provider: 'cloudrun' | 'aws' | 'azure') {
  const storageProvider = provider === 'cloudrun' ? 'gcs' : provider === 'aws' ? 's3' : 'azureblob';
  return projectSpecSchema.parse({ version: 1, project: 'studio', environments: { staging: {
    hosting: { provider },
    services: {
      web: { alwaysOn: true, startCommand: 'sh scripts/start.sh', cpu: '2', memory: '2Gi' },
      worker: { workloadKind: 'worker', startCommand: 'python scripts/worker.py' },
      plain: {},
    },
    database: { provider: provider === 'cloudrun' ? 'cloudsql' : provider === 'aws' ? 'rds' : 'azure-postgres', size: 'medium', deletionProtection: true },
    storage: { media: { provider: storageProvider, type: 'bucket', region: 'us-west1', injectInto: ['web', 'worker'], versioning: true, browserUploads: true },
      scratch: { provider: storageProvider, type: 'bucket', region: 'us-west1', injectInto: [] } },
  } } });
}

function engineInput(spec = specFor('cloudrun')) {
  return buildEngineInput(spec, 'staging', {
    gcpProjectId: 'demo-project', region: 'us-west1', runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com',
    resourceNameFor: (service) => `${service}-staging`,
  });
}

function configuration() {
  const spec = specFor('cloudrun');
  return buildCloudRunConfiguration({ ...engineInput(spec), runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com',
    storage: Object.entries(spec.environments.staging!.storage ?? {}).map(([name, storage]) => ({
      name, bucketName: `demo-${name}`, location: storage.region, injectInto: storage.injectInto,
      ...(storage.versioning ? { versioning: true } : {}), ...(storage.browserUploads ? { browserUploads: true } : {}),
    })) });
}

describe('fixed-size Fargate workers', () => {
  it.each([[true, 0], [false, 1], [undefined, 1]] as const)('plans and prices workerPaused=%s', (workerPaused, count) => {
    const spec = projectSpecSchema.parse({ version: 1, project: 'studio', environments: { staging: {
      hosting: { provider: 'aws' }, services: { api: { public: false }, worker: { workloadKind: 'worker', workerPaused } },
    } } });
    const context = { prefix: 'hv-studio', parameterPath: '/hypervibe/s1/', environment: { id: 's1', platformBindings: {} },
      connection: { accountId: '111122223333', region: 'us-west-2' } };
    const configuration = buildAwsConfiguration(buildAwsEngineInput(spec, 'staging', context as never, { secretKeys: [], image: 'registry/app:test' }));
    const resources = (configuration.files['tasks.tf.json'] as any).resource;
    expect(resources.aws_ecs_service.worker).toMatchObject({ name: 'hv-studio-worker', desired_count: count });
    expect(resources.aws_ecs_service.worker.lifecycle?.[0]?.ignore_changes ?? []).not.toContain('desired_count');
    expect(resources.aws_ecs_service.api.desired_count).toBe(1);
    expect(resources.aws_sfn_state_machine).toBeUndefined();
    expect(resources.aws_scheduler_schedule).toBeUndefined();
    const estimate = estimateAwsMonthlyCost(spec.environments.staging!).find(line => line.item.includes('worker ('));
    expect(estimate?.item).toContain(workerPaused ? 'paused' : 'always on');
    if (workerPaused) expect(estimate?.estimate).toContain('$0');
    const review = translateEnginePlan({ provider: 'aws', configuration,
      segment: { id: 'test', engine: 'opentofu', planDigest: 'p', configurationDigest: 'c', engineVersion: '1', providerVersions: {} },
      parsed: parseEnginePlan(JSON.stringify({ resource_changes: [{ address: 'aws_ecs_service.worker', type: 'aws_ecs_service', mode: 'managed',
        change: { actions: ['update'], before: { desired_count: 1 - count }, after: { desired_count: count } } }] })) });
    expect(review).toMatchObject({ blockers: [], actions: [{ id: 'service:worker', type: 'update', requiresConfirm: true,
      diff: [{ field: 'aws_ecs_service.desired_count' }] }] });
  });

  it.each([
    [true, 'DISABLED'],
    [false, 'ENABLED'],
    [undefined, undefined],
  ] as const)('plans, describes, and prices AWS scheduled jobs with cronPaused=%s', (cronPaused, expectedState) => {
    const spec = projectSpecSchema.parse({ version: 1, project: 'studio', environments: { staging: {
      hosting: { provider: 'aws' },
      services: {
        web: {},
        catchup: { workloadKind: 'cron', cronSchedule: '0 4 * * *', startCommand: 'npm run catchup', ...(cronPaused !== undefined ? { cronPaused } : {}) },
      },
    } } });
    const context = { prefix: 'hv-studio', parameterPath: '/hypervibe/s1/', environment: { id: 's1', platformBindings: {} },
      connection: { accountId: '111122223333', region: 'us-west-2' } };
    const configuration = buildAwsConfiguration(buildAwsEngineInput(spec, 'staging', context as never, { secretKeys: [], image: 'registry/app:test' }));
    const schedule = (configuration.files['tasks.tf.json'] as any).resource.aws_scheduler_schedule.catchup;
    expect(schedule.state).toBe(expectedState);
    if (expectedState === undefined) expect(schedule).not.toHaveProperty('state');

    const lines = estimateAwsMonthlyCost(spec.environments.staging!);
    if (cronPaused) {
      expect(lines.find(line => line.item.includes('Scheduled job catchup (paused)'))?.estimate).toContain('$0');
      expect(lines.find(line => line.item.includes('scheduled job(s) on Fargate'))).toBeUndefined();
    } else {
      expect(lines.find(line => line.item.includes('1 scheduled job(s) on Fargate'))).toBeDefined();
    }

    const review = translateEnginePlan({ provider: 'aws', configuration,
      segment: { id: 'test', engine: 'opentofu', planDigest: 'p', configurationDigest: 'c', engineVersion: '1', providerVersions: {} },
      parsed: parseEnginePlan(JSON.stringify({ resource_changes: [{ address: 'aws_scheduler_schedule.catchup', type: 'aws_scheduler_schedule', mode: 'managed',
        change: { actions: ['update'], before: { state: cronPaused ? 'ENABLED' : 'DISABLED' }, after: { state: cronPaused ? 'DISABLED' : 'ENABLED' } } }] })) });
    describeCronSchedulePauseChanges(review.actions, spec.environments.staging!, 'aws_scheduler_schedule.state');
    expect(review).toMatchObject({ blockers: [], actions: [{ id: 'service:catchup', type: 'update', requiresConfirm: true,
      reason: expect.stringContaining(cronPaused ? 'pause this scheduled job' : 'resume this scheduled job'),
      diff: [{ field: 'aws_scheduler_schedule.state' }] }] });
  });
});

describe('production settings on Google Cloud', () => {
  const files = configuration().files as Record<string, any>;
  const services = files['cloudrun.tf.json'].resource.google_cloud_run_v2_service;
  const buckets = files['storage.tf.json'].resource.google_storage_bucket;

  it.each([[true, 0], [false, 1], [undefined, 1]] as const)('plans the fixed worker count with workerPaused=%s', (workerPaused, count) => {
    const spec = projectSpecSchema.parse({ version: 1, project: 'studio', environments: { staging: {
      hosting: { provider: 'cloudrun' }, services: { web: {}, worker: { workloadKind: 'worker', workerPaused } },
    } } });
    const input = engineInput(spec);
    const estimate = estimateMonthlyCost(spec.environments.staging!).find(line => line.item.startsWith('Worker worker'));
    expect(estimate?.item).toContain(workerPaused ? 'paused' : 'always on');
    if (workerPaused) expect(estimate?.estimate).toContain('$0');
    const files = buildCloudRunConfiguration({ ...input, runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com' }).files as Record<string, any>;
    const resources = files['workerpools.tf.json'].resource;
    const pool = resources.google_cloud_run_v2_worker_pool.worker;
    expect(pool.name).toBe('worker-staging');
    expect(pool.scaling).toEqual([{ scaling_mode: 'MANUAL', manual_instance_count: count }]);
    expect(pool.lifecycle[0].ignore_changes).not.toContain('scaling[0].manual_instance_count');
    expect(resources.google_cloud_scheduler_job).toBeUndefined();
    expect(files['cloudrun.tf.json'].resource.google_cloud_run_v2_service.web).toBeDefined();
  });

  it.each([
    ['cloudrun', { workloadKind: 'web' }],
    ['cloudrun', { workloadKind: 'worker' }],
    ['aws', { workloadKind: 'web' }],
    ['aws', { workloadKind: 'worker' }],
    ['azure', { workloadKind: 'cron', cronSchedule: '0 4 * * *', startCommand: 'npm run job' }],
    ['railway', { workloadKind: 'cron', cronSchedule: '0 4 * * *', startCommand: 'npm run job' }],
  ])('rejects cronPaused when %s cannot pause that workload', (provider, service) => {
    const result = projectSpecSchema.safeParse({ version: 1, project: 'studio', environments: { staging: {
      hosting: { provider }, services: { job: { ...service as object, cronPaused: true } },
    } } });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues.map(issue => issue.path.at(-1))).toContain('cronPaused');
  });

  it('plans GCP cronPaused: true without ignore_changes, describes the pause, and prices it at $0', () => {
    const spec = projectSpecSchema.parse({ version: 1, project: 'studio', environments: { staging: {
      hosting: { provider: 'cloudrun' },
      services: {
        web: {},
        catchup: { workloadKind: 'cron', cronSchedule: '0 4 * * *', startCommand: 'npm run catchup', cronPaused: true },
        mediacopy: { workloadKind: 'cron', cronSchedule: '*/15 * * * *', startCommand: 'npm run media' },
      },
    } } });
    const config = buildCloudRunConfiguration({ ...engineInput(spec), runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com' });
    const schedules = (config.files['jobs.tf.json'] as any).resource.google_cloud_scheduler_job;
    expect(schedules.catchup_schedule.paused).toBe(true);
    expect(schedules.catchup_schedule).not.toHaveProperty('lifecycle');
    expect(schedules.mediacopy_schedule.paused).toBe(true);
    expect(schedules.mediacopy_schedule.lifecycle).toEqual([{ ignore_changes: ['paused'] }]);

    const lines = estimateMonthlyCost(spec.environments.staging!);
    expect(lines.find(line => line.item === 'Scheduled job catchup (paused)')?.estimate).toContain('$0');
    expect(lines.find(line => line.item === '1 scheduled job(s)')).toBeDefined();

    const review = translateEnginePlan({ provider: 'gcp', configuration: config,
      segment: { id: 'test', engine: 'opentofu', planDigest: 'p', configurationDigest: 'c', engineVersion: '1', providerVersions: {} },
      parsed: parseEnginePlan(JSON.stringify({ resource_changes: [{ address: 'google_cloud_scheduler_job.catchup_schedule', type: 'google_cloud_scheduler_job', mode: 'managed',
        change: { actions: ['update'], before: { paused: false }, after: { paused: true } } }] })) });
    describeCronSchedulePauseChanges(review.actions, spec.environments.staging!, 'google_cloud_scheduler_job.paused');
    expect(review).toMatchObject({ blockers: [], actions: [{ id: 'service:catchup', type: 'update', requiresConfirm: true,
      reason: expect.stringContaining('pause this scheduled job'),
      diff: [{ field: 'google_cloud_scheduler_job.paused' }] }] });
  });

  it('resumes a released paused GCP cron job on replan without ever enabling a holding-image job', async () => {
    const spec = projectSpecSchema.parse({ version: 1, project: 'studio', environments: { staging: {
      hosting: { provider: 'cloudrun' },
      services: {
        released: { workloadKind: 'cron', cronSchedule: '0 4 * * *', startCommand: 'npm run catchup', cronPaused: false },
        unreleased: { workloadKind: 'cron', cronSchedule: '0 5 * * *', startCommand: 'npm run init', cronPaused: false },
      },
    } } });
    const input = engineInput(spec);
    const passes: Array<{ releasedPaused: unknown; releasedLifecycle: unknown; unreleasedPaused: unknown; unreleasedLifecycle: unknown }> = [];
    const accepted = await planWithCloudRunRevisionMinimums(input.services, async verify => {
      const files = buildCloudRunConfiguration({ ...input, runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com' }).files as Record<string, any>;
      const schedules = files['jobs.tf.json'].resource.google_cloud_scheduler_job;
      passes.push({
        releasedPaused: schedules.released_schedule.paused,
        releasedLifecycle: schedules.released_schedule.lifecycle,
        unreleasedPaused: schedules.unreleased_schedule.paused,
        unreleasedLifecycle: schedules.unreleased_schedule.lifecycle,
      });
      return verify({ resource_changes: [
        { address: 'google_cloud_run_v2_job.released', change: { actions: ['no-op'], before: { template: [{ template: [{ containers: [{ image: 'us-west1-docker.pkg.dev/demo/app@sha256:' + 'a'.repeat(64) }] }] }] } } },
        { address: 'google_cloud_scheduler_job.released_schedule', change: { actions: ['no-op'], before: { paused: true } } },
        { address: 'google_cloud_run_v2_job.unreleased', change: { actions: ['no-op'], before: { template: [{ template: [{ containers: [{ image: 'us-docker.pkg.dev/cloudrun/container/hello@sha256:' + 'b'.repeat(64) }] }] }] } } },
        { address: 'google_cloud_scheduler_job.unreleased_schedule', change: { actions: ['no-op'], before: { paused: true } } },
      ] });
    });
    expect(accepted).toBe(true);
    expect(passes).toEqual([
      { releasedPaused: true, releasedLifecycle: [{ ignore_changes: ['paused'] }], unreleasedPaused: true, unreleasedLifecycle: [{ ignore_changes: ['paused'] }] },
      { releasedPaused: false, releasedLifecycle: undefined, unreleasedPaused: true, unreleasedLifecycle: [{ ignore_changes: ['paused'] }] },
    ]);

    // Replacing a previously released job recreates it on the holding image, so the schedule MUST stay paused.
    const replaceSpec = projectSpecSchema.parse({ version: 1, project: 'studio', environments: { staging: {
      hosting: { provider: 'cloudrun' },
      services: { replaced: { workloadKind: 'cron', cronSchedule: '0 4 * * *', startCommand: 'npm run catchup', cronPaused: false } },
    } } });
    const replaceInput = engineInput(replaceSpec);
    let replacePasses = 0;
    const replaceAccepted = await planWithCloudRunRevisionMinimums(replaceInput.services, async verify => {
      replacePasses += 1;
      return verify({ resource_changes: [
        { address: 'google_cloud_run_v2_job.replaced', change: { actions: ['delete', 'create'], before: { template: [{ template: [{ containers: [{ image: 'us-west1-docker.pkg.dev/demo/app@sha256:' + 'a'.repeat(64) }] }] }] } } },
        { address: 'google_cloud_scheduler_job.replaced_schedule', change: { actions: ['no-op'], before: { paused: true } } },
      ] });
    });
    expect(replaceAccepted).toBe(true);
    expect(replacePasses).toBe(1);
    expect(replaceInput.services[0]?.observedPausedSchedule).toBeUndefined();
  });

  it.each([
    ['cloudrun', { workloadKind: 'web' }],
    ['cloudrun', { workloadKind: 'worker', onDemand: { pendingWorkQuery: 'SELECT 1' } }],
    ['cloudrun', { workloadKind: 'worker', mode: 'on-demand' }],
    ['aws', { workloadKind: 'worker', onDemand: { pendingWorkQuery: 'SELECT 1' } }],
    ['aws', { workloadKind: 'worker', mode: 'on-demand' }], ['aws', { workloadKind: 'web' }],
    ['aws', { workloadKind: 'cron', cronSchedule: '0 1 * * *' }],
    ['railway', { workloadKind: 'worker' }], ['azure', { workloadKind: 'worker' }],
  ])('rejects workerPaused when %s cannot hold that workload at zero', (provider, service) => {
    const result = projectSpecSchema.safeParse({ version: 1, project: 'studio', environments: { staging: {
      hosting: { provider }, services: { worker: { ...service as object, workerPaused: true } },
    } } });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues.map(issue => issue.path.at(-1))).toContain('workerPaused');
  });

  it.each([
    ['cloudrun', { workloadKind: 'web', mode: 'continuous' }],
    ['cloudrun', { workloadKind: 'cron', cronSchedule: '0 1 * * *', startCommand: 'true', mode: 'on-demand' }],
    ['cloudrun', { workloadKind: 'worker', mode: 'continuous', onDemand: { pendingWorkQuery: 'SELECT 1' } }],
    ['railway', { workloadKind: 'worker', mode: 'continuous' }],
    ['railway', { workloadKind: 'worker', mode: 'on-demand' }],
  ])('rejects invalid worker mode combinations (%s)', (provider, service) => {
    const result = projectSpecSchema.safeParse({ version: 1, project: 'studio', environments: { staging: {
      hosting: { provider }, services: { worker: service },
    } } });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues.map(issue => issue.path.at(-1))).toContain('mode');
  });

  it.each(['aws', 'azure'] as const)('admits queue-triggered mode "on-demand" without pendingWorkQuery on %s', (provider) => {
    const spec = projectSpecSchema.parse({ version: 1, project: 'studio', environments: { staging: {
      hosting: { provider }, services: { worker: { workloadKind: 'worker', mode: 'on-demand', startCommand: 'npm run worker' } },
    } } });
    const problems = provider === 'aws' ? awsEngineProblems(spec, 'staging') : azureEngineProblems(spec, 'staging');
    expect(problems).toEqual([]);
  });

  it('produces identical infrastructure config for omitted mode and mode "continuous" across GCP, AWS and Azure', () => {
    const gcpBase = projectSpecSchema.parse({ version: 1, project: 'studio', environments: { staging: {
      hosting: { provider: 'cloudrun' }, services: { worker: { workloadKind: 'worker', startCommand: 'npm run worker' } },
    } } });
    const gcpExplicit = projectSpecSchema.parse({ version: 1, project: 'studio', environments: { staging: {
      hosting: { provider: 'cloudrun' }, services: { worker: { workloadKind: 'worker', mode: 'continuous', startCommand: 'npm run worker' } },
    } } });
    expect(buildCloudRunConfiguration({ ...engineInput(gcpExplicit), runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com' }))
      .toEqual(buildCloudRunConfiguration({ ...engineInput(gcpBase), runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com' }));

    const awsCtx = { prefix: 'hv-studio', parameterPath: '/hypervibe/s1/', environment: { id: 's1', platformBindings: {} },
      connection: { accountId: '111122223333', region: 'us-west-2' } } as never;
    const awsBase = projectSpecSchema.parse({ version: 1, project: 'studio', environments: { staging: {
      hosting: { provider: 'aws' }, services: { worker: { workloadKind: 'worker' } },
    } } });
    const awsExplicit = projectSpecSchema.parse({ version: 1, project: 'studio', environments: { staging: {
      hosting: { provider: 'aws' }, services: { worker: { workloadKind: 'worker', mode: 'continuous' } },
    } } });
    expect(buildAwsConfiguration(buildAwsEngineInput(awsExplicit, 'staging', awsCtx, { secretKeys: [], image: 'registry/app:test' })))
      .toEqual(buildAwsConfiguration(buildAwsEngineInput(awsBase, 'staging', awsCtx, { secretKeys: [], image: 'registry/app:test' })));

    const azureSpec = (mode?: 'continuous') => projectSpecSchema.parse({ version: 1, project: 'studio', environments: { staging: {
      hosting: { provider: 'azure' }, services: { worker: { workloadKind: 'worker', ...(mode ? { mode } : {}) } },
    } } });
    const uuid = '11111111-1111-1111-1111-111111111111';
    const azureCtx = {
      connection: { tenantId: uuid, subscriptionId: uuid, resourceGroup: 'hv-studio', location: 'eastus2' },
      prefix: 'hv-studio-staging',
      shared: { appsEnvironmentName: 'hv-studio-env', registryName: 'hvstudioreg', registryServer: 'hvstudioreg.azurecr.io', logWorkspaceName: 'hv-studio-logs', subnetId: '/sub/net' },
      vault: { id: '/kv', name: 'hv-studio-kv', uri: 'https://hv-studio-kv.vault.azure.net/' },
      environment: { id: 's1', platformBindings: {} },
    } as never;
    expect(azureEngineProblems(azureSpec('continuous'), 'staging')).toEqual(azureEngineProblems(azureSpec(), 'staging'));
    expect(buildAzureEnvironmentConfiguration(buildAzureEngineInput(azureSpec('continuous'), 'staging', azureCtx, { secretKeys: [], image: 'hvstudioreg.azurecr.io/app:v1' })))
      .toEqual(buildAzureEnvironmentConfiguration(buildAzureEngineInput(azureSpec(), 'staging', azureCtx, { secretKeys: [], image: 'hvstudioreg.azurecr.io/app:v1' })));
  });

  it('keeps an always-on web service running with its CPU available, and leaves others to scale to zero', () => {
    expect(services.web.template[0].scaling[0].min_instance_count).toBe(1);
    expect(services.web.template[0].containers[0].resources[0]).toEqual({ limits: { cpu: '2', memory: '2Gi' }, cpu_idle: false });
    // Cloud Run reports no revision scaling block for the default zero minimum.
    expect(services.plain.template[0]).not.toHaveProperty('scaling');
    expect(services.plain.template[0].containers[0].resources[0].cpu_idle).toBe(true);
  });

  it('rejects the second candidate when another rollout clears the floor during planning', async () => {
    const { services } = engineInput();
    const accepted: boolean[] = [];
    const result = await planWithCloudRunRevisionMinimums(services, async verify => {
      const scaling = accepted.length === 0 ? [{ min_instance_count: 2 }] : [];
      const matches = verify({ resource_changes: [{ address: 'google_cloud_run_v2_service.plain',
        change: { actions: ['update'], before: { template: [{ scaling }] } } }] });
      accepted.push(matches);
      return matches;
    });
    expect(accepted).toEqual([false, false]);
    expect(result).toBe(false);
  });

  it('requires a readable prior minimum or an explicit create before accepting a candidate', async () => {
    const { services } = engineInput();
    const candidate = (actions: string[], before: unknown) => planWithCloudRunRevisionMinimums(services,
      async verify => verify({ resource_changes: [{ address: 'google_cloud_run_v2_service.plain', change: { actions, before } }] }));
    await expect(candidate(['create'], null)).resolves.toBe(true);
    await expect(candidate(['update'], null)).rejects.toThrow('Missing prior');
    await expect(candidate(['update'], { template: [{ scaling: [{ min_instance_count: 'unknown' }] }] })).rejects.toThrow('Invalid prior');
  });

  // A service is created with a placeholder image that cannot run the app's command, so the
  // command is never part of creation: it arrives with the app's image at release.
  it('creates services and workers without the start command and leaves it to the release', () => {
    const worker = files['workerpools.tf.json'].resource.google_cloud_run_v2_worker_pool.worker;
    for (const workload of [services.web, services.plain, worker]) {
      expect(workload.template[0].containers[0]).not.toHaveProperty('command');
      expect(workload.template[0].containers[0]).not.toHaveProperty('args');
      expect(workload.lifecycle[0].ignore_changes).toEqual(expect.arrayContaining(
        ['template[0].containers[0].image', 'template[0].containers[0].command', 'template[0].containers[0].args']));
    }
  });

  it('releases a declared start command with the image, and the image default otherwise', () => {
    expect(startCommandFields('python scripts/worker.py')).toEqual({ command: ['/bin/sh'], args: ['-lc', 'python scripts/worker.py'] });
    expect(startCommandFields(undefined)).toEqual({});
    const spec = specFor('cloudrun');
    const targets = ciReleaseTargets(spec.environments.staging!, { web: { serviceId: 'web-staging' }, worker: { workerPoolName: 'worker-staging' }, plain: { serviceId: 'plain-staging' } },
      { region: 'us-west1', gcpProjectId: 'demo-project', environmentName: 'staging' });
    expect(targets.map((target) => [target.name, target.startCommand])).toEqual([['web', 'sh scripts/start.sh'], ['worker', 'python scripts/worker.py'], ['plain', undefined]]);
    // The workflow script applies it: '-' keeps the current command, base64 text replaces it.
    expect(RELEASE_SCRIPT).toContain("startCommand !== '-'");
    expect(RELEASE_SCRIPT).toContain("containers[0].args = ['-lc', command]");
  });

  // #548: Cloud Run must not re-run a one-off migration by itself; a scheduled job keeps its single retry.
  it('never lets Cloud Run retry the release command on its own', () => {
    const spec = projectSpecSchema.parse({ version: 1, project: 'studio', environments: { staging: {
      hosting: { provider: 'cloudrun' }, migrations: { mode: 'releaseCommand', command: 'npm run migrate' },
      services: { web: {}, nightly: { workloadKind: 'cron', cronSchedule: '0 3 * * *', startCommand: 'npm run nightly' } },
    } } });
    const input = engineInput(spec);
    const jobs = (buildCloudRunConfiguration({ ...input, runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com' }).files as Record<string, any>)['jobs.tf.json'].resource.google_cloud_run_v2_job;
    expect(jobs.release_command.template[0].template[0].max_retries).toBe(0);
    expect(jobs.nightly.template[0].template[0].max_retries).toBe(1);
  });

  it('keeps replaced and deleted files for 30 days only in a versioned bucket', () => {
    expect(buckets.storage_media.versioning).toEqual([{ enabled: true }]);
    expect(buckets.storage_media.lifecycle_rule).toEqual([{ action: [{ type: 'Delete' }], condition: [{ days_since_noncurrent_time: 30, with_state: 'ARCHIVED' }] }]);
    expect(buckets.storage_scratch).not.toHaveProperty('versioning');
    expect(buckets.storage_scratch).not.toHaveProperty('lifecycle_rule');
  });

  it('lets browsers upload to a bucket that asked for it, while every bucket stays private', () => {
    expect(buckets.storage_media.cors[0].method).toEqual(expect.arrayContaining(['PUT', 'POST']));
    expect(buckets.storage_media.cors[0].response_header).toEqual(expect.arrayContaining(['Location', 'Content-Range']));
    expect(buckets.storage_scratch).not.toHaveProperty('cors');
    for (const bucket of Object.values<any>(buckets)) {
      expect(bucket).toMatchObject({ public_access_prevention: 'enforced', uniform_bucket_level_access: true, force_destroy: false });
    }
  });

  it('accepts storage protection and browser upload intent on all three clouds', () => {
    expect(engineEnvironmentProblems(specFor('cloudrun'), 'staging')).toEqual([]);
    for (const [provider, cloud] of [['aws', 'AWS'], ['azure', 'Azure']] as const) {
      expect(engineEnvironmentProblems(specFor(provider), 'staging')).toEqual([
        `database.size is not yet supported on ${cloud}.`,
        `database.deletionProtection is not yet supported on ${cloud}.`,
      ]);
    }
  });

  it('retains unspecified capacity and protection on a bound database when its name or role changes', () => {
    const sql = (buildCloudRunConfiguration({ projectId: 'demo-project', region: 'us-west1', services: [], database: {
      instanceName: 'existing', databaseName: 'app', wireServices: false, preserveTier: true, preserveProtection: true,
    } }).files['cloudsql.tf.json'] as any).resource.google_sql_database_instance.db;
    expect(sql.lifecycle[0].ignore_changes).toEqual(expect.arrayContaining(['settings[0].tier', 'settings[0].deletion_protection_enabled', 'deletion_protection']));
  });

  it.each([
    [{}, 'db-f1-micro', true], [{ size: 'medium', deletionProtection: false }, 'db-custom-2-7680', false],
  ] as const)('passes configured Cloud SQL settings to OpenTofu', (settings, tier, protection) => {
    const shape = gcpDatabaseShape({ provider: 'cloudsql', engine: 'postgres', ...settings });
    expect(shape).toMatchObject({ tier, deletionProtection: protection, retainedBackups: 14, transactionLogDays: 7 });
    const sql = (buildCloudRunConfiguration({ projectId: 'demo-project', region: 'us-west1', services: [], database: {
      instanceName: 'owner-database', databaseName: 'app', wireServices: false, tier: shape.tier,
      deletionProtection: shape.deletionProtection, retainedBackups: shape.retainedBackups, transactionLogDays: shape.transactionLogDays,
    } }).files['cloudsql.tf.json'] as any).resource.google_sql_database_instance.db;
    expect(sql.deletion_protection).toBe(protection);
    expect(sql.settings[0]).toMatchObject({ tier, deletion_protection_enabled: protection });
  });

  it('plans the deletion of a database only when Google confirms it is unprotected or gone', async () => {
    const answer = (status: number, body: unknown = {}) => async () => new Response(JSON.stringify(body), { status });
    expect(await databaseRemovalBlocker('db-a1', answer(200, { settings: { deletionProtectionEnabled: true } }))).toMatch(/deletion protection on.*"deletionProtection": false/);
    expect(await databaseRemovalBlocker('db-a1', answer(200, { settings: { deletionProtectionEnabled: false } }))).toBeUndefined();
    expect(await databaseRemovalBlocker('db-a1', answer(404))).toBeUndefined();
    // An unreadable instance is unknown, never permission to delete.
    expect(await databaseRemovalBlocker('db-a1', answer(503))).toBe('Cloud SQL returned HTTP 503 while checking deletion protection on db-a1.');
  });

  it('rejects alwaysOn on anything but a web service', () => {
    expect(() => projectSpecSchema.parse({ version: 1, project: 'studio', environments: { staging: {
      hosting: { provider: 'cloudrun' }, services: { worker: { workloadKind: 'worker', alwaysOn: true } } } } })).toThrow(/alwaysOn applies only to web services/);
  });
});

// Contract: hashicorp/google 8.9.0 google_storage_bucket.autoclass (updated in place, never ForceNew) and
// https://docs.cloud.google.com/storage/docs/autoclass (allowed with Delete lifecycle rules; the bucket's default class stays Standard).
describe('storage auto-tiering', () => {
  const runtime = 'runtime@demo-project.iam.gserviceaccount.com';
  const gcpSpec = (media: Record<string, unknown>) => projectSpecSchema.parse({ version: 1, project: 'studio', environments: { staging: {
    hosting: { provider: 'cloudrun' }, services: { web: {} },
    storage: { media: { provider: 'gcs', type: 'bucket', region: 'us-west1', injectInto: ['web'], ...media } },
  } } });
  const gcpConfiguration = (media: Record<string, unknown>) => {
    const spec = gcpSpec(media);
    return buildCloudRunConfiguration({ ...engineInput(spec), runtimeServiceAccountEmail: runtime,
      storage: Object.entries(spec.environments.staging!.storage ?? {}).map(([name, storage]) => ({
        name, bucketName: `demo-${name}`, location: storage.region, injectInto: storage.injectInto, ...gcpStorageSettings(storage) })) });
  };
  const bucket = (media: Record<string, unknown>) => (gcpConfiguration(media).files as Record<string, any>)['storage.tf.json'].resource.google_storage_bucket.storage_media;
  const segment = { id: 'test', engine: 'opentofu' as const, planDigest: 'p', configurationDigest: 'c', engineVersion: '1', providerVersions: {} };
  const autoclass = [{ enabled: true, terminal_storage_class: 'NEARLINE' }];
  const versionCleanup = [{ action: [{ type: 'Delete' }], condition: [{ days_since_noncurrent_time: 30, with_state: 'ARCHIVED' }] }];
  const today = {
    name: 'demo-media', project: 'demo-project', location: 'US-WEST1', uniform_bucket_level_access: true, public_access_prevention: 'enforced', force_destroy: false,
    labels: { 'managed-by': 'hypervibe', 'hv-storage': 'media' },
  };

  it('is off unless asked for: the bucket is written exactly as before, byte for byte', () => {
    expect(bucket({})).toEqual(today);
    expect(bucket({ versioning: true })).toEqual({ ...today, versioning: [{ enabled: true }], lifecycle_rule: versionCleanup });
    for (const settings of [{}, { versioning: true, browserUploads: true }]) {
      expect(JSON.stringify(gcpConfiguration({ ...settings, autoTiering: false }).files)).toBe(JSON.stringify(gcpConfiguration(settings).files));
    }
    expect(gcpStorageSettings(gcpSpec({ versioning: true }).environments.staging!.storage!.media!)).toEqual({ versioning: true });
    expect(JSON.stringify(gcpConfiguration({}).files)).not.toMatch(/autoclass|storage_class/);
  });

  it('turns on Autoclass with Nearline as the coldest class, so files stay instantly readable', () => {
    expect(gcpStorageSettings(gcpSpec({ autoTiering: true }).environments.staging!.storage!.media!)).toEqual({ autoTiering: true });
    expect(bucket({ autoTiering: true })).toEqual({ ...today, autoclass });
  });

  it('keeps versioning and the 30-day cleanup of old versions, and adds no lifecycle rule Autoclass forbids', () => {
    const tiered = bucket({ autoTiering: true, versioning: true });
    expect(tiered).toEqual({ ...today, versioning: [{ enabled: true }], lifecycle_rule: versionCleanup, autoclass });
    // Google rejects a bucket that has Autoclass and a SetStorageClass action or a matchesStorageClass condition.
    expect(JSON.stringify(tiered)).not.toMatch(/SetStorageClass|matches_storage_class/);
    // Autoclass requires the bucket's default class to stay Standard, which is the provider default when unset.
    expect(tiered).not.toHaveProperty('storage_class');
  });

  it('changes only the autoclass setting, never a field that would recreate the bucket', () => {
    for (const settings of [{}, { versioning: true, browserUploads: true }]) {
      const { autoclass: added, ...rest } = bucket({ ...settings, autoTiering: true });
      expect(added).toEqual(autoclass);
      expect(rest).toEqual(bucket(settings));
    }
    const on = gcpConfiguration({ autoTiering: true });
    const off = gcpConfiguration({});
    expect(Object.keys(on.resources).sort()).toEqual(Object.keys(off.resources).sort());
    expect(on.resources['google_storage_bucket.storage_media']).toEqual(off.resources['google_storage_bucket.storage_media']);
  });

  const review = (media: Record<string, unknown>, change: Record<string, unknown>) => {
    const spec = gcpSpec(media);
    const translated = translateEnginePlan({ provider: 'gcp', configuration: gcpConfiguration(media), segment,
      parsed: parseEnginePlan(JSON.stringify({ resource_changes: [{ address: 'google_storage_bucket.storage_media', type: 'google_storage_bucket', mode: 'managed', change }] })) });
    describeStorageAutoTieringChanges(translated.actions, spec.environments.staging!, 'gcp');
    return translated;
  };
  const before = { name: 'demo-media', location: 'US-WEST1', versioning: [{ enabled: true }], lifecycle_rule: versionCleanup, autoclass: [] as unknown[] };

  it('reviews turning it on for an existing bucket as an in-place, separately approved cost change with a plain explanation', () => {
    const { actions, blockers } = review({ versioning: true, autoTiering: true }, { actions: ['update'], before, after: { ...before, autoclass } });
    expect(blockers).toEqual([]);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ id: 'storage:media', type: 'update', requiresConfirm: true, billable: true });
    expect(actions[0]).not.toHaveProperty('dataBearing');
    expect(actions[0]!.diff).toEqual([{ field: 'google_storage_bucket.autoclass.0.enabled' }, { field: 'google_storage_bucket.autoclass.0.terminal_storage_class' }]);
    expect(actions[0]!.reason).toMatch(/^Hypervibe will turn on automatic storage tiering \(Google Cloud Storage Autoclass\) for this existing bucket in place: the bucket and its files are not recreated, moved or deleted\./);
    expect(actions[0]!.reason).toMatch(/not read for 30 days move to cheaper Nearline storage/);
    expect(actions[0]!.reason).toMatch(/stay instantly readable/);
    expect(actions[0]!.reason).toMatch(/no retrieval or early-deletion fees/);
    expect(actions[0]!.reason).toMatch(/management fee/);
    expect(actions[0]!.reason).toMatch(/one-time enablement charge/);
    expect(actions[0]!.reason).toMatch(/OpenTofu will update google_storage_bucket\.storage_media\.$/);
  });

  it('never presents a bucket replacement as a tiering change: it stays a data-bearing replacement that needs its own approval', () => {
    const { actions } = review({ autoTiering: true }, { actions: ['delete', 'create'], before, after: { ...before, autoclass } });
    expect(actions[0]).toMatchObject({ type: 'replace', dataBearing: true, requiresConfirm: true });
    expect(actions[0]!.reason).not.toMatch(/in place/);
  });

  it('reviews turning it off deliberately: files stay where they are and ordinary Nearline charges return', () => {
    const { actions } = review({ versioning: true }, { actions: ['update'], before: { ...before, autoclass }, after: before });
    expect(actions[0]).toMatchObject({ id: 'storage:media', type: 'update', requiresConfirm: true });
    expect(actions[0]!.reason).toMatch(/^Hypervibe will turn off automatic storage tiering \(Autoclass\) for this bucket\. Nothing is deleted or moved: each file stays in the storage class it has now\./);
    expect(actions[0]!.reason).toMatch(/cannot be turned back on for one day/);
  });

  it('says nothing about tiering when a plan changes something else on the bucket, and describes a new tiered bucket without calling it existing', () => {
    const unrelated = review({ autoTiering: true }, { actions: ['update'], before: { ...before, autoclass, labels: {} }, after: { ...before, autoclass, labels: { a: 'b' } } });
    expect(unrelated.actions[0]!.reason).toBe('OpenTofu will update google_storage_bucket.storage_media.');
    expect(unrelated.actions[0]).not.toHaveProperty('requiresConfirm');
    const created = review({ autoTiering: true }, { actions: ['create'], before: null, after: { ...before, autoclass } });
    expect(created.actions[0]!.reason).toMatch(/^This bucket uses automatic storage tiering \(Google Cloud Storage Autoclass\)\./);
    expect(created.actions[0]!.reason).not.toMatch(/existing bucket/);
    const plain = review({}, { actions: ['create'], before: null, after: before });
    expect(plain.actions[0]!.reason).toBe('OpenTofu will create google_storage_bucket.storage_media.');
  });

  describe('on AWS', () => {
    const awsSpec = (docs: Record<string, unknown>) => projectSpecSchema.parse({ version: 1, project: 'studio', environments: { test: {
      hosting: { provider: 'aws' }, services: { web: {} },
      storage: { docs: { provider: 's3', type: 'bucket', region: 'us-west-2', injectInto: ['web'], ...docs } },
    } } });
    const awsReview = (docs: Record<string, unknown>, changes: Array<Record<string, unknown>>) => {
      const spec = awsSpec(docs);
      const translated = translateEnginePlan({ provider: 'aws', segment,
        configuration: buildAwsConfiguration({ accountId: '111122223333', region: 'us-west-2', prefix: 'hv-app', environmentId: 'ENV1', parameterPath: '/hypervibe/env1/',
          storage: [{ name: 'docs', bucket: 'hv-app-docs', ...(docs.versioning ? { versioning: true } : {}), ...(docs.autoTiering ? { autoTiering: true } : {}) }] }),
        parsed: parseEnginePlan(JSON.stringify({ resource_changes: changes.map(change => ({ mode: 'managed', type: String(change.address).split('.')[0], ...change })) })) });
      describeStorageAutoTieringChanges(translated.actions, spec.environments.test!, 'aws');
      return translated.actions[0]!;
    };
    const tieringRule = { id: 'auto-tiering', transition: [{ days: 0, storage_class: 'INTELLIGENT_TIERING' }], noncurrent_version_expiration: [] };
    const versionsRule = { id: 'expire-old-versions', transition: [], noncurrent_version_expiration: [{ noncurrent_days: 30 }] };
    const lifecycle = 'aws_s3_bucket_lifecycle_configuration.docs';

    it('explains what turning it on does when the lifecycle configuration is created or its tiering rule is added', () => {
      const created = awsReview({ autoTiering: true }, [{ address: lifecycle, change: { actions: ['create'], before: null, after: { rule: [tieringRule] } } }]);
      expect(created.reason).toMatch(/^Automatic storage tiering: files of 128 KB or more in this bucket move to S3 Intelligent-Tiering/);
      expect(created.reason).toMatch(/stay instantly readable/);
      expect(created.reason).toMatch(/monitoring fee/);
      expect(created.reason).toMatch(/not recreated or deleted/);
      expect(created).toMatchObject({ requiresConfirm: true, billable: true });
      const added = awsReview({ autoTiering: true, versioning: true }, [{ address: lifecycle, change: { actions: ['update'], before: { rule: [versionsRule] }, after: { rule: [tieringRule, versionsRule] } } }]);
      expect(added).toMatchObject({ type: 'update', requiresConfirm: true });
      expect(added.reason).toMatch(/^Automatic storage tiering:/);
    });

    it('explains turning it off, and stays quiet when only versioning changes', () => {
      const removed = awsReview({ versioning: true }, [{ address: lifecycle, change: { actions: ['update'], before: { rule: [tieringRule, versionsRule] }, after: { rule: [versionsRule] } } }]);
      expect(removed.reason).toMatch(/^Hypervibe will stop moving files to S3 Intelligent-Tiering\. Files already moved stay there/);
      expect(removed).toMatchObject({ type: 'update', requiresConfirm: true });
      const deleted = awsReview({}, [{ address: lifecycle, change: { actions: ['delete'], before: { rule: [tieringRule] }, after: null } }]);
      expect(deleted.reason).toMatch(/^Hypervibe will stop moving files to S3 Intelligent-Tiering\./);
      const versioningOff = awsReview({}, [
        { address: lifecycle, change: { actions: ['delete'], before: { rule: [versionsRule] }, after: null } },
        { address: 'aws_s3_bucket_versioning.docs', change: { actions: ['delete'], before: {}, after: null } }]);
      expect(versioningOff.reason).not.toMatch(/Intelligent-Tiering/);
      const versioningOn = awsReview({ autoTiering: true, versioning: true }, [
        { address: lifecycle, change: { actions: ['update'], before: { rule: [tieringRule] }, after: { rule: [tieringRule, versionsRule] } } },
        { address: 'aws_s3_bucket_versioning.docs', change: { actions: ['create'], before: null, after: {} } }]);
      expect(versioningOn.reason).not.toMatch(/Intelligent-Tiering/);
      expect(versioningOn).not.toHaveProperty('requiresConfirm');
    });

    it('reaches the AWS engine input only when asked for', () => {
      const context = { connection: { accountId: '111122223333', region: 'us-west-2' }, prefix: 'hv-app', parameterPath: '/hypervibe/env1/', environment: { id: 'ENV1', platformBindings: {} },
        shared: { clusterArn: 'arn', clusterIdentifier: 'c' }, database: { name: 'db' } } as never;
      expect(buildAwsEngineInput(awsSpec({ autoTiering: true }), 'test', context, { secretKeys: [] }).storage).toEqual([{ name: 'docs', bucket: 'hv-app-docs-111122223333', autoTiering: true }]);
      expect(buildAwsEngineInput(awsSpec({}), 'test', context, { secretKeys: [] }).storage).toEqual([{ name: 'docs', bucket: 'hv-app-docs-111122223333' }]);
    });
  });
});
