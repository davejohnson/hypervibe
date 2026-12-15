/** Schema validation of the complete native CI identity graphs; no cloud auth or mutations. */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildAwsConfiguration } from '../../../providers/aws/tofu/aws-engine.config.js';
import { awsEngineBackend } from '../../../providers/aws/tofu/aws-engine.backend.js';
import { buildAzureBuildConfiguration, buildAzureEnvironmentConfiguration, buildAzureSharedConfiguration } from '../../../providers/azure/tofu/azure-engine.config.js';
import { fullEnvironmentInput, fullSharedInput } from '../../../providers/azure/tofu/__tests__/azure-fixtures.js';
import { azureEngineBackend } from '../../../providers/azure/tofu/azure-engine.backend.js';
import { observerKey } from '../../../providers/gcp/tofu/gcp-observer.config.js';
import { buildGcpObservationDashboard } from '../../../providers/gcp/tofu/gcp-observer-dashboard.config.js';
import { buildGcpPreparationConfiguration, gcpSetupBackend } from '../../../providers/gcp/tofu/gcp-setup.backend.js';
import { buildCloudRunConfiguration, gcpEngineBackend } from '../../../providers/gcp/tofu/gcp-engine.backend.js';
import { buildCiReleaseConfiguration, ciReleaseIdentity, scopedCiId } from '../../../providers/gcp/tofu/gcp-ci.backend.js';
import { composeGcpProjectConfiguration } from '../../../providers/gcp/tofu/project-setup-executor.js';
import { BUDGET_APIS, environmentBudgetRole } from '../../../../domain/services/cloud-prepare.js';
import { gcpRuntimeEmail, gcpRuntimeSetupConfiguration } from '../../../../application/gcp-environment-runtime.js';
import { projectSpecSchema } from '../../../../domain/spec/spec.schema.js';
import { OpenTofuEngine } from '../engine.js';
import { ensureEngineBinary } from '../install.js';

