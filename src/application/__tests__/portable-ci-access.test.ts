import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GitHubAdapter } from '../../adapters/providers/github/github.adapter.js';
import { initializeDatabase, SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { SecretStore } from '../../adapters/secrets/secret-store.js';
import { runWithWorkspaceDirectories } from '../../lib/workspace-context.js';
import * as ownerAccess from '../owner-vault-access.js';
import { createCommandContext } from '../context.js';
import { createCommandRegistry } from '../commands.js';

const repository = 'example/site';
const remote = 'https://github.com/' + repository;
const scope = { project: 'site', repository, repositoryId: '815', cloud: 'aws', account: '111122223333' };
const locator = { version: 1, scope, nativeId: 'fixture-vault', vault: { provider: 'aws', account: scope.account, region: 'us-east-1',
  bucket: 'site-private-state', key: 'arn:aws:kms:us-east-1:111122223333:key/00000000-0000-4000-8000-000000000000' } };
const spec = { version: 1, project: scope.project, ownerState: { enabled: true }, gitRemoteUrl: remote,
  environments: { staging: { hosting: { provider: 'aws' }, deploy: { strategy: 'branch', branch: 'main' }, services: { web: { startCommand: 'node server.js' } } } } };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
let temp: string;
beforeEach(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-ci-teammate-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', path.join(temp, 'device'));
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
  vi.stubEnv('GITHUB_ACTIONS', 'true'); // The adapter supplies the observed remote branch in this offline fixture.
  SqliteAdapter.resetInstance(); SecretStore.resetInstance(); initializeDatabase();
});
afterEach(() => {
  SqliteAdapter.resetInstance(); SecretStore.resetInstance(); vi.restoreAllMocks(); vi.unstubAllEnvs();
  fs.rmSync(temp, { recursive: true, force: true });
});
function setup(canonical = false) {
  const source = path.join(temp, 'original');
  const clone = path.join(temp, 'clone');
  fs.mkdirSync(source); git(source, 'init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(source, '.hypervibe'));
  const document = canonical ? { ...spec, devops: { code: { provider: 'github', scope: repository }, ci: { provider: 'github-actions' } } } : spec;
  for (const [name, value] of [['spec', document], ['owner', locator]]) {
    fs.writeFileSync(path.join(source, '.hypervibe', name + '.json'), JSON.stringify(value));
  }
  git(source, 'add', '.hypervibe'); git(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Reviewed setup');
  git(temp, 'clone', '-q', source, clone); git(clone, 'remote', 'set-url', 'origin', remote);
  const sha = git(clone, 'rev-parse', 'HEAD');
  const ctx = createCommandContext(), registry = createCommandRegistry(ctx);
  function connect(scope: string | undefined) {
    const row = ctx.repos.connections.create({ provider: 'github', scope, credentialsEncrypted: ctx.secretStore.encryptObject({ apiToken: 'fixture-only' }) });
    ctx.repos.connections.updateStatus(row.id, 'verified');
  }
  const identity = vi.spyOn(GitHubAdapter.prototype, 'getRepository').mockResolvedValue({ id: 815, full_name: repository, default_branch: 'main' });
  const branch = vi.spyOn(GitHubAdapter.prototype, 'getRef').mockResolvedValue({ ref: 'refs/heads/main', object: { type: 'commit', sha } });
  const list = vi.spyOn(GitHubAdapter.prototype, 'listWorkflows').mockResolvedValue({ total_count: 1,
    workflows: [{ id: 91, name: 'Release staging', path: '.github/workflows/hypervibe-release-staging.yml', state: 'active', created_at: '', updated_at: '' }] });
  const openVault = vi.spyOn(ownerAccess, 'verifyOwnerVault').mockRejectedValue(new Error('CI must not open the owner vault'));
  const dispatch = vi.spyOn(GitHubAdapter.prototype, 'triggerWorkflow').mockResolvedValue(undefined);
  const call = (id: string, input: Record<string, unknown> = {}, dirs = [clone]) => runWithWorkspaceDirectories(dirs, () => registry.execute(id, input));
  return { clone, sha, connect, ctx, identity, branch, list, dispatch, openVault, call };
}
it.each([false, true])('inspects installed workflows from an enrolled clean clone without a project record (canonical=%s)', async canonical => {
  const f = setup(canonical); f.connect(repository);
  const result = await f.call('hv_ci_status', { project: 'site' });
  expect(result, result.error?.message).toMatchObject({ ok: true, data: canonical
    ? { repository: { id: '815' }, definitions: [{ id: '91' }] } : { repository, workflows: [{ id: 91 }] } });
  expect(f.list).toHaveBeenCalledWith('example', 'site');
  const artifacts = vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRunArtifacts').mockResolvedValue({ artifacts: [], total_count: 0 });
  const run = await f.call('hv_ci_status', { include: ['artifacts'], runId: '27' });
  expect(run).toMatchObject({ ok: true, data: { artifacts: [] } });
  expect(run.data).not.toHaveProperty('credentialActivation');
  expect(artifacts).toHaveBeenCalled();
  expect(f.openVault).not.toHaveBeenCalled();
  expect(f.ctx.repos.projects.findAll()).toEqual([]);
  expect((await f.call('hv_deploy', { project: 'site', env: 'staging' })).ok).toBe(false);
});
it.each(['missing connection', 'unverified scope', 'global connection', 'replaced repository', 'unknown repository', 'stale commit', 'wrong origin', 'dirty locator', 'cross-repo override', 'ambiguous workspace'] as const)(
  'stops before inspecting CI on %s', async problem => {
    const f = setup();
    if (problem !== 'missing connection') f.connect(problem === 'global connection' ? undefined : problem === 'unverified scope' ? 'example/another' : repository);
    if (problem === 'unknown repository') f.identity.mockResolvedValue({ id: 815, default_branch: 'main' });
    if (problem === 'replaced repository') f.identity.mockResolvedValue({ id: 816, full_name: repository, default_branch: 'main' });
    if (problem === 'stale commit') f.branch.mockResolvedValue({ ref: 'refs/heads/main', object: { type: 'commit', sha: 'f'.repeat(40) } });
    if (problem === 'wrong origin') git(f.clone, 'remote', 'set-url', 'origin', 'https://github.com/elsewhere/site');
    if (problem === 'dirty locator') fs.appendFileSync(path.join(f.clone, '.hypervibe/owner.json'), '\n');
    const dirs = [f.clone];
    if (problem === 'ambiguous workspace') {
      const other = path.join(temp, 'other'); git(temp, 'clone', '-q', f.clone, other); git(other, 'remote', 'set-url', 'origin', remote); dirs.push(other);
    }
    const result = await f.call('hv_ci_status', problem === 'cross-repo override' ? { repo: 'elsewhere/site' } : {}, dirs);
    expect(result.ok).toBe(false); expect(f.list).not.toHaveBeenCalled();
    expect(f.ctx.repos.projects.findAll()).toEqual([]);
  });
it('refuses a conflicting stored project selection when the requested repository is enrolled', async () => {
  const f = setup(); f.connect(repository);
  f.ctx.repos.projects.create({ name: 'other-project', gitRemoteUrl: 'https://github.com/example/other' });
  const args = { project: 'other-project', repo: repository };
  expect((await f.call('hv_ci_status', args)).ok).toBe(false);
  expect(f.list).not.toHaveBeenCalled();
  expect((await f.call('hv_ci_trigger', { ...args, definition: 'release.yml', ref: 'main' })).ok).toBe(false);
  expect(f.dispatch).not.toHaveBeenCalled();
});
it('limits inspection to valid GitHub branch, workflow and run selectors', async () => {
  const f = setup(); f.connect(repository);
  for (const options of [{ include: ['branch-protection'], branch: 'invalid..branch' }, { include: ['runs'], definition: 'missing filename' },
    { include: ['artifacts'], runId: 'bad-id' }]) {
    expect(await f.call('hv_ci_status', options)).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
  }
  expect(f.ctx.repos.projects.findAll()).toEqual([]);
});
it('keeps dispatch on the enrolled device when the clean clone cannot prove private release safeguards', async () => {
  const f = setup(); f.connect(repository);
  const result = await f.call('hv_ci_trigger', { project: 'site', workflow: 'hypervibe-release-staging.yml', ref: 'main' });
  expect(result.ok).toBe(false);
  expect(result.error?.message).toContain('credential updates');
  expect(result.hint).toContain('enrolled device');
  expect(f.dispatch).not.toHaveBeenCalled(); expect(f.openVault).not.toHaveBeenCalled();
  expect(f.ctx.repos.projects.findAll()).toEqual([]);
});
