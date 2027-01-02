import '../../application/providers.js';
import { providerRegistry } from '../../domain/registry/provider.registry.js';
import { afterAll, beforeAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerImperativeFixtureProvider, unregisterImperativeFixtureProvider } from '../../test/imperative-fixture-provider.js';
import { parseToolEnvelope } from './tool-result.js';
import { createRequire } from 'node:module';
import { releaseEvidenceValidationRuntime } from '../../domain/services/github-ops.service.js';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { gunzipSync } from 'node:zlib';
import path from 'path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createServer } from '../../server.js';
import { createMcpCommandRegistrar } from '../../interfaces/mcp/adapter.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import '../../adapters/providers/gcp/cloudrun.adapter.js';
import '../../adapters/providers/gcp/cloudsql.adapter.js';
import { ProjectRepository } from '../../adapters/db/repositories/project.repository.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { runWithWorkspaceDirectories } from '../../lib/workspace-context.js';
import * as repoSpecFiles from '../../domain/spec/repo-spec-file.js';
import { EnvironmentRepository } from '../../adapters/db/repositories/environment.repository.js';
import { ServiceRepository } from '../../adapters/db/repositories/service.repository.js';
import { ComponentRepository } from '../../adapters/db/repositories/component.repository.js';
import { RunRepository } from '../../adapters/db/repositories/run.repository.js';
import { adapterFactory } from '../../domain/services/adapter.factory.js';
import type { IHostingAdapter } from '../../domain/ports/hosting.port.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import { ConnectionRepository } from '../../adapters/db/repositories/connection.repository.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import { CLOUD_PREPARE_PROFILES } from '../../domain/services/cloud-prepare.js';
import { GitHubAdapter } from '../../adapters/providers/github/github.adapter.js';
import {
  buildBranchDeployWorkflow,
  resolveBranchDeployTargets,
} from '../../domain/services/github-ops.service.js';
import {
  githubActionsWorkflowInputHash,
  workflowFilesContentHash,
} from '../../domain/services/ci-deploy.service.js';
import { CommandRegistry } from '../../application/commands.js';
import { parseCliInvocation } from '../../interfaces/cli/parser.js';
import { createToolContext } from '../../application/context.js';
import { registerHvDeployTools } from '../hv-deploy.tools.js';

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
    orchestration: { environment: { separateResource: false } },
  },
  factory: () => ({}),
  inspection: providerRegistry.get('cloudrun')!.inspection,
});

const fixtureDatabase = providerRegistry.get('cloudsql')!;
providerRegistry.register({
  ...fixtureDatabase,
  metadata: { ...fixtureDatabase.metadata, name: 'fixture-database', displayName: 'Fixture database',
    lifecycle: { databaseEngines: ['postgres'], databaseConnectivity: { compatibleHostingProviders: ['fixture-hosting'] } },
    maturity: { lifecycle: { database: { status: 'ready-for-live' } } },
  },
});


let tempDir: string;

beforeEach(() => {
  SqliteAdapter.resetInstance();
  tempDir = mkdtempSync(path.join(tmpdir(), 'hypervibe-hv-deploy-'));
  SqliteAdapter.getInstance(path.join(tempDir, 'test.db')).migrate();
  vi.spyOn(GitHubAdapter.prototype, 'getRepository').mockResolvedValue({ default_branch: 'main' });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  SqliteAdapter.resetInstance();
  rmSync(tempDir, { recursive: true, force: true });
});

function seedVerifiedConnection(provider: string): void {
  const repo = new ConnectionRepository();
  const connection = repo.create({
    provider,
    credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'test-token' }),
  });
  repo.updateStatus(connection.id, 'verified');
}

function seedManagedCiRollbackProject(name: string, branch = 'main', environmentName = 'production') {
  const project = new ProjectRepository().create({
    name,
    defaultPlatform: 'fixture-imperative',
    gitRemoteUrl: `https://github.com/davejohnson/${name}`,
    policies: { protectedEnvironments: ['production'] },
  });
  const environment = new EnvironmentRepository().create({
    projectId: project.id,
    name: environmentName,
    platformBindings: {
      provider: 'fixture-imperative',
      projectId: 'rail-project',
      environmentId: `rail-${environmentName}`,
      services: { web: { serviceId: 'rail-web' } },
    },
  });
  new ServiceRepository().create({ projectId: project.id, name: 'web', buildConfig: {}, envVarSpec: {} });
  new SpecStore().replace(project, {
    version: 1,
    project: project.name,
    gitRemoteUrl: project.gitRemoteUrl,
    environments: {
      [environmentName]: {
        hosting: { provider: 'fixture-imperative' },
        services: { web: { workloadKind: 'web' } },
        deploy: { strategy: 'branch', trigger: 'ci', branch, autoDeploy: false },
      },
    },
  });
  seedVerifiedConnection('github');
  const resolved = resolveBranchDeployTargets(project);
  const target = resolved.targets.find((candidate) => candidate.environmentName === environmentName)!;
  const workflow = buildBranchDeployWorkflow('fixture-imperative', target, resolved.migrationFor(target));
  const inputHash = githubActionsWorkflowInputHash({
    provider: 'fixture-imperative',
    target,
    migration: resolved.migrationFor(target),
  });
  const workflowRefSha = 'f'.repeat(40);
  const getRef = vi.spyOn(GitHubAdapter.prototype, 'getRef').mockResolvedValue({
    ref: `refs/heads/${branch}`,
    object: { type: 'commit', sha: workflowRefSha },
  });
  vi.spyOn(GitHubAdapter.prototype, 'getWorkflowRun').mockImplementation(async (_owner, _repo, id) => ({
    ...workflowRun(id, 'completed', 'success', '2026-07-20T00:00:00Z'), head_branch: branch, path: workflow.path,
    run_attempt: 1, repository: {id: 1, full_name: 'davejohnson/' + project.name}, head_repository: {id: 1, full_name: 'davejohnson/' + project.name},
  }));
  return { project, environment, workflow, inputHash, workflowRefSha, getRef };
}

function workflowRun(
  id: number,
  status: string,
  conclusion: string | null,
  createdAt: string
) {
  return {
    id,
    name: 'Deploy Railway (production)',
    run_attempt: 1,
    status,
    conclusion,
    created_at: createdAt,
    updated_at: createdAt,
    head_sha: 'f'.repeat(40),
    head_branch: 'main',
    event: 'workflow_dispatch',
    html_url: `https://github.com/davejohnson/app/actions/runs/${id}`,
  };
}

function releaseArtifact(runId: number, sha: string, artifactId = runId * 10) {
  return {
    id: artifactId,
    name: `hypervibe-server-release-v4-production-${sha}`,
    expired: false,
    created_at: `2026-07-${String(runId).padStart(2, '0')}T00:05:00Z`,
    updated_at: `2026-07-${String(runId).padStart(2, '0')}T00:05:00Z`,
    workflow_run: {
      id: runId,
      repository_id: 1,
      head_repository_id: 1,
      head_branch: 'main',
      head_sha: 'f'.repeat(40),
    },
  };
}

function mockPreviousSuccessfulRelease(
  workflow: ReturnType<typeof buildBranchDeployWorkflow>,
  currentSha: string,
  previousSha: string
) {
  vi.spyOn(GitHubAdapter.prototype, 'listWorkflows').mockResolvedValue({
    total_count: 1,
    workflows: [{
      id: 7,
      name: workflow.templateName,
      path: workflow.path,
      state: 'active',
      created_at: '2026-07-01T00:00:00Z',
      updated_at: '2026-07-01T00:00:00Z',
    }],
  });
  vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRuns').mockResolvedValue({
    total_count: 2,
    workflow_runs: [
      workflowRun(20, 'completed', 'success', '2026-07-20T00:00:00Z'),
      workflowRun(10, 'completed', 'success', '2026-07-10T00:00:00Z'),
    ],
  });
  vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRunArtifacts').mockImplementation(async (_owner, _repo, runId) => ({
    total_count: 1,
    artifacts: [runId === 20 ? releaseArtifact(20, currentSha) : releaseArtifact(10, previousSha)],
  }));
  vi.spyOn(GitHubAdapter.prototype, 'getEnvironmentVariable').mockRejectedValue(new Error('No applied hash mocked in rollback fixture'));
  return vi.spyOn(GitHubAdapter.prototype, 'triggerWorkflow').mockResolvedValue();
}

function mockRollbackPreview() {
  const seeded = seedManagedCiRollbackProject('rollback-preview-app');
  const { project, workflow } = seeded;
  const sha = 'b'.repeat(40);
  const source = new SpecStore().get(project)!.spec;
  const target = resolveBranchDeployTargets(project).targets[0];
  const validator = { exports: {} as any };
  new Function('require', 'module', 'exports', releaseEvidenceValidationRuntime())(createRequire(import.meta.url), validator, validator.exports);
  const evidence = {
    version: 4, provider: 'fixture-imperative', environment: 'production',
    source: { repository: `davejohnson/${project.name}`, sha },
    target: { ...target.releaseTarget!, resources: target.releaseTarget!.resources.map(resource => ({ ...resource, imageUri: `ghcr.io/davejohnson/app@sha256:${'d'.repeat(64)}` })) },
    programFingerprint: target.programFingerprint,
    deploymentContractFingerprint: validator.exports.deploymentContractFingerprint(source, 'production'),
    verifiedAt: '2026-07-20T00:05:00Z',
  };
  vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockImplementation(async (_owner, _repo, name) => {
    if (name === '.hypervibe/spec.json') return JSON.stringify(source);
    if (name === '.hypervibe/bindings.json') return null;
    return workflow.content;
  });
  const trigger = mockPreviousSuccessfulRelease(workflow, sha, 'a'.repeat(40));
  vi.spyOn(GitHubAdapter.prototype, 'getWorkflowRun').mockResolvedValue({
    ...workflowRun(20, 'completed', 'success', '2026-07-20T00:00:00Z'),
    path: workflow.path, run_attempt: 1, repository: { id: 1, full_name: `davejohnson/${project.name}` }, head_repository: { id: 1, full_name: `davejohnson/${project.name}` },
  });
  vi.spyOn(GitHubAdapter.prototype, 'readArtifactFiles').mockResolvedValue({ 'hypervibe-server-release.json': JSON.stringify(evidence) });
  return { ...seeded, trigger, sha, evidence,
    inputs: { project: project.name, env: 'production', action: 'preview', toSha: sha, sourceWorkflowRunId: '20', sourceArtifactId: '200' } };
}

