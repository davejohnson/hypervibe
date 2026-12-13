import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { initializeDatabase, SqliteAdapter } from '../../../adapters/db/sqlite.adapter.js';
import { ProjectRepository } from '../../../adapters/db/repositories/project.repository.js';
import { EnvironmentRepository } from '../../../adapters/db/repositories/environment.repository.js';
import { ServiceRepository } from '../../../adapters/db/repositories/service.repository.js';
import {
  classifyDeploymentStatus,
  collectProjectDeploymentHealth,
  joinUrl,
  normalizeBaseUrl,
  resolveHealthService,
  resolveServiceBaseUrl,
  runHttpCheck,
} from '../health.service.js';
import { createCommandContext } from '../../../application/context.js';
import { adapterFactory } from '../adapter.factory.js';
import '../../../application/providers.js';
import { ConnectionRepository } from '../../../adapters/db/repositories/connection.repository.js';
import { getSecretStore } from '../../../adapters/secrets/secret-store.js';
import { CloudRunAdapter } from '../../../adapters/providers/gcp/cloudrun.adapter.js';

const DEFAULT_CHECK = {
  method: 'GET' as const,
  timeoutMs: 20000,
  followRedirects: false,
  expectedStatusMin: 200,
  expectedStatusMax: 399,
  bodyPreviewBytes: 2048,
};

