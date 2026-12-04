import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { GitHubAdapter } from '../../adapters/providers/github/github.adapter.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import { runWithWorkspaceDirectories } from '../../lib/workspace-context.js';
import { createCommandRegistry } from '../commands.js';
import { createCommandContext } from '../context.js';

let directory: string;
const project = 'checkout-app';
const workflow = 'hypervibe-release-production.yml';
const getGit = (cwd: string) => (...args: string[]) => execFileSync('git', [
  '-c', 'user.name=Checkout test', '-c', 'user.email=checkout@example.invalid', '-c', 'commit.gpgsign=false', ...args,
], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-workflow-checkout-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', path.join(directory, 'data'));
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'test.db')).migrate();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  SqliteAdapter.resetInstance();
  rmSync(directory, { recursive: true, force: true });
});

// The host's default branch holds the setup; the separate release branch selects the production commit.
function fixture({ handoff = false, liveName = 'production' } = {}) {
  const remote = path.join(directory, 'upstream.git');
  const checkout = path.join(directory, 'app');
  getGit(directory)('init', '--bare', '-q', '-b', 'trunk', remote);
  getGit(directory)('init', '-q', '-b', 'trunk', checkout);
  const git = getGit(checkout);
  git('remote', 'add', 'origin', remote);
  const specFile = path.join(checkout, '.hypervibe', 'spec.json');
  mkdirSync(path.dirname(specFile));
  const staging = { production: false, hosting: { provider: 'cloudrun' }, services: { web: {} } };
  writeFileSync(specFile, JSON.stringify({ version: 1, project, environments: { staging } }));
  git('add', '.');
  git('commit', '-qm', 'Start with staging only');
  const stagingOnly = git('rev-parse', 'HEAD');
  const spec = { version: 1, project, github: { repository: 'acme/app', canonicalEnvironment: liveName }, environments: {
    [liveName]: { hosting: { provider: 'railway' }, services: { web: {} }, deploy: { strategy: 'branch', branch: 'release' } },
    staging: { ...staging, ...(handoff && { edgeDomain: { hostname: 'example.com', service: 'web', fromEnvironment: liveName } }) },
  } };
  writeFileSync(specFile, JSON.stringify(spec));
  git('commit', '-qam', 'Add production');
  git('push', '-q', 'origin', 'trunk');
  const setupRevision = git('rev-parse', 'HEAD');
  git('switch', '-qc', 'release');
  git('commit', '--allow-empty', '-qm', 'Publish release');
  git('push', '-q', 'origin', 'release');
  const released = git('rev-parse', 'HEAD');
  const ctx = createCommandContext();
  const app = ctx.repos.projects.create({ name: project, gitRemoteUrl: remote });
  const commands = createCommandRegistry(ctx);
  const execute = (command: string, args: Record<string, unknown>, workspace = checkout) =>
    runWithWorkspaceDirectories([workspace], () => commands.execute(command, args));
  return { app, ctx, spec, git, stagingOnly, setupRevision, released, execute };
}

function github(ctx: ReturnType<typeof createCommandContext>) {
  const connection = ctx.repos.connections.create({ provider: 'github',
    credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'fixture-token' }) });
  ctx.repos.connections.updateStatus(connection.id, 'verified');
  const lookup = vi.spyOn(GitHubAdapter.prototype, 'getWorkflow').mockResolvedValue({
    id: 13, path: '.github/workflows/' + workflow, state: 'active',
  });
  vi.spyOn(GitHubAdapter.prototype, 'getRepository').mockResolvedValue({ default_branch: 'trunk' });
  const dispatch = vi.spyOn(GitHubAdapter.prototype, 'triggerWorkflow').mockResolvedValue();
  return { lookup, dispatch };
}

