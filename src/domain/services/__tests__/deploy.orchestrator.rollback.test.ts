import '../../../application/providers.js';
import { providerRegistry } from '../../../domain/registry/provider.registry.js';
import { afterAll, beforeAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerImperativeFixtureProvider, unregisterImperativeFixtureProvider } from '../../../test/imperative-fixture-provider.js';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { initializeDatabase, SqliteAdapter } from '../../../adapters/db/sqlite.adapter.js';
import { ProjectRepository } from '../../../adapters/db/repositories/project.repository.js';
import { EnvironmentRepository } from '../../../adapters/db/repositories/environment.repository.js';
import { ServiceRepository } from '../../../adapters/db/repositories/service.repository.js';
import { DeployOrchestrator } from '../deploy.orchestrator.js';
import type { IHostingAdapter } from '../../ports/hosting.port.js';
import '../../../adapters/providers/gcp/cloudrun.adapter.js';

registerImperativeFixtureProvider('fixture-imperative');
beforeAll(() => { registerImperativeFixtureProvider('fixture-imperative'); });
afterAll(() => { unregisterImperativeFixtureProvider('fixture-imperative'); });

// Synthetic hosting isolates orchestration safety from removed cloud resource CRUD.
const fixtureHostingMetadata = providerRegistry.getMetadata('fixture-imperative')!;
providerRegistry.register({
  metadata: {
    ...fixtureHostingMetadata, name: 'fixture-hosting', displayName: 'Fixture hosting',
    credentialsSchema: providerRegistry.getMetadata('cloudrun')!.credentialsSchema,
    credentials: {},
    lifecycle: { hosting: { workloadKinds: ['web', 'worker', 'cron'], customDomains: 'unsupported', teardownBoundary: 'services' } },
    maturity: { lifecycle: { hosting: { status: 'ready-for-live' } } },
    orchestration: { ...fixtureHostingMetadata.orchestration, ci: {
      ...fixtureHostingMetadata.orchestration!.ci!,
      requiredSecrets: ['FIXTURE_CREDENTIALS', 'FIXTURE_PROJECT'],
      secretCredentialKeys: { FIXTURE_CREDENTIALS: 'credentials', FIXTURE_PROJECT: 'projectId' },
    } },
  },
  factory: () => ({}),
  inspection: providerRegistry.get('cloudrun')!.inspection,
});