async function makeClient(latestVersion?: () => Promise<string>) {
  const server = latestVersion ? createServer({ latestVersion }) : new McpServer({ name: 'hv-deploy-test', version: '1.0.0' });
  if (!latestVersion) registerHvDeployTools(createMcpCommandRegistrar(server), createToolContext());
  const client = new Client({ name: 'hv-deploy-test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    async call(name: string, args: Record<string, unknown> = {}) {
      const result = await client.callTool({ name, arguments: args });
      return parseToolEnvelope(result) as Record<string, any>;
    },
    async close() {
      await client.close();
      await server.close();
    },
  };
}

describe('hv_deploy', () => {
  it('returns a structured error for unknown projects', async () => {
    const t = await makeClient();
    const result = await t.call('hv_deploy', { project: 'nope' });
    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('NOT_FOUND');
    expect(result.hint).toContain('hv_spec');
    expect(result.error.details.requestedProject).toBe('nope');
    expect(result.agentInstruction.action).toBe('continue');
    await t.close();
  });

  it('confirm-gates deploys to protected environments', async () => {
    const project = new ProjectRepository().create({
      name: 'gate-app',
      policies: { protectedEnvironments: ['production'] },
    });
    new EnvironmentRepository().create({ projectId: project.id, name: 'production' });
    new SpecStore().replace(project, {
      version: 1,
      project: project.name,
      environments: {
        production: { hosting: { provider: 'fixture-imperative' }, services: { web: {} } },
      },
    });

    const t = await makeClient();
    const result = await t.call('hv_deploy', { project: 'gate-app', env: 'production' });
    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('CONFIRM_REQUIRED');
    await t.close();
  });

  it('requires a spec: deploys are plan-gated', async () => {
    const project = new ProjectRepository().create({ name: 'specless-app' });
    new EnvironmentRepository().create({ projectId: project.id, name: 'staging' });

    const t = await makeClient();
    const result = await t.call('hv_deploy', { project: 'specless-app', env: 'staging' });
    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('NOT_FOUND');
    expect(result.hint).toContain('hv_spec');
    await t.close();
  });

  it.each([['fixture-imperative', 'production'], ['fixture-imperative', 'staging']])('routes %s %s deploy guidance through the reviewed branch default', async (provider, environmentName) => {
    const project = new ProjectRepository().create({
      name: 'rail-ci-app',
      defaultPlatform: provider,
      gitRemoteUrl: 'https://github.com/davejohnson/rail-ci-app',
    });
    new EnvironmentRepository().create({ projectId: project.id, name: environmentName });
    new ServiceRepository().create({ projectId: project.id, name: 'web', buildConfig: {}, envVarSpec: {} });
    new SpecStore().replace(project, {
      version: 1,
      project: project.name,
      gitRemoteUrl: project.gitRemoteUrl,
      environments: {
        [environmentName]: {
          hosting: { provider },
          services: { web: { workloadKind: 'web' } },
          deploy: { strategy: 'branch', trigger: 'ci' },
        },
      },
    });
    const adapterSpy = vi.spyOn(adapterFactory, 'getHostingAdapter');

    const t = await makeClient();
    const result = await t.call('hv_deploy', { project: 'rail-ci-app', env: environmentName });

    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('VALIDATION');
    expect(result.error.message).toContain('does not build or push the image');
    expect(result.hint).toContain('hv_ci_trigger');
    expect(result.hint).toContain(`deploy-${provider}-${environmentName}.yml`);
    expect(result.hint).toContain('ref="main"');
    expect(result.hint).toContain('Never dispatch or monitor this workflow with gh');
    expect(adapterSpy).not.toHaveBeenCalled();
    await t.close();
  });

  it('reconciles manual-mode native sources without implicitly deploying application code', async () => {
    const project = new ProjectRepository().create({
      name: 'manual-source-deploy-app',
      defaultPlatform: 'fixture-imperative',
    });
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'rail-project',
        environmentId: 'rail-production',
        services: {
          web: {
            serviceId: 'rail-web',
            source: { repo: 'dave/billforge', branch: 'main' },
          },
        },
      },
    });
    new ServiceRepository().create({
      projectId: project.id,
      name: 'web',
      buildConfig: { workloadKind: 'web' },
      envVarSpec: {},
    });
    new SpecStore().replace(project, {
      version: 1,
      project: project.name,
      environments: {
        production: {
          hosting: { provider: 'fixture-imperative' },
          services: { web: { workloadKind: 'web' } },
          deploy: { strategy: 'manual' },
        },
      },
    });
    seedVerifiedConnection('fixture-imperative');

    const observed = {
      provider: 'fixture-imperative',
      observedAt: new Date().toISOString(),
      projectExists: true,
      projectId: 'rail-project',
      environmentId: 'rail-production',
      services: [{
        name: 'web',
        externalId: 'rail-web',
        workloadKind: 'web' as const,
        customDomains: [],
        config: {},
        source: { repo: 'dave/billforge', branch: 'main' },
        sourceState: 'connected' as const,
        envVarKeys: [],
        envVarHashes: {},
        status: 'running' as const,
      }],
      databases: [],
      completeness: {
        project: 'complete' as const,
        environment: 'complete' as const,
        services: 'complete' as const,
        databases: 'complete' as const,
        storage: 'complete' as const,
      },
      partial: false,
      warnings: [],
    };
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({
      success: true,
      adapter: {
        name: 'fixture-imperative',
        capabilities: { supportsObserve: true },
        observe: async () => observed,
      } as never,
    });
    const disconnectDeploySource = vi.fn(async () => ({
      success: true,
      message: 'disconnected',
      data: { serviceId: 'rail-web' },
    }));
    vi.spyOn(adapterFactory, 'getHostingAdapterByName').mockResolvedValue({
      success: true,
      adapter: {
        name: 'fixture-imperative',
        disconnectDeploySource,
      } as never,
    });
    const deploy = vi.fn();
    vi.spyOn(adapterFactory, 'getHostingAdapter').mockResolvedValue({
      success: true,
      adapter: { name: 'fixture-imperative', deploy } as never,
    });

    const t = await makeClient();
    const result = await t.call('hv_deploy', {
      project: project.name,
      env: 'production',
    });

    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({
      status: 'pending',
      environment: 'production',
      message: expect.stringContaining('application deployment has not started'),
    });
    expect(result.data.receipts).toContainEqual(expect.objectContaining({
      actionId: 'service:web:deploy-source',
      status: 'succeeded',
    }));
    expect(disconnectDeploySource).toHaveBeenCalledWith({
      serviceId: 'rail-web', projectId: 'rail-project', environmentId: 'rail-production',
    });
    expect(deploy).not.toHaveBeenCalled();
    expect(result.next).toEqual(['hv_deploy']);
    await t.close();
  });

  it('fails when provider status is deployed but the configured web health endpoint is not serving', async () => {
    const project = new ProjectRepository().create({ name: 'rail-health-app', defaultPlatform: 'fixture-imperative' });
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'staging',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'rail-project',
        environmentId: 'rail-env',
        services: { web: { serviceId: 'rail-web' } },
      },
    });
    new ServiceRepository().create({
      projectId: project.id,
      name: 'web',
      buildConfig: { workloadKind: 'web', healthCheckPath: '/health' },
      envVarSpec: {},
    });
    new SpecStore().replace(project, {
      version: 1,
      project: project.name,
      environments: {
        staging: {
          hosting: { provider: 'fixture-imperative' },
          services: { web: { workloadKind: 'web', healthCheckPath: '/health' } },
        },
      },
    });
    seedVerifiedConnection('fixture-imperative');

    const fakeAdapter: IHostingAdapter = {
      name: 'fixture-imperative',
      capabilities: {
        supportedBuilders: ['dockerfile'],
        supportsAutoWiring: true,
        supportsHealthChecks: true,
        supportsCronSchedule: true,
        supportsReleaseCommand: true,
        supportsMultiEnvironment: true,
        managedTls: true,
        supportsAutoScaling: true,
        supportsObserve: true,
      },
      async connect() {},
      async verify() { return { success: true }; },
      async ensureProject() { return { success: true, message: 'ok', data: { projectId: 'rail-project', environmentId: 'rail-env' } }; },
      async deploy() {
        return {
          serviceId: 'web',
          externalId: 'rail-web',
          url: 'https://web-production-e5e09.up.railway.app',
          status: 'deployed',
          receipt: { success: true, message: 'deployed' },
        };
      },
      async setEnvVars() { return { success: true, message: 'ok' }; },
      async getDeployStatus() {
        return { status: 'deployed', url: 'https://web-production-e5e09.up.railway.app' };
      },
      async observe() {
        return {
          provider: 'fixture-imperative',
          observedAt: new Date().toISOString(),
          projectExists: true,
          projectId: 'rail-project',
          environmentId: 'rail-env',
          services: [{
            name: 'web',
            externalId: 'rail-web',
            workloadKind: 'web',
            customDomains: [],
            config: { healthCheckPath: '/health' },
            envVarKeys: [],
            envVarHashes: {},
            status: 'running',
            sourceState: 'disconnected',
          }],
          databases: [],
          storage: [],
          completeness: {
            project: 'complete',
            environment: 'complete',
            services: 'complete',
            databases: 'complete',
            storage: 'complete',
          },
          partial: false,
          warnings: [],
        };
      },
    };
    vi.spyOn(adapterFactory, 'getHostingAdapter').mockResolvedValue({ success: true, adapter: fakeAdapter });
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({
      success: true,
      adapter: fakeAdapter as never,
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('Application not found', { status: 404 }) as any
    );

    const t = await makeClient();
    const result = await t.call('hv_deploy', { project: 'rail-health-app', env: 'staging' });
    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('PROVIDER_ERROR');
    expect(result.error.details.status).toBe('failed');
    expect(result.error.details.errors.join('\n')).toContain('web: HTTP 404 at https://web-production-e5e09.up.railway.app/health');
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://web-production-e5e09.up.railway.app/health',
      expect.objectContaining({ method: 'GET' })
    );
    await t.close();
  });
});

