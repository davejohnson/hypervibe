import { startLocalReviewServer } from '../local-review-server.js';
import { withCommandReview } from '../command-review.js';
import { registerCoreTools } from '../../tools/core.tools.js';
import { registerHvMigrateTools } from '../../tools/hv-migrate.tools.js';
import * as migration from '../migrate.js';
import { LocalReviewCatalog } from '../../adapters/storage/local-review-catalog.js';
import * as reviewService from '../local-review-service.js';
import { formatCommandResult } from '../presentation.js';
import { browserApprovedRunActions } from '../browser-approved-run.js';
import { registerHvDevxTools } from '../../tools/hv-devx.tools.js';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { configurationDigest, engineStatePaths } from '../../adapters/engine/opentofu/workspace.js';
import { OPENTOFU_VERSION } from '../../adapters/engine/opentofu/versions.js';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  registerImperativeFixtureProvider,
  unregisterImperativeFixtureProvider,
} from '../../test/imperative-fixture-provider.js';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { createCommandContext } from '../context.js';
import * as commandsModule from '../commands.js';
import { migrateEnvironment } from '../migrate.js';
import { launchEnvironment } from '../launch.js';
import { CommandRegistry } from '../commands.js';
import { registerHvLaunchTools } from '../../tools/hv-launch.tools.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { applyProjectCareDefaults } from '../../domain/spec/project-care.js';
import { gcpEngine } from '../cloud-engines.js';
import * as infrastructure from '../infrastructure-engine.js';
import { buildCiReleaseConfiguration, ciWorkloadIdentityProvider, ciReleaseIdentity, scopedCiId } from '../../adapters/providers/gcp/tofu/gcp-ci.backend.js';
import { gcpRuntimeEmail } from '../gcp-environment-runtime.js';
import * as setup from '../../domain/services/gcp-project-setup.service.js';
import * as ciAccess from '../infrastructure-engine-ci.js';
import * as repository from '../local-repository.js';
import * as github from '../../domain/services/github-ops.service.js';
import * as dnsDiscovery from '../../adapters/dns-observation/discover-zone.js';
import * as dnsHosting from '../dns-hosting.js';
import * as engineSecrets from '../engine-secrets.js';
import * as cloudPrepare from '../../domain/services/cloud-prepare.js';
import * as preparation from '../../domain/services/cloud-prepare.execute.js';
import { CloudRunAdapter } from '../../adapters/providers/gcp/cloudrun.adapter.js';
import { canonicalJsonSha256 } from '../../lib/canonical-json.js';
import { PlanService } from '../../domain/plan/plan.service.js';
import type { PlanAction } from '../../domain/plan/plan.types.js';
import { recordEnginePlan } from '../engine-shared.js';
import { runCli } from '../../interfaces/cli/run.js';
import { registerCommandRegistry } from '../../interfaces/mcp/adapter.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  registerCloudflarePluginForTest,
  unregisterCloudflarePluginForTest,
} from '../../test/cloudflare-plugin-fixture.js';

let directory: string;
beforeEach(async () => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-launch-plan-'));
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'test.db')).migrate();
  await registerCloudflarePluginForTest();
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Network forbidden in saved-plan regression'); }));
});
afterEach(() => { unregisterCloudflarePluginForTest(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); SqliteAdapter.resetInstance(); rmSync(directory, { recursive: true, force: true }); });
function fixture(secrets: Record<string, unknown> = {}) {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'saved-launch', defaultPlatform: 'cloudrun' });
  const environment = ctx.repos.environments.create({ projectId: project.id, name: 'staging' });
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, secrets, environments: { staging: { hosting: { provider: 'cloudrun' }, services: { web: {} } } } });
  new ProjectSpecRepository().insert(project.id, 1, spec);
  const commands = new CommandRegistry(); registerHvLaunchTools(commands, ctx);
  vi.spyOn(infrastructure, 'engineGcpAdapter').mockImplementation(async (_project, target) => {
    const projectId = (typeof target === 'string' ? target : target?.gcpProjectId) ?? 'example-customer-preview';
    const adapter = new CloudRunAdapter();
    vi.spyOn(adapter, 'engineConnection').mockReturnValue({ projectId, credentials: '{}', runtimeServiceAccountEmail: `runtime@${projectId}.iam.gserviceaccount.com` });
    return adapter;
  });
  vi.spyOn(cloudPrepare, 'isCloudPreparedForRegion').mockReturnValue(true);
  const apply = vi.spyOn(infrastructure, 'applyInfrastructureEngine').mockResolvedValue({ kind: 'blocked', reason: 'SAVED_APPLY_REACHED' });
  const plan = vi.spyOn(infrastructure, 'planInfrastructureEngine');
  const saved = (reason: string, revision = 1, envName = 'staging') => {
    const action: PlanAction = { id: 'secret:JWT_SECRET', type: 'create', resource: { kind: 'secret', name: 'JWT_SECRET', provider: 'gcp' }, verified: true, billable: true, reason,
      metadata: { operation: infrastructure.ENGINE_SECRET_OPERATION, gcpProjectId: 'demo-project' } };
    const run = ctx.repos.runs.create({ projectId: project.id, environmentId: environment.id, type: 'plan', plan: {
      kind: 'hv_plan', scope: 'infrastructure-engine', environmentName: envName, specRevision: revision, observedFingerprint: null, actions: [action], engine: { planId: `artifact-${reason}` },
    } });
    return { planRunId: run.id, environmentName: envName, specRevision: revision, actions: [action], confirmActions: [action.id], warnings: [] };
  };
  return { ctx, project, spec, commands, saved, plan, apply };
}