describe('DeployOrchestrator local rollback', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hypervibe-deploy-rollback-'));
    SqliteAdapter.resetInstance();
    initializeDatabase(path.join(tempDir, 'hypervibe.db'));
  });

  afterEach(() => {
    SqliteAdapter.resetInstance();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('retains an untriggered scheduled Job binding when a later workload fails', async () => {
    const project = new ProjectRepository().create({ name: 'pending-cron', defaultPlatform: "fixture-hosting" });
    const envRepo = new EnvironmentRepository();
    const environment = envRepo.create({ projectId: project.id, name: 'staging', platformBindings: { provider: "fixture-hosting", projectId: 'gcp-project' } });
    const serviceRepo = new ServiceRepository();
    const cron = serviceRepo.create({ projectId: project.id, name: 'cron', buildConfig: { builder: 'dockerfile', workloadKind: 'cron', startCommand: 'npm run cron', cronSchedule: '0 8 * * *' } });
    const web = serviceRepo.create({ projectId: project.id, name: 'web', buildConfig: { builder: 'dockerfile' } });
    const scheduleActivation = { version: 1, state: 'pending', jobName: 'cron-job', jobUid: 'owned-uid', holdingImage: `repo/holding@sha256:${'a'.repeat(64)}` };
    const adapter = {
      name: "fixture-hosting", capabilities: { supportsDeferredCronActivation: true },
      deploy: vi.fn(async (service) => service.name === 'cron' ? {
        serviceId: cron.id, externalId: 'cron-job', status: 'configured', receipt: { success: true, message: 'Prepared', data: { jobName: 'cron-job', resourceType: 'scheduledJob', resourceUid: 'owned-uid', scheduleActivation } },
      } : { serviceId: web.id, status: 'failed', receipt: { success: false, message: 'Failure', error: 'later failure' } }),
    } as unknown as IHostingAdapter;
    const result = await new DeployOrchestrator().execute({ project, environment, services: [cron, web], adapter, ensureProject: false, deferProviderDeployment: true });
    expect(result.success).toBe(false);
    expect(envRepo.findById(environment.id)?.platformBindings).toMatchObject({ services: { cron: { serviceId: 'cron-job', jobName: 'cron-job', resourceUid: 'owned-uid', scheduleActivation } } });
  });

  it.each([
    {
      provider: 'fixture-imperative',
      projectId: 'rail-new-project',
      environmentId: 'rail-new-env',
      expectedScope: {
        scope: 'environment' as const,
        projectId: 'rail-new-project',
        environmentId: 'rail-new-env',
      },
      expectedError: undefined,
      expectedRecoveryScope: undefined,
    },
    {
      provider: "fixture-hosting",
      projectId: 'gcp-new-project',
      environmentId: 'us-central1',
      expectedScope: { scope: 'project' as const, projectId: 'gcp-new-project' },
      expectedError: undefined,
      expectedRecoveryScope: undefined,
    },
    {
      provider: 'fixture-imperative',
      projectId: 'rail-new-project',
      environmentId: 'rail-new-env',
      providerResourceName: 'web-staging',
      expectedScope: {
        scope: 'environment' as const,
        projectId: 'rail-new-project',
        environmentId: 'rail-new-env',
      },
      deleteError: 'provider refused cleanup',
      expectedError: 'provider refused cleanup',
      expectedRecoveryScope: {
        projectId: 'rail-new-project',
        environmentId: 'rail-new-env',
      },
      expectedRecoveryResourceName: 'web-staging',
    },
    {
      provider: 'fixture-imperative',
      projectId: 'rail-new-project',
      environmentId: undefined,
      expectedScope: undefined,
      expectedError: 'no durable environment scope',
      expectedRecoveryScope: { projectId: 'rail-new-project' },
    },
    {
      provider: 'unregistered-hosting',
      projectId: 'provider-project',
      environmentId: 'provider-environment',
      expectedScope: undefined,
      expectedError: 'no declared hosting teardown boundary',
      expectedRecoveryScope: {
        projectId: 'provider-project',
        environmentId: 'provider-environment',
      },
    },
  ])('restores prior bindings and safely scopes $provider rollback', async ({
    provider,
    projectId,
    environmentId,
    providerResourceName,
    expectedScope,
    deleteError,
    expectedError,
    expectedRecoveryScope,
    expectedRecoveryResourceName,
  }) => {
    const projectRepo = new ProjectRepository();
    const envRepo = new EnvironmentRepository();
    const serviceRepo = new ServiceRepository();

    const project = projectRepo.create({ name: 'rollback-project', defaultPlatform: provider });
    const originalBindings = {
      provider,
      projectId: provider === 'unregistered-hosting' || environmentId === undefined
        ? projectId
        : 'old-project',
      environmentId: 'old-environment',
      services: {
        web: {
          serviceId: 'old-service',
          url: 'https://old.example.com',
        },
      },
    };
    const environment = envRepo.create({
      projectId: project.id,
      name: 'staging',
      platformBindings: originalBindings,
    });
    const service = serviceRepo.create({
      projectId: project.id,
      name: 'web',
      buildConfig: { builder: 'nixpacks' },
    });
    const deleteService = vi.fn(async () => deleteError
      ? { success: false, error: deleteError }
      : { success: true });

    const adapter: IHostingAdapter = {
      name: provider,
      capabilities: {
        supportedBuilders: ['nixpacks'],
        supportsAutoWiring: true,
        supportsHealthChecks: true,
        supportsCronSchedule: false,
        supportsReleaseCommand: true,
        supportsMultiEnvironment: true,
        managedTls: true,
        supportsAutoScaling: false,
        supportsObserve: false,
      },
      async connect() {},
      async verify() {
        return { success: true };
      },
      async ensureProject() {
        return {
          success: true,
          message: 'created',
          data: {
            created: true,
            projectId,
            environmentId,
          },
        };
      },
      async deploy() {
        return {
          serviceId: 'deploy-run-1',
          externalId: 'new-service',
          url: 'https://new.example.com',
          status: 'deploying',
          receipt: {
            success: true,
            message: 'deploy started',
            data: {
              createdService: true,
              environmentId,
              ...(providerResourceName ? { providerResourceName } : {}),
            },
          },
        };
      },
      async setEnvVars() {
        return { success: true, message: 'ok' };
      },
      async getDeployStatus() {
        return { status: 'failed' };
      },
      async deleteProject() {
        return { success: true };
      },
      deleteService,
    };

    const orchestrator = new DeployOrchestrator();
    const result = await orchestrator.execute({
      project,
      environment,
      services: [service],
      adapter,
    });

    expect(result.success).toBe(false);
    const restored = envRepo.findById(environment.id);
    expect(restored?.platformBindings).toEqual(expectedRecoveryScope
      ? {
          ...originalBindings,
          serviceCreateRecovery: {
            web: {
              provider,
              operation: 'create',
              resourceName: expectedRecoveryResourceName ?? 'web',
              providerScope: expectedRecoveryScope,
              state: 'identified',
              serviceId: 'new-service',
              returnedName: expectedRecoveryResourceName ?? 'web',
            },
          },
        }
      : originalBindings);
    if (expectedScope) {
      expect(deleteService).toHaveBeenCalledWith(
        'new-service',
        expectedScope,
        { allowMutation: true }
      );
    } else {
      expect(deleteService).not.toHaveBeenCalled();
    }
    if (expectedError) {
      expect(result.rollback?.failed).toEqual(expect.arrayContaining([
        expect.objectContaining({ error: expect.stringContaining(expectedError!) }),
      ]));
    }
  });

  it('stores provider-neutral bindings for non-Railway deploys', async () => {
    const projectRepo = new ProjectRepository();
    const envRepo = new EnvironmentRepository();
    const serviceRepo = new ServiceRepository();

    const project = projectRepo.create({ name: 'cloud-project', defaultPlatform: "fixture-hosting" });
    const environment = envRepo.create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'rail-old-project',
        environmentId: 'rail-old-env',
      },
    });
    const service = serviceRepo.create({
      projectId: project.id,
      name: 'web',
      buildConfig: { builder: 'dockerfile' },
    });

    const adapter: IHostingAdapter = {
      name: "fixture-hosting",
      capabilities: {
        supportedBuilders: ['dockerfile'],
        supportsAutoWiring: false,
        supportsHealthChecks: true,
        supportsCronSchedule: true,
        supportsReleaseCommand: false,
        supportsMultiEnvironment: false,
        managedTls: true,
        supportsAutoScaling: true,
        supportsObserve: false,
      },
      async connect() {},
      async verify() {
        return { success: true };
      },
      async ensureProject() {
        return {
          success: true,
          message: 'using gcp project',
          data: {
            projectId: 'gcp-project',
            environmentId: 'us-central1',
            providerBindings: {
              providerScope: { projectId: 'real-gcp-project', region: 'us-central1' },
            },
          },
        };
      },
      async deploy() {
        return {
          serviceId: service.id,
          externalId: 'cloudrun-web',
          url: 'https://web.example.run.app',
          status: 'deploying',
          receipt: {
            success: true,
            message: 'deploy started',
            data: {
              environmentId: 'us-central1',
            },
          },
        };
      },
      async setEnvVars() {
        return { success: true, message: 'ok' };
      },
      async getDeployStatus() {
        return { status: 'deployed', url: 'https://web.example.run.app' };
      },
    };

    const orchestrator = new DeployOrchestrator();
    const result = await orchestrator.execute({
      project,
      environment,
      services: [service],
      adapter,
    });

    expect(result.success).toBe(true);
    expect(result.urls).toEqual(['https://web.example.run.app']);
    expect(result.serviceUrls).toEqual({ web: 'https://web.example.run.app' });
    expect(result.primaryUrl).toBe('https://web.example.run.app');
    const updated = envRepo.findById(environment.id);
    expect(updated?.platformBindings).toEqual({
      provider: "fixture-hosting",
      projectId: 'gcp-project',
      environmentId: 'us-central1',
      providerScope: { projectId: 'real-gcp-project', region: 'us-central1' },
      previousHosting: {
        provider: 'fixture-imperative',
        projectId: 'rail-old-project',
        environmentId: 'rail-old-env',
        services: {},
      },
      services: {
        web: {
          serviceId: 'cloudrun-web',
          url: 'https://web.example.run.app',
          workloadKind: 'web',
        },
      },
    });
  });

  it.each([
    {
      reason: 'provider changes',
      currentProvider: 'fixture-imperative',
      currentScope: { projectId: 'real-project', region: 'us-central1' },
      nextScope: { projectId: 'real-project', region: 'us-central1' },
    },
    {
      reason: 'canonical provider scope changes',
      currentProvider: "fixture-hosting",
      currentScope: { projectId: 'real-project', region: 'us-east1' },
      nextScope: { projectId: 'real-project', region: 'us-central1' },
    },
    {
      reason: 'canonical provider project changes',
      currentProvider: "fixture-hosting",
      currentScope: { projectId: 'old-project', region: 'us-central1' },
      nextScope: { projectId: 'new-project', region: 'us-central1' },
    },
    {
      reason: 'provider omits the previously bound scope',
      currentProvider: "fixture-hosting",
      currentScope: { projectId: 'real-project', region: 'us-central1' },
      nextScope: undefined,
    },
  ])('clears stale service and environment identities when the $reason even if projectId is unchanged', async ({
    currentProvider,
    currentScope,
    nextScope,
  }) => {
    const projectRepo = new ProjectRepository();
    const envRepo = new EnvironmentRepository();
    const serviceRepo = new ServiceRepository();
    const project = projectRepo.create({ name: 'same-logical-project', defaultPlatform: "fixture-hosting" });
    const environment = envRepo.create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: currentProvider,
        projectId: 'shared-logical-project',
        environmentId: 'stale-environment',
        providerScope: currentScope,
        services: { web: { serviceId: 'stale-service' } },
      },
    });
    const service = serviceRepo.create({
      projectId: project.id,
      name: 'web',
      buildConfig: { builder: 'dockerfile' },
    });
    const deploy = vi.fn(async (_service, refreshedEnvironment: typeof environment) => {
      expect(refreshedEnvironment.platformBindings).toMatchObject({
        provider: "fixture-hosting",
        projectId: 'shared-logical-project',
        ...(nextScope ? { providerScope: nextScope } : {}),
        services: {},
        previousHosting: {
          provider: currentProvider,
          projectId: 'shared-logical-project',
          environmentId: 'stale-environment',
          providerScope: currentScope,
          services: { web: { serviceId: 'stale-service' } },
        },
      });
      expect(refreshedEnvironment.platformBindings).not.toHaveProperty('environmentId');
      if (!nextScope) expect(refreshedEnvironment.platformBindings).not.toHaveProperty('providerScope');
      return {
        serviceId: service.id,
        externalId: 'current-service',
        url: 'https://current.example.run.app',
        status: 'deployed' as const,
        receipt: { success: true, message: 'deployed' },
      };
    });
    const adapter: IHostingAdapter = {
      name: "fixture-hosting",
      capabilities: {
        supportedBuilders: ['dockerfile'], supportsAutoWiring: false, supportsHealthChecks: true,
        supportsCronSchedule: true, supportsReleaseCommand: true, supportsMultiEnvironment: false,
        managedTls: true, supportsAutoScaling: true, supportsObserve: false,
      },
      async connect() {},
      async verify() { return { success: true }; },
      async ensureProject() {
        return {
          success: true,
          message: 'using project',
          data: {
            projectId: 'shared-logical-project',
            ...(nextScope ? { providerBindings: { providerScope: nextScope } } : {}),
          },
        };
      },
      deploy,
      async setEnvVars() { return { success: true, message: 'ok' }; },
      async getDeployStatus() { return { status: 'deployed', url: 'https://current.example.run.app' }; },
    };

    const result = await new DeployOrchestrator().execute({ project, environment, services: [service], adapter });

    expect(result.success).toBe(true);
    expect(deploy).toHaveBeenCalledOnce();
    expect(envRepo.findById(environment.id)?.platformBindings).toEqual({
      provider: "fixture-hosting",
      projectId: 'shared-logical-project',
      ...(nextScope ? { providerScope: nextScope } : {}),
      services: {
        web: {
          serviceId: 'current-service',
          url: 'https://current.example.run.app',
          workloadKind: 'web',
        },
      },
      previousHosting: {
        provider: currentProvider,
        projectId: 'shared-logical-project',
        environmentId: 'stale-environment',
        providerScope: currentScope,
        services: { web: { serviceId: 'stale-service' } },
      },
    });
  });

  it('rehomes exact service-create recovery during a direct deploy scope transition', async () => {
    const projectRepo = new ProjectRepository();
    const envRepo = new EnvironmentRepository();
    const serviceRepo = new ServiceRepository();
    const oldScope = { projectId: 'gcp-project', region: 'us-east1' };
    const recovery = {
      provider: "fixture-hosting", operation: 'create' as const, resourceName: 'worker', providerScope: oldScope,
      state: 'identified' as const, serviceId: 'old-worker', returnedName: 'worker',
    };
    const project = projectRepo.create({ name: 'direct-recovery-transition', defaultPlatform: "fixture-hosting" });
    const environment = envRepo.create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: "fixture-hosting", projectId: 'logical-production', environmentId: 'us-east1',
        providerScope: oldScope, services: {}, serviceCreateRecovery: { worker: recovery },
      },
    });
    const service = serviceRepo.create({ projectId: project.id, name: 'web', buildConfig: { builder: 'dockerfile' } });
    const adapter: IHostingAdapter = {
      name: "fixture-hosting",
      capabilities: {
        supportedBuilders: ['dockerfile'], supportsAutoWiring: false, supportsHealthChecks: true,
        supportsCronSchedule: true, supportsReleaseCommand: true, supportsMultiEnvironment: false,
        managedTls: true, supportsAutoScaling: true, supportsObserve: false,
      },
      async connect() {}, async verify() { return { success: true }; },
      async ensureProject() {
        return {
          success: true, message: 'using project',
          data: {
            projectId: 'logical-production', environmentId: 'us-west1',
            providerBindings: { providerScope: { projectId: 'gcp-project', region: 'us-west1' } },
          },
        };
      },
      async deploy() {
        return {
          serviceId: service.id, externalId: 'new-web', url: 'https://new.example.run.app', status: 'deployed',
          receipt: { success: true, message: 'deployed' },
        };
      },
      async setEnvVars() { return { success: true, message: 'ok' }; },
      async getDeployStatus() { return { status: 'deployed', url: 'https://new.example.run.app' }; },
    };

    const result = await new DeployOrchestrator().execute({ project, environment, services: [service], adapter });

    expect(result.success).toBe(true);
    const updated = envRepo.findById(environment.id)?.platformBindings;
    expect(updated).not.toHaveProperty('serviceCreateRecovery');
    expect(updated).toMatchObject({
      previousHosting: {
        providerScope: oldScope,
        serviceCreateRecovery: { worker: recovery },
        services: { worker: { serviceId: 'old-worker', createRecovery: recovery } },
      },
      services: { web: { serviceId: 'new-web' } },
    });
  });

  it('skips stale service bindings during env pre-sync so deploy can repair them', async () => {
    const projectRepo = new ProjectRepository();
    const envRepo = new EnvironmentRepository();
    const serviceRepo = new ServiceRepository();

    const project = projectRepo.create({ name: 'stale-binding-project', defaultPlatform: 'fixture-imperative' });
    const environment = envRepo.create({
      projectId: project.id,
      name: 'staging',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'rail-project',
        environmentId: 'rail-staging-env',
        services: {
          web: { serviceId: 'production-only-web' },
        },
      },
    });
    const service = serviceRepo.create({
      projectId: project.id,
      name: 'web',
      buildConfig: { builder: 'nixpacks' },
    });

    const adapter: IHostingAdapter = {
      name: 'fixture-imperative',
      capabilities: {
        supportedBuilders: ['nixpacks'],
        supportsAutoWiring: true,
        supportsHealthChecks: true,
        supportsCronSchedule: false,
        supportsReleaseCommand: true,
        supportsMultiEnvironment: true,
        managedTls: true,
        supportsAutoScaling: false,
        supportsObserve: false,
      },
      async connect() {},
      async verify() {
        return { success: true };
      },
      async ensureProject() {
        return {
          success: true,
          message: 'exists',
          data: { projectId: 'rail-project', environmentId: 'rail-staging-env' },
        };
      },
      async setEnvVars() {
        return {
          success: false,
          message: 'cached service id is not in this environment',
          data: { staleBinding: true, ignoredBoundServiceId: 'production-only-web' },
        };
      },
      async deploy() {
        return {
          serviceId: service.id,
          externalId: 'web-staging-service',
          status: 'deploying',
          receipt: {
            success: true,
            message: 'deploy started',
            data: { environmentId: 'rail-staging-env', createdService: true },
          },
        };
      },
      async getDeployStatus() {
        return { status: 'deployed' };
      },
      async deleteService() {
        return { success: true };
      },
    };

    const orchestrator = new DeployOrchestrator();
    const result = await orchestrator.execute({
      project,
      environment,
      services: [service],
      adapter,
      envVars: { DATABASE_URL: '${{postgres-db-staging.DATABASE_URL}}' },
    });

    expect(result.success).toBe(true);
    expect(result.errors).toEqual([]);
    const updated = envRepo.findById(environment.id)?.platformBindings as { services?: Record<string, { serviceId?: string }> };
    expect(updated.services?.web?.serviceId).toBe('web-staging-service');
  });

  it('never promotes a failed wrong-name create id to a service binding and retains its recovery marker after rollback', async () => {
    const projectRepo = new ProjectRepository();
    const envRepo = new EnvironmentRepository();
    const serviceRepo = new ServiceRepository();
    const project = projectRepo.create({ name: 'partial-create-project', defaultPlatform: 'fixture-imperative' });
    const originalBindings = {
      provider: 'fixture-imperative',
      projectId: 'rail-project',
      environmentId: 'rail-staging',
      services: {},
    };
    const environment = envRepo.create({
      projectId: project.id,
      name: 'staging',
      platformBindings: originalBindings,
    });
    const service = serviceRepo.create({
      projectId: project.id,
      name: 'web',
      buildConfig: { builder: 'nixpacks' },
    });
    const deleteService = vi.fn(async () => ({ success: true }));
    const recovery = {
      provider: 'fixture-imperative',
      operation: 'create' as const,
      resourceName: 'web-staging',
      providerScope: { projectId: 'rail-project', environmentId: 'rail-staging' },
      state: 'mismatched' as const,
      serviceId: 'svc-wrong',
      returnedName: 'not-web-staging',
    };
    const adapter: IHostingAdapter = {
      name: 'fixture-imperative',
      capabilities: {
        supportedBuilders: ['nixpacks'], supportsAutoWiring: true, supportsHealthChecks: true,
        supportsCronSchedule: false, supportsReleaseCommand: true, supportsMultiEnvironment: true,
        managedTls: true, supportsAutoScaling: false, supportsObserve: false,
      },
      async connect() {},
      async verify() { return { success: true }; },
      async ensureProject() {
        return { success: true, message: 'exists', data: { projectId: 'rail-project', environmentId: 'rail-staging' } };
      },
      async deploy() {
        return {
          serviceId: service.id,
          externalId: 'svc-wrong',
          status: 'failed',
          receipt: {
            success: false,
            message: 'wrong identity',
            error: 'returned service name did not match',
            data: {
              phase: 'serviceCreate', environmentId: 'rail-staging', mutationAttempted: true,
              serviceCreateRecovery: recovery,
            },
          },
        };
      },
      async setEnvVars() { return { success: true, message: 'ok' }; },
      deleteService,
    };

    const result = await new DeployOrchestrator().execute({ project, environment, services: [service], adapter });

    expect(result.success).toBe(false);
    expect(deleteService).not.toHaveBeenCalled();
    expect(envRepo.findById(environment.id)?.platformBindings).toEqual({
      ...originalBindings,
      serviceCreateRecovery: { web: recovery },
    });
    expect((result.run.receipts.find((receipt) => receipt.step === 'deploy_web')?.result as Record<string, unknown>)).toMatchObject({
      externalId: 'svc-wrong',
      serviceCreateRecovery: recovery,
    });
  });

  it('derives a conservative durable blocker when a malformed successful deploy has no id', async () => {
    const projectRepo = new ProjectRepository();
    const envRepo = new EnvironmentRepository();
    const serviceRepo = new ServiceRepository();
    const project = projectRepo.create({ name: 'malformed-success-project', defaultPlatform: 'fixture-imperative' });
    const environment = envRepo.create({
      projectId: project.id,
      name: 'staging',
      platformBindings: {
        provider: 'fixture-imperative', projectId: 'rail-project', environmentId: 'rail-staging', services: {},
      },
    });
    const service = serviceRepo.create({
      projectId: project.id, name: 'web', buildConfig: { builder: 'nixpacks' },
    });
    const deploy = vi.fn(async () => ({
      serviceId: service.id,
      status: 'deploying' as const,
      receipt: { success: true, message: 'created but malformed response', data: { environmentId: 'rail-staging' } },
    }));
    const adapter: IHostingAdapter = {
      name: 'fixture-imperative',
      capabilities: {
        supportedBuilders: ['nixpacks'], supportsAutoWiring: true, supportsHealthChecks: true,
        supportsCronSchedule: false, supportsReleaseCommand: true, supportsMultiEnvironment: true,
        managedTls: true, supportsAutoScaling: false, supportsObserve: false,
      },
      async connect() {},
      async verify() { return { success: true }; },
      async ensureProject() {
        return { success: true, message: 'exists', data: { projectId: 'rail-project', environmentId: 'rail-staging' } };
      },
      deploy,
      async setEnvVars() { return { success: true, message: 'ok' }; },
    };

    const result = await new DeployOrchestrator().execute({ project, environment, services: [service], adapter });

    expect(result.success).toBe(false);
    expect(envRepo.findById(environment.id)?.platformBindings).toMatchObject({
      services: {},
      serviceCreateRecovery: {
        web: {
          provider: 'fixture-imperative',
          operation: 'create',
          resourceName: 'web',
          providerScope: { projectId: 'rail-project', environmentId: 'rail-staging' },
          state: 'unresolved',
        },
      },
    });
  });
});

