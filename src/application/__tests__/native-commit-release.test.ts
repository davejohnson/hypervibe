import { afterAll, beforeAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerImperativeFixtureProvider, unregisterImperativeFixtureProvider } from '../../test/imperative-fixture-provider.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCommandRegistry } from '../commands.js';
import { createCommandContext } from '../context.js';
import * as apply from '../apply-plan.js';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { GitHubAdapter } from '../../adapters/providers/github/github.adapter.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import { adapterFactory } from '../../domain/services/adapter.factory.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import { PlanService } from '../../domain/plan/plan.service.js';
import type { IHostingAdapter } from '../../domain/ports/hosting.port.js';

beforeAll(() => { registerImperativeFixtureProvider('fixture-imperative'); });
afterAll(() => { unregisterImperativeFixtureProvider('fixture-imperative'); });

const source = { repo: 'example/planner', branch: 'main' };
const previous = 'a'.repeat(40);
const current = 'b'.repeat(40);
let directory: string;

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-native-release-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'release.db')).migrate();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  SqliteAdapter.resetInstance();
  rmSync(directory, { recursive: true, force: true });
});

function fixture(names = ['web']) {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'native-release', defaultPlatform: 'fixture-imperative',
    gitRemoteUrl: 'https://github.com/' + source.repo, policies: { protectedEnvironments: ['live'] } });
  const env = ctx.repos.environments.create({ projectId: project.id, name: 'live', platformBindings: {
    provider: 'fixture-imperative', projectId: 'project-1', environmentId: 'env-1',
    services: Object.fromEntries(names.map((name, index) => [name, { serviceId: `service-${index + 1}`, source }])),
  } });
  // This stored app predates explicit production roles. The project server has no local checkout.
  const spec = { version: 1, project: project.name, gitRemoteUrl: project.gitRemoteUrl, environments: {
    live: { hosting: { provider: 'fixture-imperative' }, services: Object.fromEntries(names.map(name => [name, { workloadKind: 'web' }])),
      deploy: { strategy: 'branch', trigger: 'native', branch: source.branch, autoDeploy: false } },
  } };
  new SpecStore().replace(project, spec);
  const connection = ctx.repos.connections.create({ provider: 'github', scope: source.repo,
    credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'fixture' }) });
  ctx.repos.connections.updateStatus(connection.id, 'verified');
  vi.spyOn(GitHubAdapter.prototype, 'getRepository').mockResolvedValue({ default_branch: 'main', full_name: source.repo });
  const ref = vi.spyOn(GitHubAdapter.prototype, 'getRef').mockResolvedValue({
    ref: 'refs/heads/main', object: { type: 'commit', sha: current },
  });
  const published = vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(JSON.stringify(spec));
  const release = vi.fn<NonNullable<IHostingAdapter['releaseNativeCommit']>>(async (_request, onAccepted) => {
    await onAccepted?.('new-build');
    return { status: 'released', deploymentId: 'new-build', message: 'Released' };
  });
  const observe = vi.fn<NonNullable<IHostingAdapter['observeNativeCommitRelease']>>(async ({ deploymentId }) =>
    ({ status: 'released', deploymentId, message: 'Build completed' }));
  const restart = vi.fn(async () => ({ status: 'deployed', commitSha: previous }));
  const verifyTarget = vi.fn(async (_request: { serviceId: string }): Promise<string | undefined> => undefined);
  vi.spyOn(adapterFactory, 'getHostingAdapterByName').mockResolvedValue({ success: true, adapter: {
    name: 'fixture-imperative', verifyNativeCommitTarget: verifyTarget, releaseNativeCommit: release, observeNativeCommitRelease: observe, deploy: restart,
  } as never });
  const plan = vi.spyOn(PlanService.prototype, 'plan').mockResolvedValue({ planRunId: 'settings-plan', scope: 'full', actions: [] } as never);
  const settings = vi.spyOn(apply, 'executePlanApply').mockResolvedValue({ kind: 'executed', envName: 'live',
    result: { success: true, applyRunId: 'settings-apply', receipts: [] }, actionScopedWarnings: [] });
  const commands = createCommandRegistry(ctx);
  const deploy = (confirm = true) => commands.execute('hv_deploy', { project: project.name, env: env.name, confirm });
  return { ctx, env, commands, connection, deploy, release, observe, verifyTarget, restart, ref, published, spec, plan, settings };
}

