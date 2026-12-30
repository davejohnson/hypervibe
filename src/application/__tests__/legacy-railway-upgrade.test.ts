import '../providers.js';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ConnectionRepository } from '../../adapters/db/repositories/connection.repository.js';
import { EnvironmentRepository } from '../../adapters/db/repositories/environment.repository.js';
import { ProjectRepository } from '../../adapters/db/repositories/project.repository.js';
import { ServiceRepository } from '../../adapters/db/repositories/service.repository.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import { GitHubAdapter } from '../../adapters/providers/github/github.adapter.js';
import {
  registerSendGridPluginForTest,
  unregisterSendGridPluginForTest,
  type SendGridPluginModule,
} from '../../test/sendgrid-plugin-fixture.js';
import {
  registerCloudflarePluginForTest,
  unregisterCloudflarePluginForTest,
  type CloudflarePluginModule,
} from '../../test/cloudflare-plugin-fixture.js';
import { PlanService } from '../../domain/plan/plan.service.js';
import { hashEnvValue, type ObservedState } from '../../domain/ports/observe.port.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import { buildBranchDeployWorkflow, resolveBranchDeployTargets } from '../../domain/services/github-ops.service.js';
import { githubActionsWorkflowInputHash, workflowFilesContentHash } from '../../domain/services/ci-deploy.service.js';
import { environmentDeploymentContractHash } from '../../domain/services/deployment-contract.service.js';
import { parseToolEnvelope } from '../../tools/__tests__/tool-result.js';

const FIXTURE_DIR = new URL('./fixtures/legacy-railway-app-v0.1.50/', import.meta.url);
const FROZEN_SPEC = JSON.parse(readFileSync(new URL('spec.json', FIXTURE_DIR), 'utf8'));
const FROZEN_BINDINGS = JSON.parse(readFileSync(new URL('bindings.json', FIXTURE_DIR), 'utf8'));

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

let tempDir: string;
let cloudflarePlugin: CloudflarePluginModule;
let sendgridPlugin: SendGridPluginModule;

beforeEach(async () => {
  SqliteAdapter.resetInstance();
  tempDir = mkdtempSync(path.join(tmpdir(), 'hv-legacy-railway-upgrade-'));
  SqliteAdapter.getInstance(path.join(tempDir, 'test.db')).migrate();
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '1');
  cloudflarePlugin = await registerCloudflarePluginForTest();
  sendgridPlugin = await registerSendGridPluginForTest();
});

afterEach(() => {
  unregisterCloudflarePluginForTest();
  unregisterSendGridPluginForTest();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  SqliteAdapter.resetInstance();
  rmSync(tempDir, { recursive: true, force: true });
});

async function makeClient() {
  const { createServer } = await import('../../server.js');
  const server = createServer();
  const client = new Client({ name: 'legacy-upgrade-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    async call(name: string, args: Record<string, unknown>) {
      const result = await client.callTool({ name, arguments: args });
      return parseToolEnvelope(result) as Record<string, any>;
    },
    async close() {
      await client.close();
      await server.close();
    },
  };
}