const cipher = { encrypt: (text: string) => Buffer.from(text).toString('base64'), decrypt: (text: string) => Buffer.from(text, 'base64').toString() };
const spendWarning = { monthlyAmount: 25, ownerEmail: 'owner@example.org' };
const ci = { repository: 'owner/app', branch: 'main', environmentName: 'test' };
describe.concurrent('CI identity graphs with pinned provider binaries', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-ci-identity-config-'));
  let engine: OpenTofuEngine;
  beforeAll(async () => {
    const previous = process.env.HYPERVIBE_DATA_DIR;
    process.env.HYPERVIBE_DATA_DIR = dataDir;
    try {
      const installed = await ensureEngineBinary();
      if (!installed.ok) throw new Error(installed.error);
      engine = new OpenTofuEngine({ binary: installed.binary, cipher, dataDir, pluginCacheDir: process.env.TF_PLUGIN_CACHE_DIR || path.join(dataDir, 'plugins'), timeoutMs: 300_000 });
      fs.mkdirSync(path.join(dataDir, 'plugins'), { recursive: true });
    } finally {
      if (previous === undefined) delete process.env.HYPERVIBE_DATA_DIR;
      else process.env.HYPERVIBE_DATA_DIR = previous;
    }
  }, 300_000);
  afterAll(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  it('validates Azure workload-scoped CI identity, federation and role assignments', async () => {
    expect(await engine.validate(azureEngineBackend, buildAzureEnvironmentConfiguration({ ...fullEnvironmentInput, spendWarning, ci, monitoring: { project: 'owner/app',
      workspaceResourceId: '/subscriptions/' + fullEnvironmentInput.subscriptionId + '/resourceGroups/' + fullEnvironmentInput.resourceGroup + '/providers/Microsoft.OperationalInsights/workspaces/shared-logs' } }))).toEqual({ ok: true });
    expect(await engine.validate(azureEngineBackend, buildAzureSharedConfiguration({ ...fullSharedInput, database: { version: 17, monitorStorage: true } }))).toEqual({ ok: true });
    expect(await engine.validate(azureEngineBackend, buildAzureBuildConfiguration({ ...fullEnvironmentInput, ci, packageTokenKey: 'NPM_TOKEN' }))).toEqual({ ok: true });
    expect(await engine.validate(azureEngineBackend, buildAzureBuildConfiguration({ ...fullEnvironmentInput, ci }))).toEqual({ ok: true });
  }, 300_000);
  it('validates AWS OIDC role and release policy alongside web, worker and cron resources', async () => {
    const input = { accountId: '111122223333', region: 'us-west-2', prefix: 'hv-app-demo', environmentId: 'env1', parameterPath: '/hypervibe/env1/', spendWarning, ci, nativeMonitoring: true,
      storage: [{ name: 'invoices', bucket: 'hv-app-demo-invoices-111122223333' }],
      database: { name: 'staging', clusterArn: 'arn:aws:rds:us-west-2:111122223333:cluster:hv-app-shared-postgres' },
      services: [{ logicalName: 'web', resourceName: 'hv-app-demo-web', initialImageUri: '111122223333.dkr.ecr.us-west-2.amazonaws.com/app:commit', public: true }],
      workers: [{ logicalName: 'worker', resourceName: 'hv-app-demo-worker', initialImageUri: '111122223333.dkr.ecr.us-west-2.amazonaws.com/app:commit' }],
      jobs: [{ logicalName: 'cron', resourceName: 'hv-app-demo-cron', initialImageUri: '111122223333.dkr.ecr.us-west-2.amazonaws.com/app:commit', schedule: '0 1 * * *' }],
    };
    expect(await engine.validate(awsEngineBackend, buildAwsConfiguration(input))).toEqual({ ok: true });
  }, 300_000);
  it('validates a project- and environment-scoped Google budget with an owner email channel', async () => {
    const config = buildCloudRunConfiguration({ projectId: 'demo-project', region: 'us-central1', environmentId: 'ENV1', spendWarning, services: [] });
    expect(await engine.validate(gcpEngineBackend, config)).toEqual({ ok: true });
    const setup = buildGcpPreparationConfiguration({ gcpProjectId: 'demo-project', budgetAccess: true, enableApis: BUDGET_APIS,
      grantRoles: [environmentBudgetRole('demo-project')], deployServiceAccountEmail: 'deploy@demo-project.iam.gserviceaccount.com',
      runtimeGrantRoles: [], runtimeServiceAccountGrantRoles: [] });
    expect(await engine.validate(gcpSetupBackend, setup)).toEqual({ ok: true });
  }, 300_000);
  it('validates a Cloud Run preview account and queue permissions in a shared project', async () => {
    const projectId = 'demo-project';
    const environment = { id: 'ENV1', projectId, name: 'preview', platformBindings: {}, createdAt: new Date(), updatedAt: new Date() };
    const spec = projectSpecSchema.parse({ version: 1, project: 'demo', environments: { preview: {
      hosting: { provider: 'cloudrun' }, services: { web: {} }, queues: { events: {} },
    } } });
    const setup = gcpRuntimeSetupConfiguration(projectId, environment, spec.environments.preview!, 'deploy@demo-project.iam.gserviceaccount.com');
    expect(await engine.validate(gcpSetupBackend, setup)).toEqual({ ok: true });
    const config = buildCloudRunConfiguration({ projectId, region: 'us-central1', environmentId: environment.id,
      isolatedRuntime: true, runtimeServiceAccountEmail: gcpRuntimeEmail(projectId, environment),
      services: [], queues: [{ name: 'events', topicId: 'preview-events' }],
    });
    expect(await engine.validate(gcpEngineBackend, config)).toEqual({ ok: true });
  }, 300_000);
  it('validates GitHub releases to a shared-project preview using only its own accounts and workloads', async () => {
    const projectId = 'demo-project';
    const region = 'us-central1';
    const environment = { id: 'ENV2', projectId, name: 'preview', platformBindings: {}, createdAt: new Date(), updatedAt: new Date() };
    const scope = scopedCiId(environment.id);
    const runtime = gcpRuntimeEmail(projectId, environment);
    const account = ciReleaseIdentity(projectId, scope);
    const spec = projectSpecSchema.parse({ version: 1, project: 'demo', environments: { preview: {
      hosting: { provider: 'cloudrun' }, services: { web: {} }, deploy: { strategy: 'branch', branch: 'preview' },
    } } });
    const setup = gcpRuntimeSetupConfiguration(projectId, environment, spec.environments.preview!, 'deploy@demo-project.iam.gserviceaccount.com');
    const request = { projectId, projectNumber: '123456789', repository: 'owner/app', repositoryId: '12' };
    const staging = buildCiReleaseConfiguration({ ...request, runtimeServiceAccountEmail: runtime,
      releases: [{ environmentName: 'preview', branch: 'preview', autoDeploy: true }],
    }, { environmentId: environment.id, region });
    const live = buildCiReleaseConfiguration({ ...request, runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com',
      releases: [{ environmentName: 'live', branch: 'main', autoDeploy: false }],
    });
    const scopedProjectAccess = composeGcpProjectConfiguration({ setup, staging });
    const policy = (scopedProjectAccess.files['project-setup.tf.json'] as { resource: Record<string, Record<string, { member: string }>> }).resource;
    expect(Object.values(policy.google_project_iam_member ?? {}).map(grant => grant.member)).toEqual([`serviceAccount:${runtime}`]);
    const binding = Object.values(policy.google_service_account_iam_member ?? {}).find(grant => grant.member === `serviceAccount:${account}`);
    expect(binding).toMatchObject({ role: 'roles/iam.serviceAccountUser', service_account_id: `projects/${projectId}/serviceAccounts/${runtime}` });
    const combined = composeGcpProjectConfiguration({ setup, staging, live });
    const federation = (combined.files['ci-release.tf.json'] as { resource: Record<string, Record<string, Record<string, unknown>>> }).resource;
    const key = scope.replaceAll('-', '_');
    expect(federation.google_iam_workload_identity_pool_provider?.[key]).toMatchObject({
      workload_identity_pool_id: scope, attribute_condition: expect.stringContaining('hypervibe-release-preview.yml@refs/heads/preview'),
    });
    expect(federation.google_iam_workload_identity_pool_provider?.ci_github?.attribute_condition).not.toContain('preview');
    expect(federation.google_service_account_iam_member?.[`${key}_github`]).toMatchObject({
      member: `principalSet://iam.googleapis.com/projects/${request.projectNumber}/locations/global/workloadIdentityPools/${scope}/attribute.repository_id/${request.repositoryId}`,
      service_account_id: `projects/${projectId}/serviceAccounts/${account}`,
    });
    expect(federation.google_artifact_registry_repository_iam_member?.[key]).toMatchObject({
      member: `serviceAccount:${account}`, role: 'roles/artifactregistry.writer', repository: scope,
    });
    expect(await engine.validate(gcpSetupBackend, combined)).toEqual({ ok: true });
    const base = { runtimeServiceAccountEmail: runtime, public: false, initialImage: `${region}-docker.pkg.dev/${projectId}/hypervibe/app@sha256:${'a'.repeat(64)}` };
    const workloads = buildCloudRunConfiguration({ projectId, region, environmentId: environment.id, isolatedRuntime: true, ciReleaseAccount: account,
      services: [
        { ...base, logicalName: 'web', resourceName: 'preview-web', workload: 'web' },
        { ...base, logicalName: 'worker', resourceName: 'preview-worker', workload: 'worker' },
        { ...base, logicalName: 'nightly', resourceName: 'preview-nightly', workload: 'job', jobCommand: 'node job.js', schedule: '0 1 * * *' },
      ],
      releaseJob: { ...base, logicalName: 'release', resourceName: 'preview-release', workload: 'worker', jobCommand: 'node migrate.js' },
    });
    const workloadGrants = Object.values(workloads.files).flatMap(file =>
      Object.entries((file as { resource?: Record<string, Record<string, unknown>> }).resource ?? {})
        .filter(([type]) => type.endsWith('_iam_member')).flatMap(([, entries]) => Object.values(entries)));
    expect(workloadGrants.filter(grant => (grant as { member?: string }).member === `serviceAccount:${account}`)).toHaveLength(4);
    expect(workloads.resources).toHaveProperty(['google_cloud_run_v2_job_iam_member.release_command_ci_release']);
    expect(await engine.validate(gcpEngineBackend, workloads)).toEqual({ ok: true });
  }, 300_000);
  it.each([undefined, 'oncall@example.org', ['ops@example.org', 'oncall@example.org']].map(alarmEmail => ({ alarmEmail })))('validates the Cloud Run dashboard and service, database, cache, storage and queue alarms together (email $alarmEmail)', async ({ alarmEmail }) => {
    const key = observerKey('demo-project', ci.environmentName);
    const services = Object.fromEntries((['web', 'worker', 'cron'] as const).map(workloadKind => [workloadKind, {
      region: 'us-central1', workloadKind,
      serviceId: 'projects/demo-project/locations/us-central1/' + ({ web: 'services', worker: 'workerPools', cron: 'jobs' })[workloadKind] + '/demo-' + workloadKind,
    }]));
    const base = buildGcpPreparationConfiguration({ gcpProjectId: 'demo-project', deployServiceAccountEmail: '', enableApis: ['monitoring.googleapis.com'], grantRoles: [], runtimeGrantRoles: [], runtimeServiceAccountGrantRoles: [] });
    const dashboard = buildGcpObservationDashboard({ repository: 'owner/app', environmentName: ci.environmentName, services, gcp: { projectId: 'demo-project' }, alarmEmail }, key,
      [...(['database', 'cache', 'storage', 'queue'] as const).map(kind => ({ kind, name: kind, native: 'demo-' + kind, region: 'us-central1' })),
        { kind: 'database', name: 'tenant', native: 'demo-shared-pg', region: 'us-central1', tenantDatabase: 'demo_app' }]);
    expect(await engine.validate(gcpSetupBackend, { files: { ...base.files, ...dashboard.files }, resources: { ...base.resources, ...dashboard.resources } })).toEqual({ ok: true });
  }, 300_000);
});