describe('manual release from a connected Railway repository', () => {
  it('checks saved GitHub access before offering sign-in or a separate Railway form', async () => {
    const { ctx, commands, connection, deploy, release } = fixture();
    ctx.repos.connections.updateStatus(connection.id, 'failed');
    const saved = await deploy();
    expect(saved.error?.message).toContain(`hv_connections provider="github" action="verify" scope="${source.repo}"`);
    expect(saved.error?.details).toBeUndefined();
    vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({ success: true, login: 'reader' });
    const verified = await commands.execute('hv_connections', { provider: 'github', action: 'verify', scope: source.repo });
    expect(verified.ok).toBe(true);
    vi.mocked(adapterFactory.getHostingAdapterByName).mockRestore();
    expect(await deploy()).toMatchObject({ error: { code: 'MISSING_CONNECTION', details: {
      connectionSetup: { provider: 'fixture-imperative', recommendedSetupUrl: 'https://fixture.example.test/tokens' },
    } } });
    ctx.repos.connections.delete(connection.id);
    expect(await deploy()).toMatchObject({ error: { code: 'MISSING_CONNECTION', details: {
      connectionSetup: { provider: 'github', scope: source.repo, setupMethod: 'sign-in' },
    } } });
    expect(release).not.toHaveBeenCalled();
  });

  it('releases the current published commit and records the new deployment identity', async () => {
    const { ctx, deploy, release, restart, settings, plan } = fixture();
    const result = await deploy();
    expect(release).toHaveBeenCalledWith({ projectId: 'project-1', environmentId: 'env-1', serviceId: 'service-1', ...source, commitSha: current }, expect.any(Function));
    expect(restart).not.toHaveBeenCalled();
    expect(plan).not.toHaveBeenCalled();
    expect(settings).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true, data: { status: 'succeeded', source: { commitSha: current },
      results: [{ service: 'web', status: 'released', deploymentId: 'new-build' }] } });
    if (result.ok) expect(ctx.repos.runs.findById((result.data as { applyRunId: string }).applyRunId)?.receipts).toContainEqual(
      expect.objectContaining({ status: 'success', result: expect.objectContaining({ deploymentId: 'new-build', commitSha: current }) }),
    );
  });

  it('requires confirmation and an unchanged configured branch head before dispatch', async () => {
    const { deploy, ref, release } = fixture();
    expect(await deploy(false)).toMatchObject({ ok: false, error: { code: 'CONFIRM_REQUIRED' } });
    ref.mockResolvedValueOnce({ ref: 'refs/heads/main', object: { type: 'commit', sha: previous } });
    const result = await deploy();
    expect(result.ok).toBe(false);
    expect(release).not.toHaveBeenCalled();
  });

  it('rejects a stale stored release policy when operating outside a checkout', async () => {
    const { deploy, published, spec, release } = fixture();
    spec.environments.live.deploy.autoDeploy = true;
    published.mockResolvedValue(JSON.stringify(spec));
    expect((await deploy()).ok).toBe(false);
    expect(release).not.toHaveBeenCalled();
  });

  it('reports an inconclusive build with its native ID and never substitutes an older healthy service', async () => {
    const { deploy, release, observe, restart } = fixture();
    release.mockResolvedValue({ status: 'unknown', deploymentId: 'new-build', message: 'Build still running' });
    const result = await deploy();
    expect(result).toMatchObject({ ok: false, error: { details: { status: 'unknown',
      results: [{ status: 'unknown', deploymentId: 'new-build' }] } } });
    expect(release).toHaveBeenCalledTimes(1);
    expect(restart).not.toHaveBeenCalled();
    expect(await deploy()).toMatchObject({ ok: true, data: { status: 'succeeded' } });
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({ deploymentId: 'new-build', commitSha: current }));
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('retains an ambiguous dispatch when Railway never returned an ID', async () => {
    const { deploy, release } = fixture();
    release.mockResolvedValue({ status: 'unknown', message: 'Connection lost during submission' });
    expect((await deploy()).ok).toBe(false);
    expect((await deploy()).ok).toBe(false);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('resumes a partial release without building an already completed service again', async () => {
    const { deploy, release, observe } = fixture(['web', 'worker', 'cron']);
    release.mockImplementation(async (request, accepted) => {
      const deploymentId = 'build-' + request.serviceId;
      await accepted?.(deploymentId);
      return { status: request.serviceId === 'service-1' ? 'released' : 'unknown', deploymentId, message: 'Provider response' };
    });
    expect((await deploy()).ok).toBe(false);
    expect((await deploy()).ok).toBe(false);
    expect(await deploy()).toMatchObject({ ok: true, data: { status: 'succeeded' } });
    expect(release).toHaveBeenCalledTimes(3);
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({ deploymentId: 'build-service-2' }));
  });

  it('checks every selected binding before starting a build when one service still deploys on push', async () => {
    const { deploy, release, verifyTarget } = fixture(['web', 'worker']);
    verifyTarget.mockImplementation(async target => target.serviceId === 'service-2' ? 'Automatic deployment is enabled.' : undefined);
    expect(await deploy()).toMatchObject({ ok: false, error: { message: 'Automatic deployment is enabled.' } });
    expect(release).not.toHaveBeenCalled();
  });

  it('keeps the accepted ID if observation is interrupted after the provider starts the build', async () => {
    const { deploy, release, observe } = fixture();
    release.mockImplementation(async (_request, accepted) => { await accepted?.('accepted-build'); throw new Error('Interrupted'); });
    expect(await deploy()).toMatchObject({ ok: false, error: { details: { status: 'unknown' } } });
    expect((await deploy()).ok).toBe(true);
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({ deploymentId: 'accepted-build' }));
    expect(release).toHaveBeenCalledTimes(1);
  });
});