describe('launch exact saved-plan approval', () => {
  it('keeps external names in HTTPS readiness without asking for their DNS credentials', async () => {
    const f = fixture();
    const hostname = 'example.org';
    const external = 'client.studio.example';
    f.spec.environments.staging.googleHttpsLoadBalancer = { hostname, externalHostnames: [external], service: 'web',
      dns: { provider: 'cloudflare', zone: { id: 'zone', name: hostname, accountId: 'owner' } } };
    new ProjectSpecRepository().insert(f.project.id, 2, f.spec);
    const discover = vi.spyOn(dnsDiscovery, 'discoverDnsZone').mockResolvedValue({ message: 'missing zone' });
    f.plan.mockResolvedValue({ planRunId: 'plan', environmentName: 'staging', specRevision: 2, actions: [], warnings: [], confirmActions: [],
      customDomains: [{ name: hostname, status: 'serving' }, { name: external, status: 'pending' }] });
    vi.spyOn(infrastructure, 'releaseEngineServices').mockResolvedValue({ applyRunId: 'apply',
      results: [{ service: 'web', status: 'released', url: 'https://web.example.run.app', message: 'released' }] });
    const launched = await f.commands.execute('hv_launch', { project: f.project.name, env: 'staging' });
    expect(discover).not.toHaveBeenCalled();
    expect(launched.data).toMatchObject({ status: 'live', primaryUrl: 'https://example.org',
      domains: [{ name: hostname, status: 'serving' }, { name: external, status: 'certificate_pending' }] });
  });

  it.each(['serving', 'pending'] as const)('picks the live link and next step when the Google HTTPS frontend is %s', async status => {
    const f = fixture();
    const hostname = 'example.org';
    const url = 'https://web.example.run.app';
    f.spec.environments.staging.googleHttpsLoadBalancer = { hostname, service: 'web',
      dns: { provider: 'cloudflare', zone: { id: 'zone', name: hostname, accountId: 'owner' } } };
    new ProjectSpecRepository().insert(f.project.id, 2, f.spec);
    f.plan.mockResolvedValue({ actions: [], customDomains: [{ name: hostname, status }] } as never);
    vi.spyOn(infrastructure, 'releaseEngineServices').mockResolvedValue({ results: [{ service: 'web', status: 'released', url }] } as never);
    const launched = await f.commands.execute('hv_launch', { project: f.project.name, env: 'staging' });
    const primaryUrl = status === 'serving' ? `https://${hostname}` : url;
    expect(launched.data).toMatchObject({ status: 'live', primaryUrl, urls: { web: url } });
    expect(launched.hint).toContain(`live at ${primaryUrl}`);
    if (status === 'pending') {
      expect(launched.hint).toContain('HTTPS is still pending');
      expect(launched.data).not.toHaveProperty('suggestedCall');
      return;
    }
    expect(launched.data).toMatchObject({ status: 'live', domains: [{ name: hostname, status: 'serving' }],
      suggestedCall: { command: 'hv_plan', input: { scope: 'domain-redirects' } } });
  });

  it.each([true, false])('offers a separate file backup check after launch when project backups are %s', async backups => {
    const f = fixture();
    const spec = projectSpecSchema.parse({ ...f.spec, projectCare: { backups }, environments: { staging: {
      ...f.spec.environments.staging, storage: { uploads: { provider: 'gcs', type: 'bucket', region: 'us-central1', injectInto: [] } },
    } } });
    await applyProjectCareDefaults(spec, null, async () => undefined);
    new ProjectSpecRepository().insert(f.project.id, 2, spec);
    vi.spyOn(CloudRunAdapter.prototype, 'engineConnection').mockReturnValue({ projectId: 'fixture-project', credentials: '{}' });
    vi.spyOn(cloudPrepare, 'isCloudPreparedForStorage').mockReturnValue(true);
    const observe = vi.spyOn(gcpEngine, 'observeBucketBackup');
    const plan = vi.spyOn(gcpEngine, 'planBucketBackups');
    const url = 'https://web.example.run.app';
    f.plan.mockResolvedValue({ actions: [], warnings: [] } as never);
    vi.spyOn(infrastructure, 'releaseEngineServices').mockResolvedValue({ results: [{ service: 'web', status: 'released', url }] } as never);
    const input = { project: f.project.name, env: 'staging' };
    const launched = await f.commands.execute('hv_launch', input);
    expect(launched.data).toMatchObject({ status: 'live', primaryUrl: url });
    expect(launched.hint).toContain(url);
    expect(observe).not.toHaveBeenCalled();
    expect(plan).not.toHaveBeenCalled();
    if (!backups) {
      expect(launched.next).toEqual(['hv_health', 'hv_logs']);
      expect(launched.hint).not.toContain('backup');
      return;
    }
    expect(launched.next?.[0]).toBe('hv_status');
    expect(launched.hint).toMatch(/hv_status.*uploads.*hv_plan scope="backups".*separate approval/i);
    registerCoreTools(f.commands, f.ctx);
    observe.mockResolvedValueOnce(undefined).mockResolvedValueOnce({
      source: 'uploads-id', archive: 'archive-id', latestAt: new Date().toISOString(),
    });
    for (const status of ['unknown', 'current']) {
      expect(await f.commands.execute('hv_status', input)).toMatchObject({
        data: { nativeBackups: { buckets: [{ storageName: 'uploads', status }] } },
      });
    }
    expect(plan).not.toHaveBeenCalled();
  });

  const currentProject = 'example-customer-preview';
  const otherProject = 'example-customer-live';
  const repo = 'example/shop';
  function ciFixture(hosts: Record<string, string | null>) {
    const f = fixture();
    const staging = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'staging')!;
    f.ctx.repos.environments.updatePlatformBindings(staging.id, { provider: 'cloudrun', projectId: currentProject, environmentId: 'us-central1' });
    const app = { services: { web: {} }, deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' } };
    const spec = projectSpecSchema.parse({ version: 1, project: f.project.name, gitRemoteUrl: 'https://github.com/example/shop.git',
      environments: Object.fromEntries(Object.entries(hosts).map(([name, id]) => [name, { ...app, hosting: { provider: 'cloudrun', ...(id && { gcpProjectId: id }) } }])),
    });
    new ProjectSpecRepository().insert(f.project.id, 2, spec);
    f.plan.mockResolvedValue({ actions: [] } as never);
    vi.spyOn(repository, 'localRepositoryFor').mockReturnValue(directory);
    vi.spyOn(infrastructure, 'releaseEngineServices').mockResolvedValue({ results: [{ service: 'web', status: 'released' }] } as never);
    vi.spyOn(infrastructure, 'resolveEngineContext').mockResolvedValue({ environment: f.ctx.repos.environments.findByProjectAndName(f.project.id, 'staging'), gcpProjectId: currentProject,
      runtimeServiceAccountEmail: 'runtime@' + currentProject + '.iam.gserviceaccount.com', region: 'us-central1' } as never);
    vi.spyOn(github, 'getGitHubAdapter').mockReturnValue({ adapter: { getRepository: async () => ({ full_name: repo, id: 123 }) } } as never);
    vi.spyOn(preparation, 'getDefaultAdminAccessToken').mockResolvedValue('fixture-token');
    const grant = vi.spyOn(ciAccess, 'grantCiReleaseAccess').mockResolvedValue({ success: true, actions: [] } as never);
    return { ...f, spec, grant, launch: () => f.commands.execute('hv_launch', { project: f.project.name, env: 'staging' }) };
  }
  it.each(['verified', 'missing', 'different ID', 'different release'])('checks local transfer proof before planning for a new GitHub owner (%s)', async proof => {
    const f = ciFixture({ staging: currentProject });
    const env = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'staging');
    if (!env) throw new Error('Expected a staging environment');
    const repository = 'start/shop';
    const region = 'us-central1';
    const store = { provider: 'gcp', project: currentProject, region,
      bucket: 'hv-state-' + canonicalJsonSha256([repository, f.project.name, currentProject, region]).slice(0, 24) };
    const identity = { project: f.project.id, environment: env.id, repository, store };
    const ci = { repository, trust: proof === 'different release' ? 'x'.repeat(64) : 'fb4909f44b5f44f4775d61448ddd8307d692b8129f526ef60566192a15a5fa46',
      provider: 'projects/123456789/locations/global/workloadIdentityPools/hypervibe-github/providers/github',
      releaseIdentity: 'hypervibe-release@' + currentProject + '.iam.gserviceaccount.com' };
    f.ctx.repos.environments.updatePlatformBindings(env.id, {
      projectState: { ...identity, version: 1, stage: 'active', partitions: [{ environmentId: env.id, partition: 'environment' }] },
      ...(proof !== 'missing' && { githubTransfer: { repository: repo, repositoryId: proof === 'different ID' ? 999 : 123, store: canonicalJsonSha256(identity) } }),
      engine: { kind: 'opentofu', ci }, services: { web: { serviceId: 'running-web' } },
    });
    const result = await f.commands.execute('hv_launch', { project: f.project.name, env: 'staging', stopAfter: 'ci-workflow' });
    if (proof === 'verified') {
      expect(result.data).toMatchObject({ status: 'needs_access' });
      expect(f.grant).toHaveBeenCalledWith(expect.objectContaining({ transferredFrom: repository, repository: repo, repositoryId: '123', authorization: { mode: 'preview' } }));
    } else {
      expect(f.grant).not.toHaveBeenCalled();
      expect(preparation.getDefaultAdminAccessToken).not.toHaveBeenCalled();
    }
    expect(infrastructure.releaseEngineServices).not.toHaveBeenCalled();
  });
  it.each([false, true])('records all shared release receipts together and reuses them on the next launch (concurrent change %s)', async conflict => {
    const f = ciFixture({ staging: currentProject, second: currentProject });
    const repository = 'start/shop';
    const region = 'us-central1';
    const provider = 'projects/123456789/locations/global/workloadIdentityPools/hypervibe-github/providers/github';
    const releaseIdentity = 'hypervibe-release@' + currentProject + '.iam.gserviceaccount.com';
    const store = { provider: 'gcp', project: currentProject, region,
      bucket: 'hv-state-' + canonicalJsonSha256([repository, f.project.name, currentProject, region]).slice(0, 24) };
    f.ctx.repos.environments.create({ projectId: f.project.id, name: 'second' });
    for (const env of f.ctx.repos.environments.findByProjectId(f.project.id)) {
      const identity = { project: f.project.id, environment: env.id, repository, store };
      const ci = { repository, provider, releaseIdentity, trust: 'a5fa8ff7724554f35a7ab2515a5a959887996e1241b7cc8d2d5cc501d58a5e7c' };
      f.ctx.repos.environments.updatePlatformBindings(env.id, {
        provider: 'cloudrun', projectId: currentProject, environmentId: region,
        projectState: { ...identity, version: 1, stage: 'active', partitions: [{ environmentId: env.id, partition: 'environment' }] },
        githubTransfer: { repository: repo, repositoryId: 123, store: canonicalJsonSha256(identity) },
        engine: { kind: 'opentofu', ci }, services: { web: { serviceId: 'running-web' } },
      });
    }
    const launch = () => f.commands.execute('hv_launch', { project: f.project.name, env: 'staging', stopAfter: 'ci-workflow' });
    f.grant.mockImplementationOnce(async () => {
      if (conflict) {
        const other = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'staging')!;
        f.ctx.repos.environments.updatePlatformBindings(other.id, { services: { web: { serviceId: 'new-web' } } });
      }
      return { success: true, mode: 'preview', ciReleaseAlreadyCurrent: true, actions: [], projectNumber: '123456789', provider, releaseIdentity };
    });
    const result = await launch();
    if (conflict) {
      expect(JSON.stringify(result)).toContain('binding changed during the transfer');
      for (const env of f.ctx.repos.environments.findByProjectId(f.project.id))
        expect(env.platformBindings.engine).toMatchObject({ ci: { repository } });
      expect(f.ctx.repos.environments.findByProjectAndName(f.project.id, 'staging')?.platformBindings.services)
        .toEqual({ web: { serviceId: 'new-web' } });
      return;
    }
    expect(result, JSON.stringify(result)).toMatchObject({ data: { status: 'ready' } });
    for (const env of f.ctx.repos.environments.findByProjectId(f.project.id)) {
      expect(env.platformBindings.engine).toMatchObject({ ci: { repository: repo, provider, releaseIdentity,
        trust: '08e7a2fcf81988d068164d8b678dc7ab5b9410bc1e06635f7327344dc0e12300' } });
    }
    vi.spyOn(ciAccess, 'matchesAppliedCiReleaseAccess').mockReturnValue(true);
    expect(await launch()).toMatchObject({ data: { status: 'ready' } });
    expect(f.grant).toHaveBeenCalledOnce();
    expect(preparation.getDefaultAdminAccessToken).toHaveBeenCalledOnce();
  });
  it('previews and applies only the reviewed Google release workflow access for an existing app', async () => {
    const f = ciFixture({ staging: currentProject });
    const env = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'staging')!;
    f.ctx.repos.environments.updatePlatformBindings(env.id, { provider: 'cloudrun', projectId: currentProject,
      environmentId: 'us-central1', engine: { kind: 'opentofu' }, services: { web: { serviceId: 'running-web' } } });
    const launch = (inputs: Record<string, unknown>) => f.commands.execute('hv_launch', { project: f.project.name, env: 'staging', ...inputs });
    const planId = 'setup-fixture-ci-review';
    f.grant.mockResolvedValueOnce({ actions: [], planId } as never);
    const preview = await launch({stopAfter: 'ci-workflow'});
    expect(preview.data).toMatchObject({status: 'needs_access', accessId: 'ci-release', grants: {planId}});
    expect(preview.hint).toContain('browserAccess=ci-release');
    expect(preview.agentInstruction?.message).toContain('stopAfter=ci-workflow');
    expect(f.grant).toHaveBeenLastCalledWith(expect.objectContaining({ authorization: { mode: 'preview' },
      releases: [{ environmentName: 'staging', branch: 'main', autoDeploy: false }] }));
    expect(f.plan).not.toHaveBeenCalled();
    expect(infrastructure.releaseEngineServices).not.toHaveBeenCalled();
    expect((await launch({stopAfter: 'ci-workflow', approveAccess: ['ci-release']})).error?.message).toMatch(/browser approval/i);
    expect((await launch({approveAccess: ['ci-release']})).error?.message).toMatch(/browser approval/i);
    expect((await launch({stopAfter: 'infrastructure', browserAccess: 'ci-release', gcpSetupPlanId: planId})).error?.message).toMatch(/stopAfter=ci-workflow/i);
    const stored = vi.spyOn(LocalReviewCatalog.prototype, 'get').mockReturnValueOnce({report: {ciReleaseAccess: ['reviewed']} } as never);
    expect((await launch({browserAccess: 'storage', gcpSetupPlanId: planId})).error?.message).toMatch(/browserAccess=ci-release/i);
    stored.mockRestore();
    expect(f.grant).toHaveBeenCalledTimes(1);

    f.grant.mockResolvedValueOnce({ provider: ciWorkloadIdentityProvider('987654321'), releaseIdentity: ciReleaseIdentity(currentProject) } as never);
    // A browser continuation remains setup-only even when the caller leaves out stopAfter.
    const result = await launch({browserAccess: 'ci-release', gcpSetupPlanId: planId});
    expect(result.data, JSON.stringify(result)).toMatchObject({status: 'ready', phase: 'ci-workflow', ciWorkflow: {branch: 'main'}});
    expect(f.grant).toHaveBeenLastCalledWith(expect.objectContaining({ authorization: { mode: 'browser_approval', planId } }));
    expect(f.plan).not.toHaveBeenCalled();
    expect(infrastructure.releaseEngineServices).not.toHaveBeenCalled();
  });
  it.each(['aws', 'azure'] as const)('offers a review for missing %s workflow bindings and stops on unreadable bindings', async provider => {
    const f = ciFixture({ staging: null });
    f.spec.environments.staging.hosting.provider = provider;
    new ProjectSpecRepository().insert(f.project.id, 3, f.spec);
    const input = { project: f.project.name, env: 'staging', stopAfter: 'ci-workflow' };
    expect(await f.commands.execute('hv_launch', input)).toMatchObject({ ok: false, agentInstruction: { action: 'continue' },
      error: { details: { suggestedCall: { command: 'hv_plan', input: { project: f.project.name, env: 'staging', scope: 'infrastructure' } } } } });
    const env = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'staging')!;
    f.ctx.repos.environments.updatePlatformBindings(env.id, { engineCi: { provider: 'invalid' } });
    expect(await f.commands.execute('hv_launch', input)).toMatchObject({ ok: false, agentInstruction: { action: 'stop_and_report' } });
    expect(infrastructure.releaseEngineServices).not.toHaveBeenCalled();
  });
  it.each([false, true])('does not grant release access without correctly bound Cloud Run workloads (wrong kind: %s)', async wrongKind => {
    const f = ciFixture({ staging: currentProject });
    if (wrongKind) {
      const env = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'staging')!;
      f.ctx.repos.environments.updatePlatformBindings(env.id, { provider: 'cloudrun', projectId: currentProject,
        environmentId: 'us-central1', engine: { kind: 'opentofu' }, services: { web: { jobName: 'wrong-kind' } } });
    }
    const result = await f.commands.execute('hv_launch', {project: f.project.name, env: 'staging', stopAfter: 'ci-workflow'});
    expect(result.error?.message).toMatch(/complete Cloud Run workload bindings/i);
    expect(result).toMatchObject({ ok: false, agentInstruction: { action: 'continue' }, next: ['hv_plan'],
      error: { details: { suggestedCall: { command: 'hv_plan', input: { project: f.project.name, env: 'staging', scope: 'infrastructure' } } } } });
    expect(f.grant).not.toHaveBeenCalled();
    expect(infrastructure.releaseEngineServices).not.toHaveBeenCalled();
  });
  it('publishes the preview workflow with the reviewed environment account and image repository', async () => {
    const f = ciFixture({ staging: currentProject });
    const env = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'staging')!;
    const scope = scopedCiId(env.id);
    const runtime = gcpRuntimeEmail(currentProject, env);
    const account = ciReleaseIdentity(currentProject, scope);
    const provider = ciWorkloadIdentityProvider('987654321', scope);
    f.spec.environments.staging!.deploy!.autoDeploy = true;
    new ProjectSpecRepository().insert(f.project.id, 3, f.spec);
    f.ctx.repos.environments.updatePlatformBindings(env.id, {
      gcpRuntime: { projectId: currentProject, email: runtime, queues: false, onDemand: false, ci: true },
      engine: { kind: 'opentofu' }, services: { web: { serviceId: 'preview-web' } },
    });
    vi.mocked(infrastructure.resolveEngineContext).mockResolvedValue({
      environment: env, gcpProjectId: currentProject, runtimeServiceAccountEmail: runtime, ciReleaseAccount: account, region: 'us-central1',
    } as never);
    f.grant.mockResolvedValue({ success: true, planId: 'scope-review', mode: 'confirm', projectNumber: '987654321',
      provider, releaseIdentity: account, imageRepository: scope });
    expect((await f.launch()).data).toMatchObject({ status: 'needs_access', accessId: 'ci-release' });
    const result = await f.commands.execute('hv_launch', { project: f.project.name, env: 'staging', browserAccess: 'ci-release', gcpSetupPlanId: 'scope-review' });
    expect(result.data, JSON.stringify(result)).toMatchObject({ status: 'ready', phase: 'ci-workflow', ciWorkflow: { changed: true, branch: 'main' } });
    expect(f.grant).toHaveBeenLastCalledWith(expect.objectContaining({ authorization: { mode: 'browser_approval', planId: 'scope-review' },
      scoped: { environmentId: env.id, region: 'us-central1' },
      runtimeServiceAccountEmail: runtime, releases: [{ environmentName: 'staging', branch: 'main', autoDeploy: true }],
    }));
    const workflow = readFileSync(path.join(directory, '.github/workflows/hypervibe-release-staging.yml'), 'utf8');
    expect(workflow).toContain(`service_account: ${account}`);
    expect(workflow).toContain(`workload_identity_provider: ${provider}`);
    expect(workflow).toContain(`/${scope}/staging-web`);
  });
  it.each([true, false])('keeps a new branch out of the shared release account (verified default: %s)', async verified => {
    const f = ciFixture({ staging: currentProject, partner: currentProject, standard: null, storefront: otherProject });
    f.ctx.repos.environments.create({ projectId: f.project.id, name: 'partner',
      platformBindings: { provider: 'cloudrun', projectId: currentProject, environmentId: 'us-central1' } });
    if (verified) {
      const connection = f.ctx.repos.connections.create({ provider: 'cloudrun', scope: repo, credentialsEncrypted: f.ctx.secretStore.encryptObject({ projectId: currentProject, credentials: JSON.stringify({ project_id: currentProject }) }) });
      f.ctx.repos.connections.updateStatus(connection.id, 'verified');
    }
    const result = await f.launch();
    expect(result.data, JSON.stringify(result)).toMatchObject({ status: 'needs_access' });
    expect(f.grant.mock.calls[0]![0].releases.map(r => r.environmentName)).toEqual(['partner', 'staging']);
  });
  it('uses each implicit environment’s portable Google project instead of inheriting the selected project', async () => {
    const f = ciFixture({ staging: null, partner: null, storefront: null, undecided: null });
    for (const [name, project] of Object.entries({ partner: currentProject, storefront: otherProject })) {
      const env = f.ctx.repos.environments.create({ projectId: f.project.id, name });
      const region = 'us-central1';
      f.ctx.repos.environments.updatePlatformBindings(env.id, { provider: 'cloudrun', projectState: {
        version: 1, stage: 'active', project: f.project.id, environment: env.id, repository: repo,
        store: { provider: 'gcp', project, region, bucket: 'hv-state-' + canonicalJsonSha256([repo, f.project.name, project, region]).slice(0, 24) },
        partitions: [{ partition: 'environment', environmentId: env.id }],
        googleOperator: { deployment: { email: 'deploy@' + project + '.iam.gserviceaccount.com', id: '123456789' },
          runtime: { email: 'runtime@' + project + '.iam.gserviceaccount.com', id: '987654321' } },
      } });
    }
    expect((await f.launch()).data).toMatchObject({ status: 'needs_access' });
    expect(f.grant.mock.calls[0]![0].releases.map(r => r.environmentName)).toEqual(['partner', 'staging']);
  });
  it('refuses a sibling declaration that contradicts its existing native Google project', async () => {
    const f = ciFixture({ staging: currentProject, storefront: currentProject });
    f.ctx.repos.environments.create({ projectId: f.project.id, name: 'storefront',
      platformBindings: { provider: 'cloudrun', projectId: otherProject, environmentId: 'us-central1' } });
    expect((await f.launch()).error).toMatchObject({ code: 'VALIDATION', message: expect.stringContaining('storefront') });
    expect(f.grant).not.toHaveBeenCalled();
    f.spec.environments.storefront!.hosting.gcpProjectId = otherProject;
    new ProjectSpecRepository().insert(f.project.id, 3, f.spec);
    expect((await f.launch()).data).toMatchObject({ status: 'needs_access' });
    expect(f.grant.mock.calls[0]![0].releases.map(r => r.environmentName)).toEqual(['staging']);
  });
  it('keeps a sibling with older engine state and no Google project binding out of a new trust grant', async () => {
    vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
    const f = ciFixture({ staging: currentProject, inherited: currentProject });
    const sibling = f.ctx.repos.environments.create({ projectId: f.project.id, name: 'inherited' });
    const paths = engineStatePaths({ provider: 'gcp', partition: 'environment', projectId: f.project.id, environmentId: sibling.id });
    mkdirSync(path.dirname(paths.statePath), { recursive: true });
    writeFileSync(paths.statePath, '{}');
    expect((await f.launch()).error?.message).toContain('inherited has existing OpenTofu state with no recorded Google Cloud project');
    expect(f.grant).not.toHaveBeenCalled();
  });
  it('previews incomplete Google CI trust changes again and reuses only confirmed access', async () => {
    vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
    const f = ciFixture({ staging: currentProject });
    const scope = (environmentName: string) => ({ environmentName, branch: 'main', autoDeploy: false });
    const releases = [scope('staging')];
    const number = '987654321';
    const old = { repository: repo, trust: createHash('sha256').update(JSON.stringify(['123', repo, releases])).digest('hex'),
      provider: ciWorkloadIdentityProvider(number), releaseIdentity: ciReleaseIdentity(currentProject) };
    const env = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'staging')!;
    f.ctx.repos.environments.updatePlatformBindings(env.id, { engine: { kind: 'opentofu', ci: old } });
    const access = { projectId: currentProject, projectNumber: number, repository: repo, repositoryId: '123',
      runtimeServiceAccountEmail: 'runtime@' + currentProject + '.iam.gserviceaccount.com' };
    const target = (names: string[]) => ({ projectId: f.project.id, gcpProjectId: currentProject, dataDir: directory, auth: { env: {}, redact: [] },
      contribution: { id: 'ci-release', configuration: buildCiReleaseConfiguration({ ...access, releases: names.map(scope) }) } });
    const address = 'google_iam_workload_identity_pool_provider.ci_github';
    let complete = true;
    let current = false;
    const engine: setup.GcpProjectSetupDependencies['engine'] = {
      plan: async ({ planId, configuration }) => {
        const segment = { id: planId, engine: 'opentofu' as const, planDigest: 'digest', configurationDigest: 'config', engineVersion: '1', providerVersions: {} };
        return { ok: true, segmentId: planId, planFile: 'encrypted.tfplan', segment, blockers: [], unmanagedDeletes: [],
          actions: [...new Set(Object.values(configuration.resources).map(resource => resource.actionId))].map(id => ({
            id, type: current || id !== 'ci-access:google_iam_workload_identity_pool_provider:ci_github' ? 'noop' : 'update', verified: true, reason: 'Reconcile workflow trust',
            resource: { kind: 'ci', name: 'workflow trust', provider: 'gcp' }, metadata: { engineSegment: { ...segment, addresses: [address] } },
          })) };
      },
      apply: async () => ({ outcomes: { [address]: complete ? 'succeeded' : 'failed' }, diagnostics: [] }),
    };
    const run = (names: string[], confirm = false) => setup.runGcpProjectSetup({
      ...target(names),
      authorization: confirm ? { mode: 'explicit_confirm' } : { mode: 'preview' },
    }, { engine });
    const narrow = ['staging'], wide = ['moved', 'staging'];
    expect((await run(wide)).success).toBe(true);
    expect((await run(wide, true)).success).toBe(true);
    expect((await f.launch()).data).toMatchObject({ status: 'needs_access' });
    f.grant.mockClear();
    complete = false;
    expect((await run(narrow)).success).toBe(true);
    expect((await run(narrow, true)).success).toBe(false);
    // The executor retains approved intent even when Google still trusts the old workflow.
    expect(setup.getGcpProjectSetupContribution(f.project.id, currentProject, 'ci-release', directory)).toEqual(target(narrow).contribution.configuration);
    expect((await f.launch()).data).toMatchObject({ status: 'needs_access' });
    expect(f.grant).toHaveBeenCalledTimes(1);
    current = true;
    f.grant.mockClear().mockImplementationOnce(async () => ({ ...await run(narrow), projectNumber: number,
      provider: old.provider, releaseIdentity: old.releaseIdentity }));
    expect((await f.launch()).data).toMatchObject({ status: 'live' });
    expect(f.grant).toHaveBeenCalledTimes(1);
    f.grant.mockClear();
    vi.mocked(preparation.getDefaultAdminAccessToken).mockClear();
    expect((await f.launch()).data).toMatchObject({ status: 'live' });
    expect(f.grant).not.toHaveBeenCalled();
    expect(preparation.getDefaultAdminAccessToken).not.toHaveBeenCalled();
    // An ambiguous widening also invalidates the earlier success, even if the next launch wants the old scope.
    current = false;
    expect((await run(wide)).success).toBe(true);
    expect((await run(wide, true)).success).toBe(false);
    expect((await f.launch()).data).toMatchObject({ status: 'needs_access' });
    complete = true;
    expect((await run(narrow)).success).toBe(true);
    expect((await run(narrow, true)).success).toBe(true);
    f.grant.mockClear();
    expect((await f.launch()).data).toMatchObject({ status: 'live' });
    expect(f.grant).not.toHaveBeenCalled();
  });
  it('returns a native result link for completed, differing and incomplete migration comparisons', async () => {
    vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
    SqliteAdapter.resetInstance();
    SqliteAdapter.getInstance(path.join(directory, 'hypervibe.db')).migrate();
    const base = 'http://127.0.0.1:47832/v/test-profile';
    vi.spyOn(reviewService, 'currentLocalReviewOrigin').mockResolvedValue(base);
    const f = fixture();
    registerHvMigrateTools(f.commands, f.ctx);
    const compare = vi.spyOn(migration, 'migrateEnvironment');
    for (const status of ['verified', 'differs', 'blocked'] as const) {
      compare.mockResolvedValueOnce(status === 'blocked' ? { status, message: 'Private provider diagnostics',
        details: { checked: 0 }, nextCall: { command: 'hv_status', input: { project: f.project.name, env: 'staging' }, doing: 'checking the destination' } }
        : { status, target: 'staging', storage: [], message: 'Compared data',
          database: { tables: 2, rows: '10', match: status === 'verified', differences: ['private-table-name'] } });
      const result = await f.commands.execute('hv_migrate', { project: f.project.name, from: 'source', to: 'staging', gcpProjectId: 'example-project', verifyOnly: true });
      const data = (result.data ?? result.error?.details) as { resultRunId: string; reviewUrl: string };
      if (status === 'blocked') expect(data).toMatchObject({ checked: 0, suggestedCall: { command: 'hv_status' }, resultRunId: expect.any(String) });
      expect(data.reviewUrl).toBe(reviewService.localReviewUrl(base, data.resultRunId));
      const artifact = new LocalReviewCatalog(directory).get(data.resultRunId)!;
      expect(artifact.kind).toBe('result');
      expect(JSON.stringify(artifact)).not.toMatch(/private-table-name|Private provider diagnostics/);
    }
  });
  it('links the saved plan, reuses only its browser approval and hides the export path in human output', async () => {
    vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
    SqliteAdapter.resetInstance();
    SqliteAdapter.getInstance(path.join(directory, 'hypervibe.db')).migrate();
    const base = 'http://127.0.0.1:47832/v/test-profile';
    vi.spyOn(reviewService, 'currentLocalReviewOrigin').mockResolvedValue(base);
    const f = fixture();
    registerHvDevxTools(f.commands, f.ctx);
    registerCoreTools(f.commands, f.ctx);
    const plan = f.saved('Provision the staging secret');
    f.ctx.repos.runs.updateStatus(plan.planRunId, 'succeeded');
    const command = { project: f.project.name, runId: plan.planRunId, action: 'report' };
    const before = await f.commands.execute('hv_runs', command);
    const url = reviewService.localReviewUrl(base, plan.planRunId);
    expect(before).toMatchObject({ ok: true, data: { reviewStatus: 'Awaiting approval', reviewUrl: url } });
    const rendered = formatCommandResult('hv_runs', before);
    expect(rendered).toContain(url);
    expect(rendered).not.toContain(directory);
    const stoppedDeploy = await withCommandReview('hv_deploy', {}, { ok: false, error: { code: 'VALIDATION', message: 'Deploy prerequisite', details: { planId: plan.planRunId } } });
    expect(stoppedDeploy).toMatchObject({ ok: false, error: { details: { reviewUrl: url } } });
    const apply = { project: f.project.name, planId: plan.planRunId, useBrowserApproval: true };
    expect(await f.commands.execute('hv_apply', apply)).toMatchObject({ ok: false, error: { details: { reviewUrl: url } } });
    expect(f.apply).not.toHaveBeenCalled();
    const saved = f.ctx.repos.runs.findById(plan.planRunId)!;
    expect(browserApprovedRunActions(saved, f.project.id)).toBeUndefined();
    const catalog = new LocalReviewCatalog(directory);
    catalog.approve(saved.id, catalog.get(saved.id)!.approval!.digest);
    expect(await f.commands.execute('hv_runs', command)).toMatchObject({ data: { reviewStatus: 'Approved' }, agentInstruction: { action: 'continue' } });
    expect(browserApprovedRunActions(saved, f.project.id)).toEqual(plan.confirmActions);
    expect(browserApprovedRunActions({ ...saved, plan: { ...saved.plan, specRevision: 2 } }, f.project.id)).toBeUndefined();
    expect(f.apply).not.toHaveBeenCalled();
    await f.commands.execute('hv_apply', apply);
    expect(f.apply).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ planId: saved.id, confirmActions: plan.confirmActions }),
      expect.objectContaining({ run: expect.objectContaining({ id: saved.id }) }));
    f.apply.mockClear();
    await f.commands.execute('hv_launch', { project: f.project.name, env: 'staging', planId: saved.id });
    expect(f.apply).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ planId: saved.id, confirmActions: plan.confirmActions }),
      expect.objectContaining({ run: expect.objectContaining({ id: saved.id }) }));
  });
  it('can apply a reopened plan once using the exact actions approved in chat', async () => {
    vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
    SqliteAdapter.resetInstance();
    SqliteAdapter.getInstance(path.join(directory, 'hypervibe.db')).migrate();
    vi.spyOn(reviewService, 'currentLocalReviewOrigin').mockResolvedValue('http://127.0.0.1:47832/v/test-profile');
    const f = fixture();
    registerHvDevxTools(f.commands, f.ctx);
    registerCoreTools(f.commands, f.ctx);
    const plan = f.saved('Stage the app');
    f.ctx.repos.runs.updateStatus(plan.planRunId, 'succeeded');
    const review = await f.commands.execute('hv_runs', { project: f.project.name, action: 'report', runId: plan.planRunId });
    const confirmation = (review.data as { confirmActions?: string[] }).confirmActions;
    expect(confirmation).toEqual(plan.confirmActions);
    expect(review.agentInstruction?.message).toContain('confirmActions exactly ' + JSON.stringify(confirmation));
    expect(f.apply).not.toHaveBeenCalled();
    f.apply.mockResolvedValue({ kind: 'executed', envName: 'staging', result: { success: true, applyRunId: 'chat-apply', receipts: [] } });
    const applied = await f.commands.execute('hv_apply', { project: f.project.name, planId: plan.planRunId, confirmActions: confirmation });
    expect(applied).toMatchObject({ ok: true, data: { applied: true } });
    expect(f.apply).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ planId: plan.planRunId, confirmActions: confirmation }),
      expect.objectContaining({ run: expect.objectContaining({ id: plan.planRunId }) }));
    expect(f.apply).toHaveBeenCalledOnce();
  });
  it('shares a read-only wait that observes an exact browser decision while the agent is working', async () => {
    vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
    SqliteAdapter.resetInstance();
    SqliteAdapter.getInstance(path.join(directory, 'hypervibe.db')).migrate();
    const f = fixture();
    registerHvDevxTools(f.commands, f.ctx);
    registerCoreTools(f.commands, f.ctx);
    const saved = f.saved('Stage the app');
    const id = saved.planRunId;
    f.ctx.repos.runs.updateStatus(id, 'succeeded');
    const capability = 'ab'.repeat(24);
    const server = await startLocalReviewServer({ port: 0, capability, dataDir: directory });
    try {
      const base = server.origin + '/v/' + capability;
      vi.spyOn(reviewService, 'currentLocalReviewOrigin').mockResolvedValue(base);
      const review = await f.commands.execute('hv_runs', { action: 'report', project: f.project.name, runId: id });
      expect(review).toMatchObject({ agentInstruction: { action: 'continue' }, data: {
        waitForApproval: { planId: id, reviewDigest: expect.stringMatching(/^[0-9a-f]{64}$/) },
      } });
      const { reviewUrl, waitForApproval } = review.data as { reviewUrl: string; waitForApproval: { planId: string; reviewDigest: string } };
      const check = () => f.commands.execute('hv_review_wait', { ...waitForApproval, waitSeconds: 0 });
      expect(await check()).toMatchObject({ data: { status: 'pending', suggestedCall: {
        command: 'hv_review_wait', input: { ...waitForApproval, waitSeconds: 45 },
      } } });
      const later = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6 * 60_000);
      try {
        const expired = await check();
        expect(expired).toMatchObject({ data: { status: 'pending' }, agentInstruction: { action: 'stop_and_report' } });
        expect(expired.data).not.toHaveProperty('suggestedCall');
      } finally { later.mockRestore(); }
      vi.unstubAllGlobals();
      const html = await (await fetch(reviewUrl)).text();
      const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1];
      const submit = (origin: string) => fetch(reviewUrl + '/approve', { method: 'POST', headers: { Origin: origin },
        body: new URLSearchParams({ csrf, digest: waitForApproval.reviewDigest }) });
      expect((await submit('http://elsewhere.invalid')).status).toBe(403);
      expect(await check()).toMatchObject({ data: { status: 'pending' }, agentInstruction: { action: 'continue' } });
      const waiting = f.commands.execute('hv_review_wait', { ...waitForApproval, waitSeconds: 3 });
      expect((await submit(server.origin)).status).toBe(204);
      expect(await waiting).toMatchObject({ data: { status: 'approved' }, agentInstruction: { action: 'continue' } });
      const afterWait = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6 * 60_000);
      try { expect(await check()).toMatchObject({ data: { status: 'approved' }, agentInstruction: { action: 'continue' } }); }
      finally { afterWait.mockRestore(); }
      expect((await submit(server.origin)).status).toBe(204);
      expect(await check()).toMatchObject({ data: { status: 'approved' } });
      // An approval stays recorded after the review expires, but cannot authorize a resume.
      const tomorrow = Date.now() + 25 * 60 * 60 * 1000;
      const clock = vi.spyOn(Date, 'now').mockReturnValue(tomorrow);
      try { expect(await check()).toMatchObject({ data: { status: 'unavailable' } }); }
      finally { clock.mockRestore(); }
      expect(f.apply).not.toHaveBeenCalled();

      const other = f.saved('Separate reviewed operation');
      f.ctx.repos.runs.updateStatus(other.planRunId, 'succeeded');
      expect(await f.commands.execute('hv_review_wait', { ...waitForApproval, planId: other.planRunId, waitSeconds: 0 }))
        .toMatchObject({ data: { status: 'unavailable' }, agentInstruction: { action: 'stop_and_report' } });
      await f.commands.execute('hv_apply', { planId: id, project: f.project.name, useBrowserApproval: true });
      expect(f.apply).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ planId: id, confirmActions: saved.confirmActions }),
        expect.objectContaining({ run: expect.objectContaining({ id }) }));
      new ProjectSpecRepository().insert(f.project.id, 2, f.spec);
      expect(await check()).toMatchObject({ data: { status: 'unavailable' }, agentInstruction: { action: 'stop_and_report' } });
    } finally { await server.close(); }
  });
  it('routes an approved saved DNS artifact to its own engine without replanning hosting', async () => {
    const f = fixture();
    const environment = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'staging')!;
    const segment = { id: 'dns-segment', engine: 'opentofu' as const, planDigest: 'reviewed', configurationDigest: 'reviewed-config', engineVersion: '1.13.9', providerVersions: { google: '8.9.0' } };
    const action: PlanAction = { id: 'dns:google_dns_record_set.fixture', type: 'create', verified: true, requiresConfirm: true,
      resource: { kind: 'domain', provider: 'dns-gcp', name: 'app.example.com' }, reason: 'Reviewed DNS change',
      metadata: { operation: 'dnsEngine', domain: 'app.example.com', engineSegment: { ...segment, addresses: ['google_dns_record_set.fixture'] } } };
    const saved = dnsHosting.persistDnsPlanRun(f.ctx, { project: f.project, environment, environmentName: 'staging', specRevision: 1,
      prepared: { actions: [action], ready: false, descriptor: { version: 1, planId: 'private-dns-artifact', segment,
        state: { provider: 'dns-gcp', projectId: f.project.id, environmentId: environment.id, partition: 'environment' },
        zone: { provider: 'gcp', zoneId: 'dns-zone', zoneName: 'example.com', scope: { projectId: 'dns-project' } },
        owner: 'gcp-domain', domain: 'app.example.com', connectionId: 'dns-connection', zoneFingerprint: 'reviewed-zone', payloadEncrypted: 'private-payload' } },
      source: { kind: 'gcp-domain' } });
    if ('blocked' in saved) throw new Error(saved.blocked.join(' '));
    const apply = vi.spyOn(dnsHosting, 'applyDnsPlan').mockResolvedValue({ kind: 'blocked', reason: 'SAVED_DNS_APPLY_REACHED' });
    const result = await launchEnvironment(f.ctx, { project: f.project, spec: f.spec, specRevision: 1,
      environmentName: 'staging', planId: saved.planRunId, confirmActions: saved.confirmActions });
    expect(result).toMatchObject({ status: 'blocked', message: 'SAVED_DNS_APPLY_REACHED' });
    expect(apply).toHaveBeenCalledWith(f.ctx, expect.objectContaining({ planId: saved.planRunId }));
    expect(f.plan).not.toHaveBeenCalled(); expect(f.apply).not.toHaveBeenCalled();
  });
  it('reviews missing outside-key containers before asking the user for their values', async () => {
    const f = fixture({ ACME_API_KEY: { ownership: 'delegated', principal: 'owner@example.com', environments: ['staging'] } });
    const reviewed = f.saved('Create the owned container before collecting ACME_API_KEY');
    f.plan.mockResolvedValue(reviewed);
    const collect = vi.spyOn(engineSecrets, 'collectOutsideKeys').mockResolvedValue({ status: 'blocked', message: 'Container is not ready' });
    const result = await f.commands.execute('hv_launch', { project: f.project.name, env: 'staging' });
    expect(result).toMatchObject({ ok: true, data: { status: 'needs_confirmation', planId: reviewed.planRunId, htmlPath: expect.any(String) } });
    expect(readFileSync((result.data as { htmlPath: string }).htmlPath, 'utf8')).toContain(reviewed.planRunId);
    expect(collect.mock.calls.length).toBe(0);
    expect(f.apply).not.toHaveBeenCalled();
  });

  it('applies the reviewed container plan, collects missing keys, and then replans before proceeding', async () => {
    const f = fixture({ ACME_API_KEY: { ownership: 'delegated', principal: 'owner@example.com', environments: ['staging'] } });
    const reviewed = f.saved('Reviewed outside-key container');
    const next = f.saved('Wire the newly saved outside key');
    f.apply.mockResolvedValue({ kind: 'executed', envName: 'staging', result: { success: true, applyRunId: 'applied', receipts: [] } });
    f.plan.mockResolvedValueOnce({ blocked: ['ACME_API_KEY needs a value'], missingOutsideKeys: ['ACME_API_KEY'] }).mockResolvedValueOnce(next);
    const collect = vi.spyOn(engineSecrets, 'collectOutsideKeys').mockResolvedValue({ status: 'collected', keys: ['ACME_API_KEY'] });
    const result = await f.commands.execute('hv_launch', { project: f.project.name, env: 'staging', planId: reviewed.planRunId, confirmActions: reviewed.confirmActions });
    expect(result).toMatchObject({ ok: true, data: { status: 'needs_confirmation', planId: next.planRunId } });
    expect(collect.mock.calls.map(([, params]) => params.keys)).toEqual([['ACME_API_KEY']]);
    expect(f.apply.mock.invocationCallOrder[0]).toBeLessThan(f.plan.mock.invocationCallOrder[0]!);
    expect(f.plan.mock.invocationCallOrder[0]).toBeLessThan(collect.mock.invocationCallOrder[0]!);
    expect(collect.mock.invocationCallOrder[0]).toBeLessThan(f.plan.mock.invocationCallOrder[1]!);
    expect(f.apply).toHaveBeenCalledOnce();
  });

  it('keeps an unrelated infrastructure blocker from starting outside-key collection', async () => {
    const f = fixture({ ACME_API_KEY: { ownership: 'delegated', principal: 'owner@example.com', environments: ['staging'] } });
    f.plan.mockResolvedValue({ blocked: ['Ownership is unknown'] });
    const collect = vi.spyOn(engineSecrets, 'collectOutsideKeys').mockResolvedValue({ status: 'collected', keys: ['ACME_API_KEY'] });
    const result = await f.commands.execute('hv_launch', { project: f.project.name, env: 'staging' });
    expect(result).toMatchObject({ ok: false, error: { message: 'Ownership is unknown' } });
    expect(collect.mock.calls.length).toBe(0);
    expect(f.apply).not.toHaveBeenCalled();
  });

  it('keeps billing selection separate from storage permission approval', async () => {
    const f = fixture();
    const spec = projectSpecSchema.parse({ ...f.spec, environments: { staging: {
      ...f.spec.environments.staging,
      storage: { uploads: { provider: 'gcs', type: 'bucket', region: 'us-central1', injectInto: [] } },
    } } });
    vi.spyOn(CloudRunAdapter.prototype, 'engineConnection').mockReturnValue({ projectId: 'fixture-project', credentials: '{}' });
    vi.spyOn(cloudPrepare, 'isCloudPreparedForStorage').mockReturnValue(false);
    const prepare = vi.spyOn(preparation, 'runCloudPrepare').mockResolvedValue({ success: true, mode: 'preview', planId: 'saved-storage-permissions' });
    const result = await launchEnvironment(f.ctx, { project: f.project, spec, specRevision: 1,
      environmentName: 'staging', billingAccountName: 'billingAccounts/existing-account', stopAfter: 'prepare' });
    expect(result).toMatchObject({ status: 'needs_access', accessId: 'storage', grants: { planId: 'saved-storage-permissions' } });
    expect(prepare).toHaveBeenCalledOnce();
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ gcsAccess: 'lifecycle', authorization: { mode: 'preview' } }));
    expect(f.apply).not.toHaveBeenCalled();
  });

  it('returns the reviewed persisted plan identity with confirmation', async () => {
    const f = fixture(); const reviewed = f.saved('reviewed changes'); f.plan.mockResolvedValue(reviewed);
    const result = await f.commands.execute('hv_launch', { project: f.project.name, env: 'staging' });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, data: { status: 'needs_confirmation', planId: reviewed.planRunId, confirmActions: reviewed.confirmActions } });
    expect(result.data).not.toHaveProperty('accessChanges');
    expect(f.apply).not.toHaveBeenCalled();
  });

  // The common cloud journey requires reviewing permissions before launch. The
  // provider plan is supplied offline; history, command and both transports are real.
  it('shows the proposed public audience and changed secret recipients before launch approval', async () => {
    vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
    SqliteAdapter.resetInstance();
    SqliteAdapter.getInstance(path.join(directory, 'hypervibe.db')).migrate();
    vi.spyOn(reviewService, 'currentLocalReviewOrigin').mockResolvedValue('http://127.0.0.1:47832/v/test-profile');
    const f = fixture({ API_KEY: { principal: 'owner', environments: ['staging'], services: ['web'] } });
    const env = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'staging')!;
    const applied = f.saved('Original setup');
    const previous = f.ctx.repos.runs.reserveApply({ projectId: f.project.id, environmentId: env.id,
      environmentName: env.name, specRevision: 1, planRunId: applied.planRunId });
    if (!previous.reserved) throw new Error('Expected a new apply');
    f.ctx.repos.runs.updateStatus(previous.run.id, 'succeeded');
    new ProjectSpecRepository().insert(f.project.id, 2, projectSpecSchema.parse({ ...f.spec,
      environments: { staging: { ...f.spec.environments.staging, services: { web: {}, reports: {} } } },
      secrets: { API_KEY: { ...f.spec.secrets.API_KEY, services: ['reports', 'web'] } } }));
    const publicMember = { field: 'google_cloud_run_v2_service_iam_member.web_public.member',
      from: 'any authenticated Google identity', to: 'anyone on the internet' };
    const unchanged = { field: 'google_cloud_run_v2_service_iam_member.web_public.role',
      from: 'permission to invoke this service', to: 'permission to invoke this service' };
    const state = { provider: 'gcp' as const, projectId: f.project.id, environmentId: env.id, partition: 'environment' as const };
    const folder = engineStatePaths(state, directory).plans;
    const config = { files: {}, resources: {} };
    const planBytes = Buffer.from('synthetic plan');
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, 'cloud-plan.config.json'), JSON.stringify(config));
    writeFileSync(path.join(folder, 'cloud-plan.tfplan'), planBytes);
    const engineSegment = { id: 'opentofu:cloud-plan', engine: 'opentofu', engineVersion: OPENTOFU_VERSION,
      planDigest: createHash('sha256').update(planBytes).digest('hex'), configurationDigest: configurationDigest(config),
      addresses: ['google_cloud_run_v2_service_iam_member.web_public'] };
    const plan = recordEnginePlan({ projectId: f.project.id, environmentId: env.id, environmentName: env.name,
      specRevision: 2, warnings: [], engine: { planId: 'cloud-plan', state }, actions: [{
        id: 'service:web', type: 'update', resource: { kind: 'service', provider: 'gcp', name: 'web' },
        verified: true, requiresConfirm: true, reason: 'Update the service.', metadata: { engineSegment, access: [
          publicMember, unchanged, { ...publicMember, to: 'private-provider-value' }] } }] });
    f.plan.mockResolvedValue(plan);
    registerHvDevxTools(f.commands, f.ctx);
    const server = new McpServer({ name: 'launch', version: '1' });
    registerCommandRegistry(server, f.commands);
    const client = new Client({ name: 'launch-test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
      const mcp = await client.callTool({ name: 'hv_launch', arguments: { project: f.project.name, env: env.name } });
      let cli = '';
      expect(await runCli(['launch', '--project', f.project.name, '--env', env.name], { registry: f.commands,
        initialize: false, io: { writeOut: text => { cli += text; }, writeErr: () => {}, readStdin: async () => '',
          confirm: async () => false, stdinIsTTY: false } })).toBe(0);
      for (const output of [cli, JSON.stringify(mcp.content)]) {
        expect(output).toContain('any authenticated Google identity');
        expect(output).toContain('anyone on the internet');
        expect(output).toContain('API_KEY');
        expect(output).toMatch(/declared.*reports|reports.*declared/i);
        expect(output).not.toMatch(/permission to invoke this service|private-provider-value|effectiveDatabaseGrants/);
      }
      expect(mcp.structuredContent).toMatchObject({ ok: true, agentInstruction: {
        action: 'continue', message: expect.stringContaining('access') }, data: { status: 'needs_confirmation',
        reviewStatus: 'Awaiting approval', planId: plan.planRunId, confirmActions: ['service:web'], accessChanges: {
          plannedControls: [{ resource: 'web', ...publicMember }],
          secretReaderChangesSinceAppliedSpec: [{ name: 'API_KEY', previous: ['web'], current: ['reports', 'web'] }] } } });
      const { waitForApproval } = (mcp.structuredContent as { data: { waitForApproval: { planId: string; reviewDigest: string } } }).data;
      const waiting = await client.callTool({ name: 'hv_review_wait', arguments: { ...waitForApproval, waitSeconds: 0 } });
      expect(waiting.structuredContent).toMatchObject({ ok: true, data: { planId: plan.planRunId, status: 'pending' } });
      expect(JSON.stringify(mcp.structuredContent)).not.toContain('private-provider-value');
      expect(f.apply).not.toHaveBeenCalled();
    } finally { await client.close(); await server.close(); }
  });

  it('applies the saved artifact before planning again even when a new plan has the same action id', async () => {
    const f = fixture(); const reviewed = f.saved('reviewed changes'); const different = f.saved('changed cost or dependencies'); f.plan.mockResolvedValue(different);
    const result = await f.commands.execute('hv_launch', { project: f.project.name, env: 'staging', planId: reviewed.planRunId, confirmActions: reviewed.confirmActions });
    expect(f.plan).not.toHaveBeenCalled();
    expect(f.apply).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ planId: reviewed.planRunId, confirmActions: reviewed.confirmActions }),
      expect.objectContaining({ run: expect.objectContaining({ id: reviewed.planRunId }) }));
    expect(result, JSON.stringify(result)).toMatchObject({ ok: false, error: { message: 'SAVED_APPLY_REACHED' } });
  });

  it('rejects reusable action tokens without their reviewed plan identity', async () => {
    const f = fixture(); f.plan.mockResolvedValue(f.saved('new unreviewed plan'));
    const result = await f.commands.execute('hv_launch', { project: f.project.name, env: 'staging', confirmActions: ['secret:JWT_SECRET'] });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: false, error: { message: expect.stringContaining('planId') } });
    expect(f.plan).not.toHaveBeenCalled(); expect(f.apply).not.toHaveBeenCalled();
  });

  it.each(['revision', 'environment'] as const)('rejects a saved plan with changed %s before planning or applying', async change => {
    const f = fixture(); const reviewed = f.saved('reviewed changes', change === 'revision' ? 0 : 1, change === 'environment' ? 'production' : 'staging'); f.plan.mockResolvedValue(f.saved('replacement'));
    const result = await f.commands.execute('hv_launch', { project: f.project.name, env: 'staging', planId: reviewed.planRunId, confirmActions: reviewed.confirmActions });
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining(change === 'revision' ? 'spec changed' : 'different project, environment') } }); expect(f.plan).not.toHaveBeenCalled(); expect(f.apply).not.toHaveBeenCalled();
  });

  it('requires fresh approval when the next round repeats an action id with changed work', async () => {
    const f = fixture(); const reviewed = f.saved('first reviewed changes'); const next = f.saved('different subsequent dependencies');
    f.apply.mockResolvedValue({ kind: 'executed', envName: 'staging', result: { success: true, applyRunId: 'applied', receipts: [] } });
    f.plan.mockResolvedValue(next);
    const result = await f.commands.execute('hv_launch', { project: f.project.name, env: 'staging', planId: reviewed.planRunId, confirmActions: reviewed.confirmActions });
    expect(result).toMatchObject({ ok: true, data: { status: 'needs_confirmation', planId: next.planRunId, confirmActions: next.confirmActions } });
    expect(f.apply).toHaveBeenCalledOnce();
    expect(f.apply.mock.calls[0]![1].planId).toBe(reviewed.planRunId);
    expect(f.apply.mock.invocationCallOrder[0]).toBeLessThan(f.plan.mock.invocationCallOrder[0]!);
  });

  it('retains exact approval identity for pending apply continuation', async () => {
    const f = fixture(); const reviewed = f.saved('reviewed changes');
    f.apply.mockResolvedValue({ kind: 'executed', envName: 'staging', result: { success: false, applyRunId: 'pending', receipts: [{ actionId: 'secret:JWT_SECRET', status: 'pending', message: 'Still settling' }] } });
    const result = await f.commands.execute('hv_launch', { project: f.project.name, env: 'staging', planId: reviewed.planRunId, confirmActions: reviewed.confirmActions });
    expect(result).toMatchObject({ ok: true, data: { status: 'pending', planId: reviewed.planRunId, confirmActions: reviewed.confirmActions } });
    expect(f.plan).not.toHaveBeenCalled();
  });

  it('does not apply an infrastructure noop', async () => {
    const f = fixture(); const noop = f.saved('nothing changes'); noop.actions = noop.actions.map((action) => ({ ...action, type: 'noop' })); noop.confirmActions = [];
    f.plan.mockResolvedValue(noop);
    const result = await launchEnvironment(f.ctx, { project: f.project, spec: f.spec, specRevision: 1, environmentName: 'staging', stopAfter: 'infrastructure' });
    expect(result).toMatchObject({ status: 'ready', phase: 'infrastructure' });
    expect(f.apply).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });


  it('stops when the saved artifact is rejected before execution', async () => {
    const f = fixture(); const reviewed = f.saved('reviewed changes'); f.plan.mockResolvedValue(f.saved('replacement'));
    f.apply.mockResolvedValue({ kind: 'executed', envName: 'staging', result: { success: false, error: 'The reviewed plan expired.', receipts: [] } });
    const result = await f.commands.execute('hv_launch', { project: f.project.name, env: 'staging', planId: reviewed.planRunId, confirmActions: reviewed.confirmActions });
    expect(result).toMatchObject({ ok: false, error: { message: 'The reviewed plan expired.' } });
    expect(f.plan).not.toHaveBeenCalled();
  });


  it('routes a source cutover approval to its saved source artifact before planning', async () => {
    registerImperativeFixtureProvider('fixture-imperative');
    try {
      const f = fixture();
      const source = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'staging')!;
      const target = f.ctx.repos.environments.create({ projectId: f.project.id, name: 'gcp', platformBindings: { engine: {
        kind: 'opentofu', importedSecrets: [], migration: { from: 'staging', copiedAt: '2026-01-01T00:00:00Z' },
      } } });
      const spec = projectSpecSchema.parse({ version: 1, project: f.project.name, environments: {
        staging: { hosting: { provider: 'fixture-imperative' }, services: { web: {} }, domain: 'app.example.com',
          domainTarget: { environment: 'gcp', service: 'web' }, maintenance: { enabled: true, mode: 'application', page: 'off' } },
        gcp: { hosting: { provider: 'cloudrun' }, services: { web: {} } },
      } });
      new ProjectSpecRepository().insert(f.project.id, 2, spec);
      const domain = 'app.example.com';
      const edge = { hostname: domain, accountId: 'account', zoneId: 'zone', routeId: 'route', scriptName: 'maintenance', contentHash: 'marker' };
      const workloads = { web: { serviceId: 'web-id', workloadKind: 'web' } };
      const updatedAt = '2026-01-01T00:00:00Z', copiedAt = '2026-01-01T00:01:00Z';
      f.ctx.repos.environments.updatePlatformBindings(source.id, { maintenance: { mode: 'application', state: 'active', updatedAt, edge, workloads } });
      f.ctx.repos.environments.updatePlatformBindings(target.id, { engine: { kind: 'opentofu', importedSecrets: [], migration: {
        from: 'staging', copiedAt, copyAttempt: { id: 'final-attempt', startedAt: updatedAt, status: 'complete' }, storage: [],
        finalCopy: { sourceEnvironmentId: source.id, targetEnvironmentId: target.id, domain, targetService: 'web', copiedAt, copyAttemptId: 'final-attempt',
          pauseFingerprint: canonicalJsonSha256({ source: source.id, updatedAt, edge, workloads }), dataFingerprint: canonicalJsonSha256({ storage: [] }) },
      } } });
      const action: PlanAction = { id: 'maintenance:staging:traffic', type: 'update', resource: { kind: 'maintenance', name: domain, provider: 'cloudflare' },
        verified: true, requiresConfirm: true, reason: 'Reviewed traffic route', metadata: { operation: 'maintenanceEdgeRoute', hostname: domain, targetEnvironment: 'gcp', targetService: 'web' } };
      let routed = false;
      vi.spyOn(PlanService.prototype, 'plan').mockImplementation(async () => ({ blocked: [], actions: [
        { id: 'maintenance:staging:edge', type: 'noop', verified: true, resource: { kind: 'maintenance', name: domain, provider: 'cloudflare' },
          metadata: { operation: 'maintenanceEdgeEnable', hostname: domain } },
        { id: 'maintenance:staging:workload:web', type: 'noop', verified: true, resource: { kind: 'maintenance', name: 'web', provider: 'fixture-imperative' },
          metadata: { operation: 'maintenanceWorkloadSuspend', serviceId: 'web-id', workloadKind: 'web' } }, { ...action, type: routed ? 'noop' : 'update' },
      ] } as never));
    const saved = f.ctx.repos.runs.create({ projectId: f.project.id, environmentId: source.id, type: 'plan', plan: {
      kind: 'hv_plan', scope: 'full', environmentName: 'staging', specRevision: 2, observedFingerprint: null, actions: [action],
    } });
    vi.spyOn(infrastructure, 'resolveEngineContext').mockResolvedValue({ environment: target, gcpProjectId: 'demo-project' } as infrastructure.EngineContext);
    const sourceApply = vi.fn(async () => { routed = true; return { ok: true, data: { applied: true } }; });
    const sourcePlan = vi.fn().mockResolvedValue({ ok: true, data: { planId: 'subsequent-noop', actions: [] } });
    vi.spyOn(commandsModule, 'createCommandRegistry').mockReturnValue({ get: (name: string) => ({ execute: name === 'hv_apply' ? sourceApply : sourcePlan }) } as unknown as ReturnType<typeof commandsModule.createCommandRegistry>);
    sourceApply.mockImplementationOnce(async () => ({ ok: true, data: { applied: false, receipts: [
      { actionId: action.id, status: 'blocked', error: 'The public route has not reached the reviewed destination.' },
    ] } }));
    const blocked = await migrateEnvironment(f.ctx, { project: f.project, from: 'staging', to: 'gcp', cutover: true, planId: saved.id, confirmActions: [action.id] });
    expect(blocked).toMatchObject({ status: 'blocked', message: expect.stringContaining('The public route has not reached the reviewed destination.') });
    const result = await migrateEnvironment(f.ctx, { project: f.project, from: 'staging', to: 'gcp', cutover: true, planId: saved.id, confirmActions: [action.id] });
    expect(result).toMatchObject({ status: 'cut_over' });
    expect(sourceApply).toHaveBeenCalledWith({ project: f.project.id, planId: saved.id, confirmActions: [action.id] });
    expect(sourceApply.mock.invocationCallOrder[0]).toBeLessThan(sourcePlan.mock.invocationCallOrder[0]!);
    expect(f.apply).not.toHaveBeenCalled();
    } finally {
      unregisterImperativeFixtureProvider('fixture-imperative');
    }
  });

  it('batches DNS zone discovery across multiple hostnames in one needs_dns response', async () => {
    const f = fixture();
    const spec = projectSpecSchema.parse({
      version: 1, project: f.project.name, environments: {
        staging: {
          hosting: { provider: 'cloudrun', region: 'us-central1' },
          services: { web: {} },
          domain: 'example.com',
          domains: [{ domain: 'www.example.com' }, { domain: 'env.example.com' }],
        },
      },
    });
    new ProjectSpecRepository().insert(f.project.id, 2, spec);
    const zone = { provider: 'cloudflare' as const, zone: { id: 'a'.repeat(32), name: 'example.com', accountId: 'b'.repeat(32) } };
    const discover = vi.spyOn(dnsDiscovery, 'discoverDnsZone').mockResolvedValue({ dns: zone });
    const result = await f.commands.execute('hv_launch', { project: f.project.name, env: 'staging' });
    expect(result, JSON.stringify(result)).toMatchObject({
      ok: true,
      data: {
        status: 'needs_dns',
        hostname: 'example.com',
        dns: zone,
        hostnames: [
          { hostname: 'example.com', dns: zone },
          { hostname: 'www.example.com', dns: zone },
          { hostname: 'env.example.com', dns: zone },
        ],
      },
    });
    expect(discover).toHaveBeenCalledTimes(3);
  });

});