describe('hv_deploy database env injection', () => {
  it('injects the managed database env vars into every deploy', async () => {
    const cloudrunPrepared = {
      cloudPreparation: {
        cloudrun: {
          provider: "fixture-hosting",
          version: CLOUD_PREPARE_PROFILES.cloudrun.version,
          preparedAt: new Date().toISOString(),
          requiredApis: CLOUD_PREPARE_PROFILES.cloudrun.requiredApis,
          requiredRoles: CLOUD_PREPARE_PROFILES.cloudrun.requiredRoles,
        },
      },
    };
    const project = new ProjectRepository().create({ name: 'dbenv-app', defaultPlatform: "fixture-hosting", policies: cloudrunPrepared });
    const environment = new EnvironmentRepository().create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: "fixture-hosting",
        projectId: 'gcp-project',
        services: {
          web: { serviceId: 'gcp-project-web' },
          'events-worker': { serviceId: 'gcp-project-events-worker' },
        },
      },
    });
    new ServiceRepository().create({ projectId: project.id, name: 'web', buildConfig: {}, envVarSpec: {} });
    new ServiceRepository().create({
      projectId: project.id,
      name: 'events-worker',
      buildConfig: { workloadKind: 'worker' },
      envVarSpec: {},
    });
    new ComponentRepository().create({
      environmentId: environment.id,
      type: 'postgres',
      bindings: {
        provider: "fixture-database",
        connectionUrl: 'postgresql://app:pw@34.44.202.227:5432/app',
      },
      externalId: 'production-postgres',
    });

    const deployCalls: Array<{ service: string; envVars: Record<string, string> }> = [];
    const fakeAdapter: IHostingAdapter = {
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
        supportsObserve: true,
      },
      async connect() {},
      async verify() { return { success: true }; },
      async ensureProject() { return { success: true, message: 'ok', data: { projectId: 'gcp-project' } }; },
      async deploy(service, _environment, envVars) {
        deployCalls.push({ service: service.name, envVars: { ...envVars } });
        return {
          serviceId: service.id,
          externalId: `gcp-project-${service.name}`,
          status: 'deployed',
          receipt: { success: true, message: 'deployed' },
        };
      },
      async setEnvVars() { return { success: true, message: 'ok' }; },
      async getDeployStatus() { return { status: 'deployed' }; },
      async observe() {
        return {
          provider: "fixture-hosting",
          observedAt: new Date().toISOString(),
          projectExists: true,
          projectId: 'gcp-project',
          services: [
            {
              name: 'web',
              externalId: 'gcp-project-web',
              workloadKind: 'web' as const,
              customDomains: [],
              config: {},
              envVarKeys: [],
              envVarHashes: {},
              status: 'running' as const,
              sourceState: 'disconnected' as const,
            },
            {
              name: 'events-worker',
              externalId: 'gcp-project-events-worker',
              workloadKind: 'worker' as const,
              customDomains: [],
              config: {},
              envVarKeys: [],
              envVarHashes: {},
              status: 'running' as const,
              sourceState: 'disconnected' as const,
            },
          ],
          databases: [],
          caches: [],
          storage: [],
          completeness: {
            project: 'complete' as const,
            environment: 'complete' as const,
            services: 'complete' as const,
            databases: 'unknown' as const,
            caches: 'complete' as const,
            storage: 'complete' as const,
          },
          partial: false,
          warnings: [],
        };
      },
    };
    new SpecStore().replace(project, {
      version: 1,
      project: project.name,
      environments: {
        production: {
          hosting: { provider: "fixture-hosting" },
          services: {
            web: {},
            'events-worker': {
              workloadKind: 'worker',
              databaseEnvAliases: {
                POSTGRES_DB_URL: 'DATABASE_URL',
              },
            },
          },
          database: { provider: "fixture-database" },
        },
      },
    });
    seedVerifiedConnection("fixture-hosting");
    seedVerifiedConnection("fixture-database");
    vi.spyOn(adapterFactory, 'getHostingAdapter').mockResolvedValue({ success: true, adapter: fakeAdapter });
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({
      success: true,
      adapter: fakeAdapter as never,
    });
    vi.spyOn(adapterFactory, 'getDatabaseOperations').mockImplementation((...args) => adapterFactory.getDatabaseAdapter(...args));
    vi.spyOn(adapterFactory, 'getDatabaseAdapter').mockResolvedValue({
      success: true,
      adapter: {
        name: "fixture-database",
        // Deployment now requires backup/restore evidence. This fixture supplies
        // that prerequisite without changing the database-env injection assertions.
        dailyBackups: {
          observe: async () => ({ state: 'known', daily: true, mechanism: 'snapshot',
            policyFingerprint: 'a'.repeat(64), preservationFingerprint: 'b'.repeat(64),
            source: { provider: "fixture-database", primaryExternalId: 'production-postgres',
              providerScope: { projectId: 'gcp-project', region: 'us-central1' }, resourceIdentity: { instanceId: 'production-postgres' } } }),
          configureDaily: async () => { throw new Error('The established daily schedule must not be mutated during deployment'); },
          observeRecovery: async () => {
            const source = { provider: "fixture-database", primaryExternalId: 'production-postgres',
              providerScope: { projectId: 'gcp-project', region: 'us-central1' }, resourceIdentity: { instanceId: 'production-postgres' } };
            const timestamp = new Date(Date.now() - 1000).toISOString();
            return { state: 'complete', source, recoveryPointId: 'completed-point', dataTime: timestamp, completedAt: timestamp,
              restore: { state: 'verified', source, recoveryPointId: 'completed-point', verifiedAt: timestamp,
                isolationVerified: true, cleanupVerified: true } };
          },
        },
        observeDatabase: async () => ({
          provider: "fixture-database",
          engine: 'postgres',
          externalId: 'production-postgres',
          name: 'dbenv-app-production-postgres',
          status: 'running',
        }),
      } as never,
    });

    const t = await makeClient();
    const result = await t.call('hv_deploy', { project: 'dbenv-app', env: 'production' });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });

    expect(deployCalls).toHaveLength(2);
    // The managed database URL is injected even though the caller passed no envVars.
    expect(deployCalls.find((call) => call.service === 'web')?.envVars.DATABASE_URL)
      .toBe('postgresql://app:pw@34.44.202.227:5432/app');
    expect(deployCalls.find((call) => call.service === 'web')?.envVars.POSTGRES_DB_URL)
      .toBeUndefined();
    expect(deployCalls.find((call) => call.service === 'events-worker')?.envVars)
      .toMatchObject({
        DATABASE_URL: 'postgresql://app:pw@34.44.202.227:5432/app',
        POSTGRES_DB_URL: 'postgresql://app:pw@34.44.202.227:5432/app',
      });

    // Sugar path: the deploy is recorded as a plan + apply run pair.
    expect(typeof result.data.planId).toBe('string');
    expect(typeof result.data.applyRunId).toBe('string');
    await t.close();
  });
});