describe('health.service', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hypervibe-health-service-'));
    SqliteAdapter.resetInstance();
    initializeDatabase(path.join(tempDir, 'hypervibe.db'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    SqliteAdapter.resetInstance();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('observes an existing cloud deployment while resource provisioning is unavailable', async () => {
    const project = new ProjectRepository().create({ name: 'cloud-health', defaultPlatform: 'cloudrun' });
    const environment = new EnvironmentRepository().create({ projectId: project.id, name: 'production', platformBindings: {
      provider: 'cloudrun', projectId: 'cloud-project', environmentId: 'us-central1', services: { web: { serviceId: 'bound-web' } },
    } });
    const connections = new ConnectionRepository();
    const connection = connections.create({ provider: 'cloudrun', credentialsEncrypted: getSecretStore().encryptObject({
      projectId: 'cloud-project', credentials: JSON.stringify({ client_email: 'synthetic@example.invalid', private_key: 'synthetic-key' }),
    }) });
    connections.updateStatus(connection.id, 'verified');
    const observe = vi.spyOn(CloudRunAdapter.prototype, 'getDeployStatus').mockResolvedValue({ status: 'ready' });
    const provisioning = await adapterFactory.getHostingAdapterByName('cloudrun', project);
    expect(provisioning.success).toBe(false);

    const result = await collectProjectDeploymentHealth({ project, environments: [environment], desiredServiceNamesByEnvironment: { production: ['web'] } });
    expect(result.state).toBe('healthy');
    expect(observe).toHaveBeenCalledWith(environment, 'bound-web');
  });

  function createCloudRunProject(url = 'https://web.example.run.app') {
    const projectRepo = new ProjectRepository();
    const envRepo = new EnvironmentRepository();
    const serviceRepo = new ServiceRepository();

    const project = projectRepo.create({
      name: 'health-project',
      defaultPlatform: 'cloudrun',
    });
    envRepo.create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: 'cloudrun',
        projectId: 'gcp-project',
        environmentId: 'us-central1',
        services: {
          web: {
            serviceId: 'health-project-production-web',
            url,
          },
        },
      },
    });
    serviceRepo.create({
      projectId: project.id,
      name: 'web',
      buildConfig: {
        workloadKind: 'web',
        startCommand: 'npm start',
        healthCheckPath: '/api/health',
      },
      envVarSpec: {},
    });
    return project;
  }

  it('checks the stored service health path and root route', async () => {
    const project = createCloudRunProject();
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://web.example.run.app/api/health') {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === 'https://web.example.run.app/') {
        return new Response('', {
          status: 302,
          headers: { location: '/login', 'set-cookie': 'sid=secret; HttpOnly; Secure; SameSite=Lax' },
        });
      }
      throw new Error(`Unexpected health check request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const environment = createCommandContext().resolveEnvironmentOrThrow(project, 'production');
    expect(environment).not.toBeNull();
    const service = resolveHealthService(project.id, 'web');
    expect(service).not.toBeNull();

    const baseUrl = resolveServiceBaseUrl(environment!, service!.name);
    expect(baseUrl).toBe('https://web.example.run.app');

    const healthPath = service!.buildConfig.healthCheckPath ?? '/';
    const checks = await Promise.all([
      runHttpCheck({ ...DEFAULT_CHECK, name: 'health', url: joinUrl(baseUrl!, healthPath) }),
      runHttpCheck({ ...DEFAULT_CHECK, name: 'root', url: joinUrl(baseUrl!, '/') }),
    ]);

    expect(checks).toHaveLength(2);
    expect(checks[0]).toMatchObject({
      name: 'health',
      url: 'https://web.example.run.app/api/health',
      ok: true,
      status: 200,
      json: { ok: true },
    });
    expect(checks[1]).toMatchObject({
      name: 'root',
      url: 'https://web.example.run.app/',
      ok: true,
      status: 302,
    });
    expect(checks[1].setCookie?.headers).toEqual([
      'sid=***; HttpOnly; Secure; SameSite=Lax',
    ]);
  });

  it('checks an explicit URL without requiring a project', async () => {
    const fetchMock = vi.fn(async () => new Response('ok', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const check = await runHttpCheck({
      ...DEFAULT_CHECK,
      name: 'health',
      url: 'https://example.com/api/health?ready=true',
    });

    expect(check).toMatchObject({
      name: 'health',
      url: 'https://example.com/api/health?ready=true',
      ok: true,
      status: 200,
      bodyPreview: 'ok',
    });
    expect(fetchMock).toHaveBeenCalledWith('https://example.com/api/health?ready=true', expect.any(Object));
  });

  it('returns no base URL when no service URL is stored', () => {
    const project = createCloudRunProject('');

    const environment = createCommandContext().resolveEnvironmentOrThrow(project);
    expect(environment?.name).toBe('production');
    const service = resolveHealthService(project.id);
    expect(service?.name).toBe('web');

    expect(resolveServiceBaseUrl(environment!, service!.name)).toBeNull();
  });

  it('uses a declared domain when a provider URL binding is unavailable', () => {
    const project = createCloudRunProject('');
    const environment = createCommandContext().resolveEnvironmentOrThrow(project);
    const service = resolveHealthService(project.id);

    expect(resolveServiceBaseUrl(
      environment!,
      service!.name,
      'app.example.com'
    )).toBe('https://app.example.com');
  });

  it('normalizes hosts and joins paths', () => {
    expect(normalizeBaseUrl('web.example.run.app/')).toBe('https://web.example.run.app');
    expect(joinUrl('https://web.example.run.app', 'api/health')).toBe('https://web.example.run.app/api/health');
  });

  it('classifies provider deployment statuses without treating pending or absent as healthy', () => {
    expect(classifyDeploymentStatus('SUCCESS')).toBe('healthy');
    expect(classifyDeploymentStatus('deployed')).toBe('healthy');
    expect(classifyDeploymentStatus('CRASHED')).toBe('failed');
    expect(classifyDeploymentStatus('update_failed')).toBe('failed');
    expect(classifyDeploymentStatus('deploying')).toBe('unknown');
    expect(classifyDeploymentStatus('absent')).toBe('unknown');
  });

  it('surfaces failed deployments across providers and environments', async () => {
    const project = new ProjectRepository().create({
      name: 'cross-environment-health',
      defaultPlatform: 'railway',
    });
    const environments = [
      new EnvironmentRepository().create({
        projectId: project.id,
        name: 'production',
        platformBindings: {
          provider: 'railway',
          services: {
            web: { serviceId: 'production-web' },
            worker: { serviceId: 'production-worker' },
          },
        },
      }),
      new EnvironmentRepository().create({
        projectId: project.id,
        name: 'staging',
        platformBindings: {
          provider: 'fixture-hosting',
          services: { web: { serviceId: 'staging-web' } },
        },
      }),
    ];
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockImplementation(async (provider) => ({
      success: true,
      adapter: {
        name: provider,
        getDeployStatus: async (_environment: unknown, serviceId: string) => ({
          status: serviceId === 'production-web'
            ? 'CRASHED'
            : serviceId === 'production-worker'
              ? 'FAILED'
              : 'deployed',
        }),
      } as never,
    }));

    const result = await collectProjectDeploymentHealth({
      project,
      environments,
      desiredServiceNamesByEnvironment: {
        production: ['web', 'worker'],
        staging: ['web'],
      },
    });

    expect(result.state).toBe('failed');
    expect(result.failures).toEqual([
      { environment: 'production', provider: 'railway', service: 'web', status: 'CRASHED' },
      { environment: 'production', provider: 'railway', service: 'worker', status: 'FAILED' },
    ]);
    expect(result.environments).toContainEqual(expect.objectContaining({
      environment: 'staging',
      provider: 'fixture-hosting',
      state: 'healthy',
    }));
    expect(adapterFactory.getProviderAdapter).toHaveBeenCalledWith('railway', project, undefined, { environment: environments[0] });
    expect(adapterFactory.getProviderAdapter).toHaveBeenCalledWith('fixture-hosting', project, undefined, { environment: environments[1] });
  });

  it('checks only services in current desired state when bindings contain a renamed service', async () => {
    const project = new ProjectRepository().create({
      name: 'stale-service-binding-health',
      defaultPlatform: 'railway',
    });
    const environment = new EnvironmentRepository().create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: 'railway',
        services: {
          web: { serviceId: 'production-web' },
          cron: { serviceId: 'production-cron' },
          worker: { serviceId: 'production-worker' },
          'events-worker': { serviceId: 'production-events-worker' },
        },
      },
    });
    const getDeployStatus = vi.fn(async (_environment: unknown, serviceId: string) => ({
      status: serviceId === 'production-events-worker' ? 'unknown' : 'deployed',
    }));
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({
      success: true,
      adapter: { name: 'railway', getDeployStatus } as never,
    });

    const result = await collectProjectDeploymentHealth({
      project,
      environments: [environment],
      desiredServiceNamesByEnvironment: {
        production: ['web', 'cron', 'worker'],
      },
    });

    expect(result.state).toBe('healthy');
    expect(result.environments[0]?.services.map((service) => service.service)).toEqual([
      'cron',
      'web',
      'worker',
    ]);
    expect(getDeployStatus).not.toHaveBeenCalledWith(environment, 'production-events-worker');
  });

  it('preserves the provider reason for an unknown deployment observation', async () => {
    const project = new ProjectRepository().create({
      name: 'failed-deployment-observation',
      defaultPlatform: 'railway',
    });
    const environment = new EnvironmentRepository().create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: 'railway',
        services: { web: { serviceId: 'production-web' } },
      },
    });
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({
      success: true,
      adapter: {
        name: 'railway',
        getDeployStatus: async () => ({
          status: 'unknown',
          reason: 'Railway deployment observation failed: permission denied',
        }),
      } as never,
    });

    const result = await collectProjectDeploymentHealth({
      project,
      environments: [environment],
      desiredServiceNamesByEnvironment: { production: ['web'] },
    });

    expect(result.environments[0]).toMatchObject({
      state: 'unknown',
      reason: 'web: Railway deployment observation failed: permission denied',
      services: [{
        service: 'web',
        state: 'unknown',
        status: 'unknown',
        reason: 'Railway deployment observation failed: permission denied',
      }],
    });
  });

  it('preserves unknown deployment state when a provider cannot be observed', async () => {
    const project = new ProjectRepository().create({
      name: 'unknown-deployment-health',
      defaultPlatform: 'fixture-hosting',
    });
    const environment = new EnvironmentRepository().create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: 'fixture-hosting',
        services: { web: { serviceId: 'fixture-hosting-web' } },
      },
    });
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({
      success: false,
      error: 'permission denied',
    });

    const result = await collectProjectDeploymentHealth({
      project,
      environments: [environment],
      desiredServiceNamesByEnvironment: { production: ['web'] },
    });

    expect(result).toMatchObject({
      state: 'unknown',
      failures: [],
      environments: [{
        environment: 'production',
        provider: 'fixture-hosting',
        state: 'unknown',
        reason: expect.stringContaining('permission denied'),
      }],
    });
  });

  it('observes Cloud Run web, workerPoolName, and jobName bindings as healthy', async () => {
    const project = new ProjectRepository().create({
      name: 'cloudrun-all-workloads-health',
      defaultPlatform: 'cloudrun',
    });
    const environment = new EnvironmentRepository().create({
      projectId: project.id,
      name: 'staging-gcp',
      platformBindings: {
        provider: 'cloudrun',
        projectId: 'lspc-staging',
        environmentId: 'northamerica-northeast2',
        services: {
          web: { serviceId: 'web-2de83abc59' },
          worker: { workerPoolName: 'worker-2de83abc59' },
          cron: { jobName: 'cron-2de83abc59' },
        },
      },
    });
    const observedIds: string[] = [];
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({
      success: true,
      adapter: {
        name: 'cloudrun',
        getDeployStatus: async (_environment: unknown, serviceId: string) => {
          observedIds.push(serviceId);
          return { status: 'deployed' };
        },
      } as never,
    });

    const result = await collectProjectDeploymentHealth({
      project,
      environments: [environment],
      desiredServiceNamesByEnvironment: { 'staging-gcp': ['web', 'worker', 'cron'] },
    });

    expect(observedIds).toEqual(['cron-2de83abc59', 'web-2de83abc59', 'worker-2de83abc59']);
    expect(result).toMatchObject({
      state: 'healthy',
      failures: [],
      environments: [{
        environment: 'staging-gcp',
        provider: 'cloudrun',
        state: 'healthy',
      }],
    });
  });
});