function seedLegacyRailwayApp() {
  const connections = new ConnectionRepository();
  const addVerified = (provider: string, credentials: Record<string, string>) => {
    const conn = connections.create({
      provider,
      credentialsEncrypted: getSecretStore().encryptObject(credentials),
    });
    connections.updateStatus(conn.id, 'verified');
  };
  addVerified('railway', { apiToken: 'railway-token' });
  addVerified('github', { apiToken: 'gh-token', login: 'acme', packageReadToken: 'gh-package-token' });
  addVerified('sendgrid', { apiKey: 'sg-key' });
  addVerified('cloudflare', { apiToken: 'cf-token', accountId: 'cf-acct' });

  const project = new ProjectRepository().create({
    name: FROZEN_SPEC.project,
    defaultPlatform: 'railway',
    gitRemoteUrl: FROZEN_SPEC.gitRemoteUrl,
  });
  new SpecStore().replace(project, FROZEN_SPEC);
  const serviceRepo = new ServiceRepository();
  serviceRepo.create({ projectId: project.id, name: 'web', buildConfig: { runtime: FROZEN_SPEC.runtime }, envVarSpec: {} });
  serviceRepo.create({ projectId: project.id, name: 'worker', buildConfig: { runtime: FROZEN_SPEC.runtime }, envVarSpec: {} });

  const envRepo = new EnvironmentRepository();
  const stagingEnv = envRepo.create({
    projectId: project.id,
    name: 'staging',
    platformBindings: structuredClone(FROZEN_BINDINGS.environments.staging.platformBindings),
  });
  const productionEnv = envRepo.create({
    projectId: project.id,
    name: 'production',
    platformBindings: structuredClone(FROZEN_BINDINGS.environments.production.platformBindings),
  });

  const { targets, migrationFor } = resolveBranchDeployTargets(project);
  const stagingTarget = targets.find((t) => t.environmentName === 'staging')!;
  const productionTarget = targets.find((t) => t.environmentName === 'production')!;
  // Historical staging workflow was generated with push deploys enabled before `production` was required.
  const legacyStagingTarget = { ...stagingTarget, kind: 'staging' as const, autoDeployOnPush: true };
  const stagingWorkflow = buildBranchDeployWorkflow('railway', legacyStagingTarget, migrationFor(legacyStagingTarget));
  const productionWorkflow = buildBranchDeployWorkflow('railway', productionTarget, migrationFor(productionTarget));

  const syncedHashes = {
    RAILWAY_API_TOKEN: sha256('railway-token'),
    IMAGE_REGISTRY_USERNAME: sha256('acme'),
    IMAGE_REGISTRY_TOKEN: sha256('gh-package-token'),
  };
  const syncedSecrets = ['RAILWAY_API_TOKEN', 'IMAGE_REGISTRY_USERNAME', 'IMAGE_REGISTRY_TOKEN'];

  envRepo.updatePlatformBindings(stagingEnv.id, {
    ...(stagingEnv.platformBindings as Record<string, unknown>),
    ci: {
      deployBranch: {
        [stagingWorkflow.path]: {
          contentHash: workflowFilesContentHash([{ path: stagingWorkflow.path, content: stagingWorkflow.content }]),
          inputHash: githubActionsWorkflowInputHash({ provider: 'railway', target: legacyStagingTarget, migration: migrationFor(legacyStagingTarget) }),
          syncedEnvironmentSecrets: syncedSecrets,
          syncedEnvironmentSecretHashes: syncedHashes,
        },
      },
    },
  });
  envRepo.updatePlatformBindings(productionEnv.id, {
    ...(productionEnv.platformBindings as Record<string, unknown>),
    ci: {
      deployBranch: {
        [productionWorkflow.path]: {
          contentHash: workflowFilesContentHash([{ path: productionWorkflow.path, content: productionWorkflow.content }]),
          inputHash: githubActionsWorkflowInputHash({ provider: 'railway', target: productionTarget, migration: migrationFor(productionTarget) }),
          syncedEnvironmentSecrets: syncedSecrets,
          syncedEnvironmentSecretHashes: syncedHashes,
        },
      },
    },
  });

  return { project, stagingWorkflow, productionWorkflow };
}