describe('hv_rollback', () => {
  it.each(['changed', 'unrecorded-environment'])('does not hydrate %s repository bindings during preview', async kind => {
    const { project, environment, inputs, trigger } = mockRollbackPreview();
    const environments = new EnvironmentRepository();
    const before = environments.findByProjectId(project.id);
    const checkout = path.join(tempDir, 'bindings-preview');
    mkdirSync(path.join(checkout, '.git'), { recursive: true });
    mkdirSync(path.join(checkout, '.hypervibe'));
    writeFileSync(path.join(checkout, '.hypervibe/spec.json'), JSON.stringify(new ProjectSpecRepository().findLatest(project.id)!.document));
    const bindingsFile = path.join(checkout, '.hypervibe/bindings.json');
    const content = JSON.stringify({ version: 1, project: project.name, environments: {
      [kind === 'changed' ? 'production' : 'staging']: {
        platformBindings: { ...environment.platformBindings, environmentId: 'another-environment' },
      },
    } });
    writeFileSync(bindingsFile, content);
    vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
    const create = vi.spyOn(EnvironmentRepository.prototype, 'create');
    const update = vi.spyOn(EnvironmentRepository.prototype, 'update');
    const registry = new CommandRegistry();
    registerHvDeployTools(registry, createToolContext());
    const result = await runWithWorkspaceDirectories([checkout], () => registry.execute('hv_rollback', inputs));
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(environments.findByProjectId(project.id)).toEqual(before);
    expect(readFileSync(bindingsFile, 'utf8')).toBe(content);
    expect(result.ok).toBe(false);
    expect(trigger).not.toHaveBeenCalled();
  });

  it('does not create an unregistered repository project during preview', async () => {
    const name = 'unregistered-preview';
    const checkout = path.join(tempDir, name);
    mkdirSync(path.join(checkout, '.git'), { recursive: true });
    mkdirSync(path.join(checkout, '.hypervibe'));
    const specFile = path.join(checkout, '.hypervibe/spec.json');
    const content = JSON.stringify({ version: 1, project: name,
      gitRemoteUrl: `https://github.com/davejohnson/${name}`,
      environments: { production: { hosting: { provider: 'fixture-imperative' }, services: { web: { workloadKind: 'web' } },
        deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' } } },
    });
    writeFileSync(specFile, content);
    vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
    const createProject = vi.spyOn(ProjectRepository.prototype, 'create');
    const createEnvironment = vi.spyOn(EnvironmentRepository.prototype, 'create');
    const registry = new CommandRegistry();
    registerHvDeployTools(registry, createToolContext());
    const result = await runWithWorkspaceDirectories([checkout], () => registry.execute('hv_rollback', {
      project: name, env: 'production', action: 'preview', toSha: 'b'.repeat(40), sourceWorkflowRunId: '20', sourceArtifactId: '200',
    }));
    expect(createProject).not.toHaveBeenCalled();
    expect(createEnvironment).not.toHaveBeenCalled();
    expect(new ProjectRepository().findByName(name)).toBeNull();
    expect(readFileSync(specFile, 'utf8')).toBe(content);
    expect(result.ok).toBe(false);
  });

  it('does not fall back to an unrelated recorded project when the CLI checkout has an unregistered spec', async () => {
    const { project, inputs, trigger } = mockRollbackPreview();
    const checkout = path.join(tempDir, 'unregistered-cwd');
    mkdirSync(path.join(checkout, '.git'), { recursive: true });
    mkdirSync(path.join(checkout, '.hypervibe'));
    const spec = structuredClone(new ProjectSpecRepository().findLatest(project.id)!.document) as any;
    spec.project = 'unregistered-cwd';
    delete spec.gitRemoteUrl;
    writeFileSync(path.join(checkout, '.hypervibe/spec.json'), JSON.stringify(spec));
    vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
    vi.spyOn(process, 'cwd').mockReturnValue(checkout);
    const create = vi.spyOn(ProjectRepository.prototype, 'create');
    const registry = new CommandRegistry();
    registerHvDeployTools(registry, createToolContext());
    const { project: _project, ...withoutProject } = inputs;
    const result = await registry.execute('hv_rollback', withoutProject);
    expect(result.ok).toBe(false);
    expect(new ProjectRepository().findByName('unregistered-cwd')).toBeNull();
    expect(create).not.toHaveBeenCalled();
    expect(trigger).not.toHaveBeenCalled();
  });

  it('does not adopt changed repository desired state during a read-only preview', async () => {
    const { project, inputs, trigger } = mockRollbackPreview();
    const specs = new ProjectSpecRepository();
    const before = specs.findLatest(project.id)!;
    const changed = structuredClone(before.document) as any;
    changed.environments.production.services.web.startCommand = 'npm run changed';
    const checkout = path.join(tempDir, 'checkout');
    mkdirSync(path.join(checkout, '.git'), { recursive: true });
    mkdirSync(path.join(checkout, '.hypervibe'));
    const specFile = path.join(checkout, '.hypervibe/spec.json');
    const content = JSON.stringify(changed);
    writeFileSync(specFile, content);
    vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
    const insert = vi.spyOn(ProjectSpecRepository.prototype, 'insert');
    const write = vi.spyOn(repoSpecFiles, 'preflightRepoSpecWrite');
    const registry = new CommandRegistry();
    registerHvDeployTools(registry, createToolContext());
    const result = await runWithWorkspaceDirectories([checkout], () => registry.execute('hv_rollback', inputs));
    expect(insert).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(specs.findLatest(project.id)).toEqual(before);
    expect(readFileSync(specFile, 'utf8')).toBe(content);
    expect(result.ok).toBe(false);
    expect(trigger).not.toHaveBeenCalled();
  });

  it('does not bootstrap a legacy project or write local files during a read-only preview', async () => {
    const project = new ProjectRepository().create({
      name: 'legacy-preview', defaultPlatform: 'fixture-imperative', gitRemoteUrl: 'https://github.com/davejohnson/legacy-preview',
      policies: { desiredState: { environmentName: 'production', services: ['web'], deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' } } },
    });
    new EnvironmentRepository().create({ projectId: project.id, name: 'production' });
    const checkout = path.join(tempDir, 'legacy-preview');
    mkdirSync(path.join(checkout, '.git'), { recursive: true });
    writeFileSync(path.join(checkout, '.git/config'), '[remote "origin"]\nurl = https://github.com/davejohnson/legacy-preview\n');
    vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
    const insert = vi.spyOn(ProjectSpecRepository.prototype, 'insert');
    const write = vi.spyOn(repoSpecFiles, 'preflightRepoSpecWrite');
    const registry = new CommandRegistry();
    registerHvDeployTools(registry, createToolContext());
    const result = await runWithWorkspaceDirectories([checkout], () => registry.execute('hv_rollback', {
      project: project.name, env: 'production', action: 'preview', toSha: 'b'.repeat(40), sourceWorkflowRunId: '20', sourceArtifactId: '200',
    }));
    expect(insert).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(new ProjectSpecRepository().findLatest(project.id)).toBeNull();
    expect(readdirSync(checkout)).toEqual(['.git']);
    expect(result.ok).toBe(false);
  });

  it('routes the same read-only exact selectors through the CLI registry', async () => {
    const { inputs, trigger } = mockRollbackPreview();
    const registry = new CommandRegistry();
    registerHvDeployTools(registry, createToolContext());
    const parsed = await parseCliInvocation(registry, ['rollback', '--action', 'preview', '--project', inputs.project,
      '--env', 'production', '--to-sha', inputs.toSha, '--source-workflow-run-id', '20', '--source-artifact-id', '200'], async () => '');
    expect(parsed.command?.id).toBe('hv_rollback');
    expect(parsed.input).toEqual(inputs);
    const result = await registry.execute(parsed.command!.id, parsed.input);
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({ mode: 'preview', restoreVerified: false });
    expect(trigger).not.toHaveBeenCalled();
  });

  it('previews the currently running protected release without confirmation, dispatch or persisted mutation plan', async () => {
    const { trigger, inputs, sha } = mockRollbackPreview();
    const plans = vi.spyOn(RunRepository.prototype, 'create');
    const t = await makeClient(async () => '99.9.9');
    const result = await t.call('hv_rollback', inputs);
    expect(result.ok).toBe(true);
    expect(result.build.status).toBe('stale');
    expect(result.data).toMatchObject({ mode: 'preview', status: 'evidence-compatible', rollbackToSha: sha,
      evidenceCompatible: true, restoreVerified: false, mutationCounts: { providerWrites: 0, ciDispatches: 0 } });
    expect(result.data.unchecked).toContain('Registry image availability and pull authorization');
    expect(trigger).not.toHaveBeenCalled();
    expect(plans).not.toHaveBeenCalled();
    await t.close();
  });

  it.each(['verified', 'older run retried last', 'wrong job attempt', 'old artifact', 'changed attempt', 'two current artifacts', 'overlapping attempts', 'stale historical target'])(
    'checks %s evidence for reruns through rollback preview and execution', async kind => {
      const { inputs, workflow, trigger, sha } = mockRollbackPreview();
      const previousSha = 'a'.repeat(40);
      const day = (id: number) => kind === 'older run retried last' && id === 10 ? '2026-07-21' : `2026-07-${id}`;
      const releaseRun = (id: number) => {
        const date = day(id);
        return {
          ...workflowRun(id, 'completed', 'success', `2026-07-${id}T00:00:00Z`), updated_at: date + 'T00:08:00Z',
          run_started_at: date + 'T00:02:00Z', run_attempt: 2, path: workflow.path,
          repository: {id: 1, full_name: 'davejohnson/' + inputs.project},
          head_repository: {id: 1, full_name: 'davejohnson/' + inputs.project},
        };
      };
      const runs = [releaseRun(20), releaseRun(10)];
      if (kind === 'older run retried last') {
        // The older run is on the second page of GitHub's creation-ordered response.
        runs.splice(1, 0, ...Array.from({length: 99}, (_, index) => ({
          ...releaseRun(20), id: 1000 + index, run_attempt: 1, created_at: '2026-07-12T01:00:00Z',
          run_started_at: '2026-07-12T01:00:00Z', updated_at: '2026-07-12T01:01:00Z', conclusion: 'failure',
        })));
      }
      if (kind === 'overlapping attempts') runs[1].updated_at = '2026-07-20T00:06:00Z';
      vi.mocked(GitHubAdapter.prototype.listWorkflowRuns).mockImplementation(async (_owner, _repo, _workflow, options) => {
        const offset = ((options?.page ?? 1) - 1) * 100;
        return {total_count: runs.length, workflow_runs: runs.slice(offset, offset + 100)};
      });
      let readingJobs = false;
      vi.mocked(GitHubAdapter.prototype.getWorkflowRun).mockImplementation(async (_owner, _repo, id) => ({
        ...releaseRun(id), run_attempt: kind === 'changed attempt' && readingJobs ? 3 : 2,
      }));
      const jobs = vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRunAttemptJobs').mockImplementation(async (_owner, _repo, id) => {
        readingJobs = true;
        return { total_count: 1, jobs: [{
          id: id * 2, run_id: id, head_sha: releaseRun(id).head_sha,
          ...(kind === 'wrong job attempt' ? {run_attempt: 1} : {}),
          name: 'deploy', status: 'completed', conclusion: 'success',
          started_at: day(id) + 'T00:03:00Z', completed_at: day(id) + 'T00:07:00Z',
        }] };
      });
      vi.mocked(GitHubAdapter.prototype.listWorkflowRunArtifacts).mockImplementation(async (_owner, _repo, runId) => {
        const id = Number(runId);
        const artifact = { ...releaseArtifact(id, id === 20 ? sha : previousSha), created_at: day(id) + 'T00:05:00Z' };
        const stale = { ...artifact, id: artifact.id + 1, created_at: day(id) + 'T00:01:00Z' };
        const requireStale = kind === 'old artifact' || (kind === 'stale historical target' && id === 10);
        const candidates = requireStale ? [{...stale, id: artifact.id}] : kind === 'two current artifacts'
          ? [artifact, {...artifact, id: artifact.id + 1}] : [stale, artifact];
        return { total_count: candidates.length, artifacts: candidates };
      });
      const t = await makeClient();
      const preview = await t.call('hv_rollback', inputs);
      readingJobs = false;
      const execution = await t.call('hv_rollback', { project: inputs.project, env: 'production', confirm: true });
      if (kind === 'verified' || kind === 'older run retried last') {
        const latestId = kind === 'verified' ? 20 : 10;
        const sourceId = latestId === 20 ? 10 : 20;
        expect(preview.data).toMatchObject({status: 'evidence-compatible', restoreVerified: false, observedLatestWorkflowRunId: latestId});
        expect(execution.data).toMatchObject({status: 'pending', currentSha: latestId === 20 ? sha : previousSha,
          rollbackToSha: sourceId === 10 ? previousSha : sha});
        expect(jobs).toHaveBeenCalledWith('davejohnson', inputs.project, 20, 2);
        expect(jobs).toHaveBeenCalledWith('davejohnson', inputs.project, 10, 2);
        expect(trigger).toHaveBeenCalledWith('davejohnson', inputs.project, workflow.path, 'main', expect.objectContaining({
          expected_latest_run_id: String(latestId), expected_latest_run_attempt: '2',
          source_workflow_run_id: String(sourceId), source_workflow_run_attempt: '2', source_artifact_id: String(sourceId * 10),
        }));
      } else {
        if (kind === 'stale historical target') expect(preview.data?.evidenceCompatible).toBe(true);
        else expect(preview.data?.evidenceCompatible).not.toBe(true);
        expect(execution.ok).toBe(false);
        expect(trigger).not.toHaveBeenCalled();
      }
      await t.close();
    },
  );

  it('keeps database recovery and migration compatibility unknown when release evidence matches', async () => {
    const { inputs, trigger } = mockRollbackPreview();
    const registry = new CommandRegistry();
    registerHvDeployTools(registry, createToolContext());
    const result = await registry.execute('hv_rollback', inputs);
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({ evidenceCompatible: true, recovery: {
      version: 1, ready: false, checks: {
        applicationArtifact: 'verified', applicationAvailability: 'unknown', applicationHealth: 'unknown',
        recoveryPoint: 'unknown', restoreTargetIsolation: 'unknown', restoreSideEffectIsolation: 'unknown',
        databaseValidation: 'unknown', migrationCompatibility: 'unknown', cleanup: 'unknown',
      },
    } });
    expect(trigger).not.toHaveBeenCalled();
  });

  it('inspects legacy bytes while reporting workflow and legacy execution blockers', async () => {
    const { trigger, inputs, evidence } = mockRollbackPreview();
    vi.mocked(GitHubAdapter.prototype.getFileContent).mockImplementation(async (_owner, _repo, name, ref) => {
      if (name === '.hypervibe/spec.json') return JSON.stringify(new SpecStore().get(new ProjectRepository().findByName('rollback-preview-app')!)!.spec);
      if (name === '.hypervibe/bindings.json') return null;
      return ref === 'main' ? 'name: drifted workflow' : 'name: historical workflow';
    });
    vi.mocked(GitHubAdapter.prototype.readArtifactFiles).mockResolvedValue({ 'hypervibe-server-release.json': JSON.stringify({
      version: 2, environment: 'production', services: ['web'], verifiedAt: evidence.verifiedAt,
      server: { ...evidence.source, imageUri: evidence.target.resources[0].imageUri },
    }) });
    vi.mocked(GitHubAdapter.prototype.listWorkflowRunArtifacts).mockResolvedValue({ total_count: 1,
      artifacts: [{ ...releaseArtifact(20, inputs.toSha), name: `hypervibe-server-release-production-${inputs.toSha}` }] });
    const t = await makeClient();
    const result = await t.call('hv_rollback', inputs);
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({ mode: 'preview', status: 'blocked', evidenceVersion: 2, restoreVerified: false });
    expect(result.data.blockers.map((b: any) => b.code)).toEqual(expect.arrayContaining(['workflow_drift', 'legacy_consumer_unsupported', 'legacy_provenance_incomplete']));
    expect(trigger).not.toHaveBeenCalled();
    await t.close();
  });

  it.each(['foreign-run', 'expired', 'incomplete-list', 'wrong-body', 'private-error'])('fails closed for %s without dispatching or leaking source contents', async reason => {
    const { inputs, trigger } = mockRollbackPreview();
    if (reason === 'foreign-run') vi.mocked(GitHubAdapter.prototype.getWorkflowRun).mockResolvedValueOnce({
      ...await GitHubAdapter.prototype.getWorkflowRun('davejohnson', 'app', 20), head_repository: { full_name: 'attacker/app' },
    });
    if (reason === 'expired') vi.mocked(GitHubAdapter.prototype.listWorkflowRunArtifacts).mockResolvedValueOnce({ total_count: 1, artifacts: [{ ...releaseArtifact(20, inputs.toSha), expired: true }] });
    if (reason === 'incomplete-list') vi.mocked(GitHubAdapter.prototype.listWorkflowRunArtifacts).mockResolvedValueOnce({ total_count: 101, artifacts: [releaseArtifact(20, inputs.toSha)] });
    if (reason === 'wrong-body') vi.mocked(GitHubAdapter.prototype.readArtifactFiles).mockResolvedValueOnce({ 'hypervibe-server-release.json': '{"private":"untrusted-private-value"}' });
    if (reason === 'private-error') vi.mocked(GitHubAdapter.prototype.getWorkflowRun).mockRejectedValueOnce(new Error('untrusted-private-value'));
    const t = await makeClient();
    const result = await t.call('hv_rollback', inputs);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain('untrusted-private-value');
    expect(trigger).not.toHaveBeenCalled();
    await t.close();
  });

  it.each(['branch', 'event', 'tag', 'incomplete repository'])('denies rollback preview and selection for an untrusted producer (%s)', async kind => {
    const { inputs, trigger, getRef } = mockRollbackPreview();
    const run = await GitHubAdapter.prototype.getWorkflowRun('davejohnson', 'rollback-preview-app', 20);
    vi.mocked(GitHubAdapter.prototype.getWorkflowRun).mockImplementation(async (_owner, _repo, id) => ({
      ...run, id, ...(kind === 'branch' ? {head_branch: 'feature'} : kind === 'event' ? {event: 'pull_request'}
        : kind === 'incomplete repository' ? {repository: {full_name: run.repository.full_name}} : {}),
    }));
    if (kind === 'tag') getRef.mockResolvedValue({ref: 'refs/tags/main', object: {sha: run.head_sha}});
    const t = await makeClient();
    expect((await t.call('hv_rollback', inputs)).ok).toBe(false);
    expect((await t.call('hv_rollback', {project: inputs.project, env: 'production', toSha: 'a'.repeat(40), confirm: true})).ok).toBe(false);
    expect(trigger).not.toHaveBeenCalled();
    await t.close();
  });

  it('cannot convert preview evidence selectors into execution authority even with confirmation', async () => {
    const { inputs, trigger } = mockRollbackPreview();
    const t = await makeClient();
    const result = await t.call('hv_rollback', { ...inputs, action: 'execute', confirm: true });
    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('VALIDATION');
    expect(trigger).not.toHaveBeenCalled();
    await t.close();
  });

  it('rejects conflicting rollback target types before resolving the project', async () => {
    const t = await makeClient();
    const result = await t.call('hv_rollback', {
      project: 'missing-project',
      env: 'production',
      toRunId: '00000000-0000-4000-8000-000000000000',
      toSha: 'a'.repeat(40),
    });

    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('VALIDATION');
    expect(result.error.message).toContain('either toRunId or toSha');
    await t.close();
  });

  it('dispatches the previous verified exact-SHA release for managed production CI', async () => {
    const { project, workflow, workflowRefSha, getRef } = seedManagedCiRollbackProject('rollback-ci-app');
    const currentSha = 'b'.repeat(40);
    const previousSha = 'a'.repeat(40);
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(workflow.content);
    const trigger = mockPreviousSuccessfulRelease(workflow, currentSha, previousSha);

    const t = await makeClient();
    const result = await t.call('hv_rollback', {
      project: project.name,
      env: 'production',
      confirm: true,
    });

    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({
      strategy: 'managed-ci',
      status: 'pending',
      pending: true,
      repository: `davejohnson/${project.name}`,
      workflow: workflow.path,
      ref: 'main',
      rollbackToSha: previousSha,
      currentSha,
      sourceArtifactId: 100,
      sourceWorkflowRunId: 10,
      observedLatestWorkflowRunId: 20,
      selection: 'previous_successful',
    });
    expect(result.data.receipts).toEqual([
      expect.objectContaining({
        actionId: 'ci:github-actions:production:rollback',
        status: 'pending',
      }),
    ]);
    expect(result.agentInstruction.action).toBe('stop_and_report');
    expect(trigger).toHaveBeenCalledWith(
      'davejohnson',
      project.name,
      workflow.path,
      'main',
      {
        commit_sha: previousSha,
        rollback: 'true',
        expected_latest_run_id: '20',
        expected_latest_run_attempt: '1',
        source_workflow_run_attempt: '1',
        source_artifact_id: '100',
        source_workflow_run_id: '10',
      }
    );

    const runRepo = new RunRepository();
    const plan = runRepo.findById(result.data.planId)!;
    const action = (plan.plan as Record<string, any>).actions[0];
    expect(action.metadata).toMatchObject({
      operation: 'githubActionsRollback',
      repository: `davejohnson/${project.name}`,
      workflow: workflow.path,
      ref: 'main',
      workflowRefSha,
      targetSha: previousSha,
      targetArtifactId: 100,
      targetWorkflowRunId: 10,
      observedLatestWorkflowRunId: 20,
    });
    expect(GitHubAdapter.prototype.getFileContent).toHaveBeenCalledWith(
      'davejohnson',
      project.name,
      workflow.path,
      'main'
    );
    expect(getRef).toHaveBeenCalledWith('davejohnson', project.name, 'heads/main');
    await t.close();
  });

  it('blocks managed rollback when the deploy branch is not the repository default', async () => {
    const { project, workflow } = seedManagedCiRollbackProject('rollback-nondefault-app', 'release');
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(workflow.content);
    const trigger = mockPreviousSuccessfulRelease(
      workflow,
      'b'.repeat(40),
      'a'.repeat(40)
    );

    const t = await makeClient();
    const result = await t.call('hv_rollback', {
      project: project.name,
      env: 'production',
      confirm: true,
    });

    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('PROVIDER_ERROR');
    expect(result.error.message).toContain(
      'deploy branch "release" must match repository default branch "main"'
    );
    expect(trigger).not.toHaveBeenCalled();
    await t.close();
  });

  it('accepts reviewed live workflow bytes across a generator-only renderer change', async () => {
    const { project, environment, workflow, inputHash } = seedManagedCiRollbackProject(
      'rollback-pinned-workflow-app'
    );
    const acceptedContent = `${workflow.content}\n# output from the previously reviewed renderer\n`;
    new EnvironmentRepository().updatePlatformBindings(environment.id, {
      ci: {
        deployBranch: {
          [workflow.path]: {
            contentHash: workflowFilesContentHash([{ path: workflow.path, content: acceptedContent }]),
            inputHash,
          },
        },
      },
    });
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(acceptedContent);
    const trigger = mockPreviousSuccessfulRelease(
      workflow,
      'b'.repeat(40),
      'a'.repeat(40)
    );

    const t = await makeClient();
    const result = await t.call('hv_rollback', {
      project: project.name,
      env: 'production',
      confirm: true,
    });

    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({
      status: 'pending',
      rollbackToSha: 'a'.repeat(40),
      currentSha: 'b'.repeat(40),
    });
    expect(trigger).toHaveBeenCalledTimes(1);
    await t.close();
  });

  it.each([false, true])('restores the latest known-good exact SHA after a failed production promotion (stale server: %s)', async stale => {
    const { project, workflow } = seedManagedCiRollbackProject('rollback-failed-promotion-app');
    const knownGoodSha = 'c'.repeat(40);
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(workflow.content);
    vi.spyOn(GitHubAdapter.prototype, 'listWorkflows').mockResolvedValue({
      total_count: 1,
      workflows: [{ id: 7, name: workflow.templateName, path: workflow.path, state: 'active' } as any],
    });
    vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRuns').mockResolvedValue({
      total_count: 2,
      workflow_runs: [
        workflowRun(30, 'completed', 'failure', '2026-07-30T00:00:00Z'),
        workflowRun(20, 'completed', 'success', '2026-07-20T00:00:00Z'),
      ],
    });
    vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRunArtifacts').mockResolvedValue({
      total_count: 1,
      artifacts: [releaseArtifact(20, knownGoodSha)],
    });
    const trigger = vi.spyOn(GitHubAdapter.prototype, 'triggerWorkflow').mockResolvedValue();

    const t = await makeClient(stale ? async () => '99.9.9' : undefined);
    const result = await t.call('hv_rollback', {
      project: project.name,
      env: 'production',
      confirm: true,
    });

    expect(result.ok, result.error?.message).toBe(true);
    if (stale) expect(result.warnings[0]).toContain('99.9.9');
    expect(result.data).toMatchObject({
      status: 'pending',
      rollbackToSha: knownGoodSha,
      selection: 'last_known_good',
      observedLatestWorkflowRunId: 30,
    });
    expect(result.data.currentSha).toBeUndefined();
    expect(trigger).toHaveBeenCalledWith(
      'davejohnson',
      project.name,
      workflow.path,
      'main',
      {
        commit_sha: knownGoodSha,
        rollback: 'true',
        expected_latest_run_id: '30',
        expected_latest_run_attempt: '1',
        source_workflow_run_attempt: '1',
        source_artifact_id: '200',
        source_workflow_run_id: '20',
      }
    );
    await t.close();
  });

  it.each([false, true])('restores an explicitly confirmed verified exact SHA (stale server: %s)', async stale => {
    const { project, workflow } = seedManagedCiRollbackProject('rollback-explicit-sha-app');
    const currentSha = 'c'.repeat(40);
    const previousSha = 'b'.repeat(40);
    const requestedSha = 'a'.repeat(40);
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(workflow.content);
    vi.spyOn(GitHubAdapter.prototype, 'listWorkflows').mockResolvedValue({
      total_count: 1,
      workflows: [{ id: 7, name: workflow.templateName, path: workflow.path, state: 'active' } as any],
    });
    vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRuns').mockResolvedValue({
      total_count: 3,
      workflow_runs: [
        workflowRun(30, 'completed', 'success', '2026-07-30T00:00:00Z'),
        workflowRun(20, 'completed', 'success', '2026-07-20T00:00:00Z'),
        workflowRun(10, 'completed', 'success', '2026-07-10T00:00:00Z'),
      ],
    });
    vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRunArtifacts').mockImplementation(async (_owner, _repo, runId) => ({
      total_count: 1,
      artifacts: [
        runId === 30
          ? releaseArtifact(30, currentSha)
          : runId === 20
            ? releaseArtifact(20, previousSha)
            : releaseArtifact(10, requestedSha),
      ],
    }));
    const trigger = vi.spyOn(GitHubAdapter.prototype, 'triggerWorkflow').mockResolvedValue();

    const t = await makeClient(stale ? async () => '99.9.9' : undefined);
    const result = await t.call('hv_rollback', {
      project: project.name,
      env: 'production',
      toSha: requestedSha,
      confirm: true,
    });

    expect(result.ok, result.error?.message).toBe(true);
    if (stale) {
      expect(result.build.status).toBe('stale');
      expect(result.warnings[0]).toContain('99.9.9');
    }
    expect(result.data).toMatchObject({
      status: 'pending',
      rollbackToSha: requestedSha,
      selection: 'explicit',
      sourceArtifactId: 100,
      sourceWorkflowRunId: 10,
    });
    expect(trigger).toHaveBeenCalledWith(
      'davejohnson',
      project.name,
      workflow.path,
      'main',
      {
        commit_sha: requestedSha,
        rollback: 'true',
        expected_latest_run_id: '30',
        expected_latest_run_attempt: '1',
        source_workflow_run_attempt: '1',
        source_artifact_id: '100',
        source_workflow_run_id: '10',
      }
    );
    await t.close();
  });

  it.each([
    ['the workflow is in sync', false],
    ['the workflow has drifted', true],
  ])('refuses the running release and names the redeploy path when %s', async (_label, drifted) => {
    const { project, workflow } = seedManagedCiRollbackProject(`rollback-current-${drifted ? 'drift' : 'sync'}-app`);
    const currentSha = 'c'.repeat(40);
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent')
      .mockResolvedValue(drifted ? `${workflow.content}# user-modified workflow\n` : workflow.content);
    const trigger = mockPreviousSuccessfulRelease(workflow, currentSha, 'b'.repeat(40));

    const t = await makeClient();
    const result = await t.call('hv_rollback', {
      project: project.name,
      env: 'production',
      toSha: currentSha,
      confirm: true,
    });

    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('VALIDATION');
    expect(result.error.message).toContain(`already at verified release ${currentSha}`);
    expect(result.error.message).toContain('does not restart or redeploy');
    expect(result.hint).toContain('hv_deploy env="production" redeployCurrent=true');
    expect(result.next).toEqual(['hv_deploy', 'hv_ci_status', 'hv_health']);
    expect(trigger).not.toHaveBeenCalled();
    await t.close();
  });

  it.each([
    ['the latest run verified it', 'success', 20],
    ['a later run failed without replacing it', 'failure', 10],
  ])('redeploys the exact running release when %s', async (_label, latestConclusion, sourceRun) => {
    const { project, workflow } = seedManagedCiRollbackProject(`redeploy-current-${latestConclusion}-app`);
    const currentSha = 'c'.repeat(40);
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(workflow.content);
    const trigger = mockPreviousSuccessfulRelease(workflow, currentSha, currentSha);
    vi.mocked(GitHubAdapter.prototype.listWorkflowRuns).mockResolvedValue({
      total_count: 2,
      workflow_runs: [
        workflowRun(20, 'completed', latestConclusion, '2026-07-20T00:00:00Z'),
        workflowRun(10, 'completed', 'success', '2026-07-10T00:00:00Z'),
      ],
    });

    const t = await makeClient();
    const result = await t.call('hv_deploy', { project: project.name, env: 'production', redeployCurrent: true, confirm: true });

    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({ status: 'pending', rollbackToSha: currentSha, selection: 'current' });
    expect(trigger).toHaveBeenCalledWith('davejohnson', project.name, workflow.path, 'main', {
      commit_sha: currentSha,
      rollback: 'true',
      expected_latest_run_id: '20',
      expected_latest_run_attempt: '1',
      source_workflow_run_attempt: '1',
      source_artifact_id: String(sourceRun * 10),
      source_workflow_run_id: String(sourceRun),
    });
    await t.close();
  });

  it('warns without blocking when redeployCurrent runs while the applied deployment contract is stale', async () => {
    const { project, workflow } = seedManagedCiRollbackProject('redeploy-current-stale-hash-app');
    const currentSha = 'c'.repeat(40);
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(workflow.content);
    const trigger = mockPreviousSuccessfulRelease(workflow, currentSha, currentSha);
    vi.spyOn(GitHubAdapter.prototype, 'getEnvironmentVariable').mockResolvedValue({
      name: 'HYPERVIBE_APPLIED_SPEC_HASH',
      value: '0'.repeat(64),
    });
    vi.mocked(GitHubAdapter.prototype.listWorkflowRuns).mockResolvedValue({
      total_count: 1,
      workflow_runs: [workflowRun(20, 'completed', 'success', '2026-07-20T00:00:00Z')],
    });

    const t = await makeClient();
    const result = await t.call('hv_deploy', { project: project.name, env: 'production', redeployCurrent: true, confirm: true });

    expect(result.ok).toBe(true);
    expect(trigger).toHaveBeenCalledTimes(1);
    expect(result.warnings).toContainEqual(expect.stringMatching(/does not update production.*applied deployment contract.*hv_plan.*hv_apply/i));
    expect(result.next).toContain('hv_plan');
    await t.close();
  });

  it('does not combine a redeploy of the running release with deploy inputs', async () => {
    const { project, workflow } = seedManagedCiRollbackProject('redeploy-current-inputs-app');
    const trigger = mockPreviousSuccessfulRelease(workflow, 'c'.repeat(40), 'b'.repeat(40));

    const t = await makeClient();
    const result = await t.call('hv_deploy', { project: project.name, env: 'production', redeployCurrent: true, envVars: { A: 'b' }, confirm: true });

    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('VALIDATION');
    expect(trigger).not.toHaveBeenCalled();
    await t.close();
  });

  it('restarts the running artifact once through the previously reviewed promotion workflow', async () => {
    const { project, environment, workflow } = seedManagedCiRollbackProject('restart-reviewed-release');
    const environments = new EnvironmentRepository();
    const envSpec = { hosting: { provider: 'fixture-imperative' }, services: { web: {} }, deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' } } as const;
    new SpecStore().replace(project, { version: 1, project: project.name, gitRemoteUrl: project.gitRemoteUrl, environments: { production: envSpec, staging: envSpec } });
    environments.create({ projectId: project.id, name: 'staging', platformBindings: {
      provider: 'fixture-imperative', projectId: 'rail-project', environmentId: 'stage-env', services: { web: { serviceId: 'stage-web' } },
    } });
    // Published bytes, inputs and resource identities from the archived production workflow.
    const installed = gunzipSync(readFileSync(new URL('../../domain/services/__tests__/fixtures/published-staging-promotion.yml.gz', import.meta.url))).toString();
    environments.updatePlatformBindings(environment.id, { environmentId: 'rail-env' });
    const historical = resolveBranchDeployTargets(project, { target: 'production', source: 'staging' }, 'production');
    const promoted = historical.targets.find(candidate => candidate.environmentName === 'production')!;
    const historicalInputHash = githubActionsWorkflowInputHash({
      provider: 'fixture-imperative',
      target: promoted,
      migration: historical.migrationFor(promoted),
    }, 0, 9);
    environments.updatePlatformBindings(environment.id, { environmentId: 'rail-env', ci: { deployBranch: { [workflow.path]: {
      contentHash: workflowFilesContentHash([{ path: workflow.path, content: installed }]), inputHash: historicalInputHash,
    } } } });
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(installed);
    const current = 'c'.repeat(40);
    const trigger = mockPreviousSuccessfulRelease(workflow, current, 'b'.repeat(40));
    const t = await makeClient();
    const result = await t.call('hv_deploy', { project: project.name, env: 'production', redeployCurrent: true, confirm: true });
    expect(result.ok, result.error?.message).toBe(true);
    expect(trigger).toHaveBeenCalledTimes(1);
    expect(trigger.mock.calls[0]![4]).toMatchObject({ rollback: 'true', commit_sha: current, source_artifact_id: '200', source_workflow_run_id: '20', source_workflow_run_attempt: '1' });
    expect(result.data.note).toMatch(/running release/i);
    expect(result.warnings ?? []).toEqual([]);
    expect(result.data.receipts[0].message).toMatch(/restart workflow dispatched/i);
    await t.close();
  });

  it.each(['missing', 'edited', 'older review', 'retired companion'] as const)('explains companion file drift using the saved review (%s)', async kind => {
    const { project, environment } = seedManagedCiRollbackProject(`restart-companion-${kind}`);
    const store = new SpecStore();
    const spec = store.get(project)!.spec;
    store.replace(project, { ...spec, environments: { production: { ...spec.environments.production!, ios: {
      bundleId: 'com.example.demo', testflight: { groups: { beta: {} } },
      release: { services: ['web'], build: { workingDirectory: 'ios', command: 'make ipa', ipaPath: 'build/Demo.ipa' },
        signing: { provider: 'match' }, testflight: { groups: ['beta'] } },
    } } } });
    const { targets, migrationFor } = resolveBranchDeployTargets(project);
    const migration = migrationFor(targets[0]!);
    const ios = store.get(project)!.spec.environments.production!.ios!;
    const workflow = buildBranchDeployWorkflow('fixture-imperative', targets[0]!, migration, ios);
    const files = [{ path: workflow.path, content: workflow.content }, ...workflow.companionFiles!];
    const companion = workflow.companionFiles![0]!.path;
    const reviewedFiles = kind === 'older review' ? files.map(file => ({ ...file, content: file.content + '\n# older template\n' })) : files;
    new EnvironmentRepository().updatePlatformBindings(environment.id, { ci: { deployBranch: { [workflow.path]: {
      contentHash: workflowFilesContentHash(reviewedFiles), inputHash: githubActionsWorkflowInputHash({ provider: 'fixture-imperative', target: targets[0]!, migration, ios }),
      managedPaths: files.map(file => file.path),
    } } } });
    if (kind === 'retired companion') store.replace(project, spec);
    const read = vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockImplementation(async (_owner, _repo, path) => {
      if (path === companion && kind !== 'retired companion') return kind === 'missing' ? null : 'edited companion';
      return reviewedFiles.find(file => file.path === path)?.content ?? null;
    });
    const trigger = mockPreviousSuccessfulRelease(workflow, 'c'.repeat(40), 'b'.repeat(40));
    const t = await makeClient();
    const result = await t.call('hv_deploy', { project: project.name, env: 'production', redeployCurrent: true, confirm: true });
    expect(result.ok).toBe(false);
    if (kind === 'retired companion') {
      expect(result.error.message).toContain(`Retired managed file ${companion}`);
      expect(result.error.message).not.toContain('workflow files in GitHub differ');
    } else if (kind === 'older review') {
      expect(result.error.message).toContain('workflow files in GitHub differ from the set previously approved');
      expect(result.error.message).not.toContain(companion);
    } else {
      expect(result.error.message).toContain(`Companion file ${companion} ${kind === 'missing' ? 'is missing' : 'differs from'}`);
    }
    if (kind !== 'retired companion') expect(result.error.message).not.toContain(workflow.path);
    expect(read).toHaveBeenCalledTimes(files.length);
    expect(trigger).not.toHaveBeenCalled();
    await t.close();
  });

  it.each(['missing', 'edited', 'retired', 'inputs'] as const)('explains the %s workflow blocker without dispatching the restart', async kind => {
    const { project, environment, workflow, inputHash } = seedManagedCiRollbackProject(`restart-workflow-${kind}`, 'main', 'staging');
    const retired = '.github/workflows/retired-release.yml';
    const installed = workflow.content + '\n# previously reviewed output\n';
    new EnvironmentRepository().updatePlatformBindings(environment.id, { ci: { deployBranch: { [workflow.path]: {
      contentHash: workflowFilesContentHash([{ path: workflow.path, content: installed }]), inputHash,
      managedPaths: kind === 'retired' ? [workflow.path, retired] : [workflow.path],
    } } } });
    if (kind === 'inputs') {
      const store = new SpecStore();
      const spec = store.get(project)!.spec;
      const staging = spec.environments.staging!;
      store.replace(project, { ...spec, environments: { staging: { ...staging, deploy: { ...staging.deploy!, autoDeploy: true } } } });
    }
    const read = vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockImplementation(async (_owner, _repo, file) =>
      file === retired ? 'old workflow' : kind === 'missing' ? null : kind === 'edited' ? installed + '# edit\n' : installed);
    const trigger = mockPreviousSuccessfulRelease(workflow, 'c'.repeat(40), 'b'.repeat(40));
    const t = await makeClient();
    const result = await t.call('hv_deploy', { project: project.name, env: 'staging', redeployCurrent: true, confirm: true });
    expect(result.ok).toBe(false);
    expect(result.error.message).toMatch(/restart/i);
    expect(result.error.message).toContain(kind === 'retired' ? retired : workflow.path);
    expect(result.error.message).toMatch({ missing: /missing/i, edited: /differs from/i, retired: /retired/i, inputs: /workflow inputs.*changed|changed.*workflow inputs/i }[kind]);
    if (kind === 'inputs') expect(result.error.message).toContain('still match their saved review');
    expect(result.hint).toContain('hv_deploy env="staging" redeployCurrent=true');
    expect(result.error.message + result.hint).not.toMatch(/rollback/i);
    expect(result.next).toEqual(['hv_plan', 'hv_apply']);
    expect(read).toHaveBeenCalledTimes(kind === 'retired' ? 2 : 1);
    expect(trigger).not.toHaveBeenCalled();
    await t.close();
  });

  it('reports a file that disappears at the final restart check', async () => {
    const { project, workflow } = seedManagedCiRollbackProject('restart-changed-before-dispatch');
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValueOnce(workflow.content).mockResolvedValue(null);
    const trigger = mockPreviousSuccessfulRelease(workflow, 'c'.repeat(40), 'b'.repeat(40));
    const t = await makeClient();
    const result = await t.call('hv_deploy', { project: project.name, env: 'production', redeployCurrent: true, confirm: true });
    expect(result.ok).toBe(false);
    expect(result.error.message).toContain(`Workflow ${workflow.path} is missing`);
    expect(result.error.message).toContain('hv_deploy env="production" redeployCurrent=true');
    expect(trigger).not.toHaveBeenCalled();
    await t.close();
  });

  it('still reports workflow drift for a different release', async () => {
    const { project, workflow } = seedManagedCiRollbackProject('rollback-other-drift-app');
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(`${workflow.content}# user-modified workflow\n`);
    const trigger = mockPreviousSuccessfulRelease(workflow, 'c'.repeat(40), 'b'.repeat(40));

    const t = await makeClient();
    const result = await t.call('hv_rollback', { project: project.name, env: 'production', toSha: 'b'.repeat(40), confirm: true });

    expect(result.ok).toBe(false);
    expect(result.error.message).toContain('missing or differs');
    expect(result.next).toEqual(['hv_plan', 'hv_apply']);
    expect(trigger).not.toHaveBeenCalled();
    await t.close();
  });

  it('blocks managed rollback when the generated workflow has drifted', async () => {
    const { project, environment, workflow, inputHash } = seedManagedCiRollbackProject(
      'rollback-workflow-drift-app'
    );
    const acceptedContent = `${workflow.content}\n# output from the previously reviewed renderer\n`;
    new EnvironmentRepository().updatePlatformBindings(environment.id, {
      ci: {
        deployBranch: {
          [workflow.path]: {
            contentHash: workflowFilesContentHash([{ path: workflow.path, content: acceptedContent }]),
            inputHash,
          },
        },
      },
    });
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent')
      .mockResolvedValue(`${acceptedContent}# user-modified workflow\n`);
    vi.spyOn(GitHubAdapter.prototype, 'listWorkflows').mockResolvedValue({
      total_count: 1,
      workflows: [{ id: 7, name: workflow.templateName, path: workflow.path, state: 'active' } as any],
    });
    const trigger = vi.spyOn(GitHubAdapter.prototype, 'triggerWorkflow').mockResolvedValue();

    const t = await makeClient();
    const result = await t.call('hv_rollback', {
      project: project.name,
      env: 'production',
      confirm: true,
    });

    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('VALIDATION');
    expect(result.error.message).toContain('missing or differs');
    expect(result.next).toEqual(['hv_plan', 'hv_apply']);
    expect(trigger).not.toHaveBeenCalled();
    await t.close();
  });

  it('blocks managed rollback when GitHub release observation is unknown', async () => {
    const { project, workflow } = seedManagedCiRollbackProject('rollback-observation-error-app');
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(workflow.content);
    vi.spyOn(GitHubAdapter.prototype, 'listWorkflows').mockResolvedValue({
      total_count: 1,
      workflows: [{ id: 7, name: workflow.templateName, path: workflow.path, state: 'active' } as any],
    });
    vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRuns').mockRejectedValue(
      new Error('GitHub API rate limit prevented observation')
    );
    const trigger = vi.spyOn(GitHubAdapter.prototype, 'triggerWorkflow').mockResolvedValue();

    const t = await makeClient();
    const result = await t.call('hv_rollback', {
      project: project.name,
      env: 'production',
      confirm: true,
    });

    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('PROVIDER_ERROR');
    expect(result.error.message).toContain('Could not verify managed rollback evidence');
    expect(result.error.message).toContain('rate limit');
    expect(trigger).not.toHaveBeenCalled();
    await t.close();
  });

  it('blocks managed rollback when one run has ambiguous release identities', async () => {
    const { project, workflow } = seedManagedCiRollbackProject('rollback-ambiguous-evidence-app');
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(workflow.content);
    vi.spyOn(GitHubAdapter.prototype, 'listWorkflows').mockResolvedValue({
      total_count: 1,
      workflows: [{ id: 7, name: workflow.templateName, path: workflow.path, state: 'active' } as any],
    });
    vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRuns').mockResolvedValue({
      total_count: 2,
      workflow_runs: [
        workflowRun(20, 'completed', 'success', '2026-07-20T00:00:00Z'),
        workflowRun(10, 'completed', 'success', '2026-07-10T00:00:00Z'),
      ],
    });
    vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRunArtifacts').mockResolvedValue({
      total_count: 2,
      artifacts: [
        releaseArtifact(20, 'a'.repeat(40), 201),
        releaseArtifact(20, 'b'.repeat(40), 202),
      ],
    });
    const trigger = vi.spyOn(GitHubAdapter.prototype, 'triggerWorkflow').mockResolvedValue();

    const t = await makeClient();
    const result = await t.call('hv_rollback', {
      project: project.name,
      env: 'production',
      confirm: true,
    });

    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('PROVIDER_ERROR');
    expect(result.error.message).toContain('ambiguous production release evidence');
    expect(trigger).not.toHaveBeenCalled();
    await t.close();
  });

  it('re-observes the latest production run before dispatch and blocks stale authority', async () => {
    const { project, workflow } = seedManagedCiRollbackProject('rollback-stale-run-app');
    const currentSha = 'e'.repeat(40);
    const previousSha = 'd'.repeat(40);
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(workflow.content);
    vi.spyOn(GitHubAdapter.prototype, 'listWorkflows').mockResolvedValue({
      total_count: 1,
      workflows: [{ id: 7, name: workflow.templateName, path: workflow.path, state: 'active' } as any],
    });
    let read = 0;
    vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRuns').mockImplementation(async () => {
      read += 1;
      return {
        total_count: read === 1 ? 2 : 3,
        workflow_runs: read === 1
          ? [
              workflowRun(20, 'completed', 'success', '2026-07-20T00:00:00Z'),
              workflowRun(10, 'completed', 'success', '2026-07-10T00:00:00Z'),
            ]
          : [
              workflowRun(30, 'completed', 'failure', '2026-07-30T00:00:00Z'),
              workflowRun(20, 'completed', 'success', '2026-07-20T00:00:00Z'),
              workflowRun(10, 'completed', 'success', '2026-07-10T00:00:00Z'),
            ],
      };
    });
    vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRunArtifacts').mockImplementation(async (_owner, _repo, runId) => ({
      total_count: 1,
      artifacts: [runId === 20 ? releaseArtifact(20, currentSha) : releaseArtifact(10, previousSha)],
    }));
    const trigger = vi.spyOn(GitHubAdapter.prototype, 'triggerWorkflow').mockResolvedValue();

    const t = await makeClient();
    const result = await t.call('hv_rollback', {
      project: project.name,
      env: 'production',
      confirm: true,
    });

    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('PROVIDER_ERROR');
    expect(result.error.details.status).toBe('blocked');
    expect(result.error.details.errors.join('\n')).toContain('newer workflow run');
    expect(trigger).not.toHaveBeenCalled();
    await t.close();
  });

  it('blocks rollback when the workflow branch advances immediately before dispatch', async () => {
    const { project, workflow, workflowRefSha, getRef } = seedManagedCiRollbackProject(
      'rollback-stale-ref-app'
    );
    const currentSha = 'e'.repeat(40);
    const previousSha = 'd'.repeat(40);
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(workflow.content);
    const trigger = mockPreviousSuccessfulRelease(workflow, currentSha, previousSha);
    getRef
      .mockResolvedValueOnce({ ref: 'refs/heads/main', object: { type: 'commit', sha: workflowRefSha } })
      .mockResolvedValueOnce({ ref: 'refs/heads/main', object: { type: 'commit', sha: workflowRefSha } })
      .mockResolvedValueOnce({ ref: 'refs/heads/main', object: { type: 'commit', sha: '1'.repeat(40) } });
    const t = await makeClient();
    const result = await t.call('hv_rollback', {
      project: project.name,
      env: 'production',
      confirm: true,
    });

    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('PROVIDER_ERROR');
    expect(result.error.details.status).toBe('blocked');
    expect(result.error.details.errors.join('\n')).toContain('no longer points to reviewed workflow commit');
    expect(trigger).not.toHaveBeenCalled();
    await t.close();
  });

  it('blocks rollback when the repository default branch changes immediately before dispatch', async () => {
    const { project, workflow } = seedManagedCiRollbackProject('rollback-stale-default-app');
    const currentSha = 'e'.repeat(40);
    const previousSha = 'd'.repeat(40);
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(workflow.content);
    const trigger = mockPreviousSuccessfulRelease(workflow, currentSha, previousSha);
    vi.mocked(GitHubAdapter.prototype.getRepository)
      .mockResolvedValueOnce({ default_branch: 'main' })
      .mockResolvedValueOnce({ default_branch: 'main' })
      .mockResolvedValueOnce({ default_branch: 'trunk' });
    const t = await makeClient();
    const result = await t.call('hv_rollback', {
      project: project.name,
      env: 'production',
      confirm: true,
    });

    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('PROVIDER_ERROR');
    expect(result.error.details.errors.join('\n')).toContain('default branch is now trunk');
    expect(trigger).not.toHaveBeenCalled();
    await t.close();
  });

  it('fails closed for an old direct-provider run without immutable release evidence and performs no provider mutation', async () => {
    const project = new ProjectRepository().create({ name: 'rollback-pair-app', defaultPlatform: 'fixture-imperative' });
    const environment = new EnvironmentRepository().create({ projectId: project.id, name: 'staging' });
    new ServiceRepository().create({ projectId: project.id, name: 'web', buildConfig: {}, envVarSpec: {} });

    // A prior successful deploy run with a deploy_web receipt is the target.
    const runRepo = new RunRepository();
    const priorRun = runRepo.create({
      projectId: project.id,
      environmentId: environment.id,
      type: 'deploy',
      plan: { steps: [] },
    });
    runRepo.addReceipt(priorRun.id, { step: 'deploy_web', status: 'success', timestamp: new Date().toISOString() });
    runRepo.updateStatus(priorRun.id, 'succeeded');

    const ensureProject = vi.fn(async () => ({ success: true, message: 'ok', data: { projectId: 'rp', environmentId: 're' } }));
    const deploy = vi.fn(async (service: { id: string }) => ({
      serviceId: service.id,
      externalId: 'rail-web',
      url: 'https://web.up.railway.app',
      status: 'deployed' as const,
      receipt: { success: true, message: 'deployed' },
    }));
    const setEnvVars = vi.fn(async () => ({ success: true, message: 'ok' }));
    const fakeAdapter: IHostingAdapter = {
      name: 'fixture-imperative',
      capabilities: {
        supportedBuilders: ['dockerfile'],
        supportsAutoWiring: true,
        supportsHealthChecks: true,
        supportsCronSchedule: true,
        supportsReleaseCommand: true,
        supportsMultiEnvironment: true,
        managedTls: true,
        supportsAutoScaling: true,
        supportsObserve: true,
      },
      async connect() {},
      async verify() { return { success: true }; },
      ensureProject,
      deploy,
      setEnvVars,
      async getDeployStatus() { return { status: 'deployed', url: 'https://web.up.railway.app' }; },
    };
    const adapterLookup = vi.spyOn(adapterFactory, 'getHostingAdapter')
      .mockResolvedValue({ success: true, adapter: fakeAdapter });
    const runIdsBefore = runRepo.findByEnvironmentId(environment.id).map((run) => run.id);

    const t = await makeClient();
    const result = await t.call('hv_rollback', {
      project: 'rollback-pair-app',
      env: 'staging',
      toRunId: priorRun.id,
    });
    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('UNSUPPORTED');
    expect(result.error.message).toContain('do not retain verified immutable');
    expect(result.error.message).toContain('refuses to redeploy the current spec or checkout');
    expect(result.hint).toContain('Use hv_deploy only when you intend to deploy the current desired state');
    expect(adapterLookup).not.toHaveBeenCalled();
    expect(ensureProject).not.toHaveBeenCalled();
    expect(setEnvVars).not.toHaveBeenCalled();
    expect(deploy).not.toHaveBeenCalled();
    expect(runRepo.findByEnvironmentId(environment.id).map((run) => run.id)).toEqual(runIdsBefore);
    await t.close();
  });

  it('does not treat an arbitrary direct-provider toRunId as rollback authority', async () => {
    const project = new ProjectRepository().create({ name: 'rollback-invalid-app', defaultPlatform: 'fixture-imperative' });
    new EnvironmentRepository().create({ projectId: project.id, name: 'staging' });
    const adapterLookup = vi.spyOn(adapterFactory, 'getHostingAdapter');

    const t = await makeClient();
    const result = await t.call('hv_rollback', {
      project: 'rollback-invalid-app',
      env: 'staging',
      toRunId: '00000000-0000-4000-8000-000000000000',
    });
    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('UNSUPPORTED');
    expect(result.error.message).toContain('cannot prove that a historical run can be restored');
    expect(adapterLookup).not.toHaveBeenCalled();
    await t.close();
  });

  it('confirm-gates rollbacks of protected environments', async () => {
    const project = new ProjectRepository().create({
      name: 'rollback-gate-app',
      policies: { protectedEnvironments: ['production'] },
    });
    new EnvironmentRepository().create({ projectId: project.id, name: 'production' });

    const t = await makeClient();
    const result = await t.call('hv_rollback', { project: 'rollback-gate-app', env: 'production' });
    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('CONFIRM_REQUIRED');
    await t.close();
  });
});