describe('published source for production workflows and shared plans', () => {
  it('resolves the numeric workflow on an old checkout that predates the production environment', async () => {
    const { ctx, git, stagingOnly, execute } = fixture();
    const { lookup, dispatch } = github(ctx);
    git('checkout', '-q', '--detach', stagingOnly);
    for (const definition of [workflow, '13']) {
      const result = await execute('hv_ci_trigger', { project, repo: 'acme/app', definition });
      expect(result).toMatchObject({ ok: false, error: { code: 'VALIDATION', message: expect.stringContaining('origin/release') } });
    }
    expect(lookup).toHaveBeenCalledWith('acme', 'app', '13');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('checks the published release branch for a legacy environment absent from the stale checkout', async () => {
    const { git, stagingOnly, execute } = fixture({ liveName: 'blue' });
    git('checkout', '-q', '--detach', stagingOnly);
    const result = await execute('hv_deploy', { project, env: 'blue' });
    expect(result).toMatchObject({ ok: false, error: { code: 'VALIDATION', message: expect.stringContaining('origin/release') } });
  });

  it('checks both explicit commit fields and dispatches the numeric workflow on the configured release branch', async () => {
    const { ctx, released, setupRevision, execute } = fixture();
    const { dispatch } = github(ctx);
    const args = { project, repo: 'acme/app', definition: '13' };
    for (const fields of [{ inputs: { commit_sha: setupRevision } }, { definition: workflow, sha: setupRevision }]) {
      const result = await execute('hv_ci_trigger', { ...args, ...fields });
      expect(result).toMatchObject({ ok: false, error: { code: 'VALIDATION', message: expect.stringContaining('published commit') } });
    }
    expect(dispatch).not.toHaveBeenCalled();
    const result = await execute('hv_ci_trigger', { ...args, inputs: { commit_sha: released } });
    expect(result).toMatchObject({ ok: true, data: { ref: 'release' } });
    expect(dispatch).toHaveBeenCalledWith('acme', 'app', '13', 'release', { commit_sha: released });
  });

  it('checks production when a staging hostname handoff reads the stored setup in a checkout missing its spec file', async () => {
    const { ctx, app, git, spec, execute } = fixture({ handoff: true });
    new ProjectSpecRepository().insert(app.id, 1, spec);
    git('rm', '-q', '.hypervibe/spec.json');
    git('commit', '-qm', 'Checkout without project setup');
    const result = await execute('hv_plan', { project, scope: 'domain-handoff', env: 'staging' });
    expect(result).toMatchObject({ ok: false, error: { code: 'VALIDATION', message: expect.stringContaining('origin/release') } });
    expect(ctx.repos.runs.findByProjectId(app.id)).toHaveLength(0);
  });

  it('checks the canonical production environment when a repository plan omits the environment', async () => {
    const { git, setupRevision, execute } = fixture();
    git('checkout', '-q', '--detach', setupRevision);
    const result = await execute('hv_plan', { project, scope: 'repository' });
    expect(result).toMatchObject({ ok: false, error: { code: 'VALIDATION', message: expect.stringContaining('origin/release') } });
  });

  it('requires a new review outside the checkout for a pre-upgrade staging plan that also locks production', async () => {
    const { app, ctx, execute } = fixture();
    const staging = ctx.repos.environments.create({ projectId: app.id, name: 'staging' });
    const production = ctx.repos.environments.create({ projectId: app.id, name: 'production' });
    const saved = ctx.repos.runs.create({ type: 'plan', projectId: app.id, environmentId: staging.id, plan: {
      kind: 'hv_plan', scope: 'domain-handoff', environmentName: staging.name, lockEnvironmentIds: [production.id],
      actions: [], warnings: [], unmanaged: [], specRevision: 1, observedFingerprint: null,
    } });
    const result = await execute('hv_apply', { planId: saved.id }, directory);
    expect(result).toMatchObject({ ok: false, error: { code: 'VALIDATION', message: expect.stringContaining('preview production') } });
    expect(ctx.repos.runs.findByProjectId(app.id).map(run => run.type)).toEqual(['plan']);
  });
});