function observedRailwayFor(envName: 'staging' | 'production'): ObservedState {
  const envSpec = FROZEN_SPEC.environments[envName];
  const bindings = FROZEN_BINDINGS.environments[envName].platformBindings;
  const domain = envSpec.domain as string;
  const envVarHashes = Object.fromEntries([
    ...Object.entries(envSpec.envVars as Record<string, string>).map(([k, v]) => [k, hashEnvValue(v)]),
    ['SENDGRID_API_KEY', hashEnvValue('sg-key')],
  ]);
  const envVarKeys = Object.keys(envVarHashes);
  return {
    provider: 'railway',
    observedAt: new Date().toISOString(),
    projectExists: true,
    projectId: bindings.projectId,
    environmentId: bindings.environmentId,
    completeness: { project: 'complete', environment: 'complete', services: 'complete' },
    services: [
      {
        name: 'web',
        externalId: bindings.services.web.serviceId,
        workloadKind: 'web',
        status: 'running',
        url: bindings.services.web.url,
        customDomains: [domain],
        customDomainStatus: {
          [domain]: {
            providerDomainId: bindings.domainDns.providerDomainId,
            providerVerified: true,
            dnsConfigured: true,
            certificateStatus: 'CERTIFICATE_STATUS_TYPE_VALID',
            dnsRecords: [
              { name: domain, type: 'DNS_RECORD_TYPE_CNAME', value: 'web.up.railway.app.', purpose: 'DNS_RECORD_PURPOSE_TRAFFIC_ROUTE' },
            ],
          },
        },
        config: { startCommand: 'npm start', healthCheckPath: '/api/health', public: true },
        sourceState: 'disconnected',
        envVarKeys,
        envVarHashes,
      },
      {
        name: 'worker',
        externalId: bindings.services.worker.serviceId,
        workloadKind: 'worker',
        status: 'running',
        customDomains: [],
        config: { startCommand: 'npm run worker', public: false },
        sourceState: 'disconnected',
        envVarKeys,
        envVarHashes,
      },
    ],
    databases: [],
    partial: false,
    warnings: [],
  };
}

function mockHealthyLegacyIntegrations(
  stagingWorkflow: { path: string; content: string },
  productionWorkflow: { path: string; content: string },
  appliedHashes: Record<string, string>
) {
  vi.spyOn(PlanService.prototype, 'observeEnvironment').mockImplementation(async (_project, env) => ({
    observed: observedRailwayFor((env?.name as 'staging' | 'production') ?? 'staging'),
    warnings: [],
  }));
  vi.spyOn(GitHubAdapter.prototype, 'getRepository').mockResolvedValue({ default_branch: 'main' });
  vi.spyOn(GitHubAdapter.prototype, 'listEnvironmentSecrets').mockResolvedValue([
    'RAILWAY_API_TOKEN', 'IMAGE_REGISTRY_USERNAME', 'IMAGE_REGISTRY_TOKEN',
  ]);
  vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockImplementation(async (_owner, _repo, filePath) => {
    if (filePath === '.hypervibe/spec.json') return JSON.stringify(FROZEN_SPEC);
    if (filePath === stagingWorkflow.path) return stagingWorkflow.content;
    if (filePath === productionWorkflow.path) return productionWorkflow.content;
    return null;
  });
  const envVars: Record<string, string> = {
    'staging:HYPERVIBE_APPLIED_SPEC_HASH': appliedHashes.staging ?? '0'.repeat(64),
    'production:HYPERVIBE_APPLIED_SPEC_HASH': appliedHashes.production ?? '0'.repeat(64),
  };
  vi.spyOn(GitHubAdapter.prototype, 'getEnvironmentVariable').mockImplementation(async (_owner, _repo, envName, name) => {
    const key = `${envName}:${name}`;
    return Object.hasOwn(envVars, key) ? { name, value: envVars[key]! } : null;
  });
  vi.spyOn(GitHubAdapter.prototype, 'setEnvironmentVariable').mockImplementation(async (_owner, _repo, envName, name, value) => {
    envVars[`${envName}:${name}`] = value;
    if (name === 'HYPERVIBE_APPLIED_SPEC_HASH') {
      appliedHashes[envName] = value;
    }
  });
  vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({
    success: true, login: 'acme', scopes: ['repo', 'workflow'],
  });
  vi.spyOn(sendgridPlugin.SendGridAdapter.prototype, 'listDomainAuthentications').mockResolvedValue([
    {
      id: 32041235,
      domain: 'staging.legacy-app.example.com',
      subdomain: 'em1',
      username: 'acme',
      default: false,
      legacy: false,
      valid: true,
      dns: { dkim1: { host: 's1._domainkey.staging.legacy-app.example.com', type: 'cname', data: 's1.domainkey.u1.wl.sendgrid.net', valid: true } },
    },
    {
      id: 32041236,
      domain: 'legacy-app.example.com',
      subdomain: 'em2',
      username: 'acme',
      default: true,
      legacy: false,
      valid: true,
      dns: { dkim1: { host: 's1._domainkey.legacy-app.example.com', type: 'cname', data: 's1.domainkey.u2.wl.sendgrid.net', valid: true } },
    },
  ]);
  vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'listZones').mockResolvedValue([
    { id: 'cf-zone-1', name: 'legacy-app.example.com', status: 'active', paused: false, type: 'full', name_servers: ['ns1.cloudflare.com'] },
  ]);
  vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'listDnsRecords').mockResolvedValue([
    { id: 'cf-rec-1', zone_id: 'cf-zone-1', type: 'CNAME', name: 's1._domainkey.staging.legacy-app.example.com', content: 's1.domainkey.u1.wl.sendgrid.net', proxied: false, proxiable: false, ttl: 1, created_on: '2026-08-05T23:00:00Z', modified_on: '2026-08-05T23:00:00Z' },
    { id: 'cf-rec-2', zone_id: 'cf-zone-1', type: 'CNAME', name: 's1._domainkey.legacy-app.example.com', content: 's1.domainkey.u2.wl.sendgrid.net', proxied: false, proxiable: false, ttl: 1, created_on: '2026-08-05T23:00:00Z', modified_on: '2026-08-05T23:00:00Z' },
  ]);
}