describe('DeployOrchestrator run plan secrecy', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hypervibe-deploy-plan-'));
    SqliteAdapter.resetInstance();
    initializeDatabase(path.join(tempDir, 'hypervibe.db'));
  });

  afterEach(() => {
    SqliteAdapter.resetInstance();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('never persists env var values in the run plan — key names only', () => {
    const projectRepo = new ProjectRepository();
    const envRepo = new EnvironmentRepository();
    const serviceRepo = new ServiceRepository();

    const project = projectRepo.create({ name: 'plan-secrecy-project', defaultPlatform: 'fixture-imperative' });
    const environment = envRepo.create({ projectId: project.id, name: 'staging' });
    const service = serviceRepo.create({ projectId: project.id, name: 'web', buildConfig: {}, envVarSpec: {} });

    const orchestrator = new DeployOrchestrator();
    const plan = orchestrator.buildPlan({
      project,
      environment,
      services: [service],
      envVars: {
        DATABASE_URL: 'postgres://user:sup3rsecret@host:5432/app',
        SENDGRID_API_KEY: 'SG.very-secret-value',
      },
      adapter: { name: 'fixture-imperative' } as unknown as IHostingAdapter,
    });

    const serialized = JSON.stringify(plan);
    expect(serialized).not.toContain('sup3rsecret');
    expect(serialized).not.toContain('SG.very-secret-value');

    const setEnvStep = plan.steps.find((step) => step.action === 'setEnvVars')!;
    expect(setEnvStep.params).toEqual({ envVarKeys: ['DATABASE_URL', 'SENDGRID_API_KEY'] });
  });

  it('records deployment deferral and omits misleading health checks', () => {
    const projectRepo = new ProjectRepository();
    const envRepo = new EnvironmentRepository();
    const serviceRepo = new ServiceRepository();

    const project = projectRepo.create({ name: 'deferred-plan-project', defaultPlatform: 'fixture-imperative' });
    const environment = envRepo.create({ projectId: project.id, name: 'staging' });
    const service = serviceRepo.create({ projectId: project.id, name: 'web', buildConfig: {}, envVarSpec: {} });

    const plan = new DeployOrchestrator().buildPlan({
      project,
      environment,
      services: [service],
      deferProviderDeployment: true,
      adapter: { name: 'fixture-imperative' } as unknown as IHostingAdapter,
    });

    expect(plan.steps.some((step) => step.action === 'verifyHealth')).toBe(false);
    expect(plan.metadata).toMatchObject({ deploymentDeferralRequested: true });
  });
});