describe('frozen legacy Railway app upgrade compatibility (DG-137)', () => {
  it('reconciles a stale applied contract hash on staging and production without forcing environment.dns adoption', async () => {
    const { project, stagingWorkflow, productionWorkflow } = seedLegacyRailwayApp();
    const appliedHashes: Record<string, string> = {
      staging: '0'.repeat(64),
      production: '1'.repeat(64),
    };
    mockHealthyLegacyIntegrations(stagingWorkflow, productionWorkflow, appliedHashes);
    const trigger = vi.spyOn(GitHubAdapter.prototype, 'triggerWorkflow').mockResolvedValue();

    const t = await makeClient();

    let expectedTriggers = 0;
    for (const env of ['staging', 'production'] as const) {
      const workflowPath = env === 'staging' ? stagingWorkflow.path : productionWorkflow.path;

      // 1. hv_status surfaces the stale applied hash rather than claiming inSync or crashing on missing environment.dns.
      const beforeStatus = await t.call('hv_status', { project: project.name, env });
      expect(beforeStatus.ok).toBe(true);
      expect(beforeStatus.data.inSync).toBe(false);
      expect(beforeStatus.data.deploySource.ci.appliedContract).toBe('needs-sync');

      // 2. hv_ci_trigger fails fast before dispatching a doomed run.
      const blocked = await t.call('hv_ci_trigger', { project: project.name, definition: workflowPath, ref: 'main' });
      expect(blocked.ok).toBe(false);
      expect(blocked.error.code).toBe('VALIDATION');
      expect(trigger).toHaveBeenCalledTimes(expectedTriggers);

      // 3. hv_plan and hv_apply succeed without requiring environment.dns on already-verified legacy domains.
      const plan = await t.call('hv_plan', { project: project.name, env });
      expect(plan.ok, plan.error?.message).toBe(true);
      expect(plan.data.scope).toBe('full');
      expect(plan.data.actions).toContainEqual(expect.objectContaining({
        id: `ci:github-actions:${env}:applied-spec-hash`,
        type: 'update',
      }));

      const apply = await t.call('hv_apply', { project: project.name, planId: plan.data.planId });
      expect(apply.ok, apply.error?.message).toBe(true);
      expect(apply.data.applied).toBe(true);
      expect(appliedHashes[env]).toBe(environmentDeploymentContractHash(FROZEN_SPEC, env));

      // 4. hv_ci_trigger now dispatches cleanly.
      const dispatched = await t.call('hv_ci_trigger', { project: project.name, definition: workflowPath, ref: 'main' });
      expect(dispatched.ok, dispatched.error?.message).toBe(true);
      expectedTriggers += 1;
      expect(trigger).toHaveBeenCalledTimes(expectedTriggers);
    }
    expect(trigger).toHaveBeenCalledTimes(2);
    await t.close();
  });

  it('guides legacy staging specs to deploy.autoDeploy=true or production=false when a workflow refresh would drop push deploys', async () => {
    const { project, stagingWorkflow, productionWorkflow } = seedLegacyRailwayApp();
    const appliedHashes = {
      staging: environmentDeploymentContractHash(FROZEN_SPEC, 'staging'),
      production: environmentDeploymentContractHash(FROZEN_SPEC, 'production'),
    };
    mockHealthyLegacyIntegrations(stagingWorkflow, productionWorkflow, appliedHashes);
    // Simulate a legacy staging workflow whose recorded inputHash predates the current renderer revision.
    const envRepo = new EnvironmentRepository();
    const stagingEnv = envRepo.findByProjectAndName(project.id, 'staging')!;
    const bindings = structuredClone(stagingEnv.platformBindings as Record<string, any>);
    bindings.ci.deployBranch[stagingWorkflow.path].inputHash = 'a'.repeat(64);
    envRepo.updatePlatformBindings(stagingEnv.id, bindings);

    const t = await makeClient();
    const firstPlan = await t.call('hv_plan', { project: project.name, env: 'staging' });
    expect(firstPlan.ok, firstPlan.error?.message).toBe(true);
    expect(firstPlan.data.scope).toBe('managed-ci-publication');
    const pubAction = firstPlan.data.actions.find((a: { id: string }) => a.id === 'ci:github-actions:staging:deploy-branch');
    expect(pubAction?.reason).toContain('pushing code will no longer deploy to “staging”');
    expect(pubAction?.reason).toContain('deploy.autoDeploy=true');
    expect(pubAction?.reason).toContain('production=false');

    // Each documented remedy independently preserves automatic push deploys on staging.
    const specWithProductionFalse = structuredClone(FROZEN_SPEC);
    specWithProductionFalse.environments.staging.production = false;
    new SpecStore().replace(project, specWithProductionFalse);

    const planWithProductionFalse = await t.call('hv_plan', { project: project.name, env: 'staging' });
    expect(planWithProductionFalse.ok).toBe(true);
    const actionWithProductionFalse = planWithProductionFalse.data.actions.find(
      (a: { id: string }) => a.id === 'ci:github-actions:staging:deploy-branch'
    );
    expect(actionWithProductionFalse?.reason ?? '').not.toContain('no longer deploy');

    const specWithAutoDeployTrue = structuredClone(FROZEN_SPEC);
    specWithAutoDeployTrue.environments.staging.deploy.autoDeploy = true;
    new SpecStore().replace(project, specWithAutoDeployTrue);

    const planWithAutoDeployTrue = await t.call('hv_plan', { project: project.name, env: 'staging' });
    expect(planWithAutoDeployTrue.ok).toBe(true);
    const actionWithAutoDeployTrue = planWithAutoDeployTrue.data.actions.find(
      (a: { id: string }) => a.id === 'ci:github-actions:staging:deploy-branch'
    );
    expect(actionWithAutoDeployTrue?.reason ?? '').not.toContain('no longer deploy');
    await t.close();
  });
});
