/**
 * A checkout that does not reflect the app's real state must never be acted on
 * (issue 879). Real temporary git repositories with a local bare "remote"; no
 * network. Two guards: a command that plans or changes things refuses a
 * checkout that is behind its upstream, and an older copy of the app's setup
 * or bindings file never replaces what Hypervibe has saved since.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { SecretStore } from '../../adapters/secrets/secret-store.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import { checkoutFreshness } from '../../lib/checkout-freshness.js';
import { runWithWorkspaceDirectories } from '../../lib/workspace-context.js';
import { CommandRegistry, createCommandRegistry } from '../commands.js';
import { createCommandContext } from '../context.js';

let base: string;
const cwd = process.cwd();
const git = (dir: string, ...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' } }).trim();
const specOf = (project: string, services: string[]) => ({ version: 1, project, environments: { staging: { hosting: { provider: 'railway' },
  services: Object.fromEntries(services.map((name) => [name, { startCommand: 'npm start' }])) } } });

/** A bare remote, a checkout that is up to date (`app`), and one that is `behind` commits behind (`old/app`). */
function repositories(behind: number): { current: string; stale: string } {
  const remote = path.join(base, 'remote.git');
  git(base, 'init', '--quiet', '--bare', '--initial-branch=main', remote);
  const current = path.join(base, 'app');
  git(base, 'clone', '--quiet', remote, current);
  mkdirSync(path.join(current, '.hypervibe'));
  writeFileSync(path.join(current, '.hypervibe/spec.json'), `${JSON.stringify(specOf('app', ['api']), null, 2)}\n`);
  git(current, 'checkout', '--quiet', '-b', 'main');
  git(current, 'add', '.');
  git(current, 'commit', '--quiet', '-m', 'first');
  git(current, 'push', '--quiet', '-u', 'origin', 'main');
  mkdirSync(path.join(base, 'old'));
  const stale = path.join(base, 'old/app');
  git(base, 'clone', '--quiet', remote, stale);
  for (let n = 1; n <= behind; n++) {
    writeFileSync(path.join(current, `file-${n}.txt`), 'x');
    git(current, 'add', '.');
    git(current, 'commit', '--quiet', '-m', `later ${n}`);
  }
  git(current, 'push', '--quiet');
  return { current, stale };
}

/** The shared command core, through its real execution path, with commands that only record being run. */
function commands() {
  const registry = new CommandRegistry();
  const ran: string[] = [];
  const inputs = { project: z.string().optional(), spec: z.record(z.string(), z.unknown()).optional(), action: z.string().optional(), verifyOnly: z.boolean().optional() };
  for (const name of ['hv_plan', 'hv_apply', 'hv_deploy', 'hv_migrate', 'hv_launch', 'hv_destroy', 'hv_rollback', 'hv_import', 'hv_spec', 'hv_secrets', 'hv_ci_trigger', 'hv_appstore_submit', 'hv_status']) {
    registry.register(name, name, inputs, () => { ran.push(name); return { ok: true, data: {} }; });
  }
  return { ran, run: (name: string, input: Record<string, unknown> = {}) => registry.execute(name, input) };
}

beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), 'hv-stale-'));
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
  vi.stubEnv('HYPERVIBE_DATA_DIR', path.join(base, 'data'));
  // The suite itself may run in CI, where this guard stands aside; each case says whether it is in CI.
  vi.stubEnv('CI', '');
  vi.stubEnv('GITHUB_ACTIONS', '');
  SecretStore.resetInstance();
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(base, 'test.db')).migrate();
});
afterEach(() => {
  process.chdir(cwd);
  vi.unstubAllEnvs();
  SecretStore.resetInstance();
  SqliteAdapter.resetInstance();
  rmSync(base, { recursive: true, force: true });
});

describe('a command that plans or changes things, in a checkout that is behind', () => {
  it('is refused before it runs, with the count and what to do; the same command runs in an up-to-date checkout', async () => {
    const { current, stale } = repositories(14);
    process.chdir(stale);
    for (const name of ['hv_plan', 'hv_apply', 'hv_deploy', 'hv_migrate', 'hv_launch', 'hv_destroy', 'hv_rollback', 'hv_import']) {
      const { ran, run } = commands();
      const result = await run(name);
      expect(result).toMatchObject({ ok: false, error: { message: 'This checkout is 14 commits behind origin/main. Run git pull, then run this again.' } });
      expect(ran).toEqual([]);
    }
    // Saving a setup is refused too; reading it, and commands that do not depend on the checkout, are not.
    const { ran, run } = commands();
    expect((await run('hv_spec', { spec: {} })).ok).toBe(false);
    expect((await run('hv_spec')).ok).toBe(true);
    expect((await run('hv_status')).ok).toBe(true);
    expect(ran).toEqual(['hv_spec', 'hv_status']);
    // The other commands that read the setup and then change something are refused; their modes that only read are not.
    const more = commands();
    for (const [name, input] of [['hv_secrets', { action: 'rotate' }], ['hv_secrets', { action: 'collect' }], ['hv_ci_trigger', {}], ['hv_appstore_submit', {}], ['hv_migrate', { action: 'inspectSource' }]] as const) {
      expect((await more.run(name, input)).ok, `${name} ${JSON.stringify(input)}`).toBe(false);
    }
    for (const [name, input] of [['hv_secrets', { action: 'ages' }], ['hv_secrets', {}], ['hv_rollback', { action: 'preview' }], ['hv_migrate', { verifyOnly: true }]] as const) {
      expect((await more.run(name, input)).ok, `${name} ${JSON.stringify(input)}`).toBe(true);
    }

    process.chdir(current);
    // Uncommitted changes are not a reason to refuse.
    writeFileSync(path.join(current, 'scratch.txt'), 'not committed');
    const upToDate = await commands().run('hv_plan');
    expect(upToDate).toMatchObject({ ok: true });
    expect(upToDate.warnings).toBeUndefined();
    // After pulling, the stale checkout is accepted.
    git(stale, 'pull', '--quiet');
    process.chdir(stale);
    expect((await commands().run('hv_plan')).ok).toBe(true);
  }, 60_000);

  it('judges a feature branch by its own upstream, and a worktree like any checkout', async () => {
    const { current, stale } = repositories(1);
    // A feature branch that is up to date with its own upstream is fine although main has moved on.
    git(stale, 'checkout', '--quiet', '-b', 'feature');
    git(stale, 'push', '--quiet', '-u', 'origin', 'feature');
    process.chdir(stale);
    expect((await commands().run('hv_plan')).ok).toBe(true);
    // Someone else pushes to that branch: now this checkout is behind it.
    git(current, 'fetch', '--quiet');
    git(current, 'checkout', '--quiet', 'feature');
    writeFileSync(path.join(current, 'more.txt'), 'x');
    git(current, 'add', '.');
    git(current, 'commit', '--quiet', '-m', 'on the feature branch');
    git(current, 'push', '--quiet');
    expect((await commands().run('hv_plan')).error?.message).toBe('This checkout is 1 commit behind origin/feature. Run git pull, then run this again.');

    const tree = path.join(base, 'tree');
    git(stale, 'fetch', '--quiet', 'origin', 'main');
    git(stale, 'worktree', 'add', '-b', 'side', tree, 'origin/main~1');
    git(tree, 'branch', '--quiet', '--set-upstream-to=origin/main');
    process.chdir(tree);
    expect((await commands().run('hv_apply')).error?.message).toBe('This checkout is 1 commit behind origin/main. Run git pull, then run this again.');
  }, 60_000);

  it('says so when it could not check, and never calls that up to date', async () => {
    const { stale } = repositories(2);
    git(stale, 'pull', '--quiet');
    process.chdir(stale);
    // The remote cannot be reached: the command runs, and its result says the checkout could not be confirmed.
    git(stale, 'remote', 'set-url', 'origin', path.join(base, 'gone.git'));
    const unreachable = await commands().run('hv_plan');
    expect(unreachable.ok).toBe(true);
    expect(unreachable.warnings).toEqual([expect.stringMatching(/could not confirm this checkout is up to date: origin could not be reached/)]);
    expect(await checkoutFreshness()).toMatchObject({ state: 'unchecked' });
    // What was fetched earlier still counts: known to be behind, and now offline, is refused all the same.
    const { stale: known } = { stale: path.join(base, 'known') };
    git(base, 'clone', '--quiet', path.join(base, 'remote.git'), known);
    git(known, 'reset', '--quiet', '--hard', 'HEAD~2');
    git(known, 'remote', 'set-url', 'origin', path.join(base, 'gone.git'));
    process.chdir(known);
    expect((await commands().run('hv_plan')).error?.message).toBe('This checkout is 2 commits behind origin/main. Run git pull, then run this again.');
    process.chdir(stale);
    // No upstream, and no branch at all.
    git(stale, 'checkout', '--quiet', '-b', 'local-only');
    expect((await commands().run('hv_plan')).warnings).toEqual([expect.stringContaining('branch local-only has no upstream branch')]);
    git(stale, 'checkout', '--quiet', '--detach');
    expect((await commands().run('hv_plan')).warnings).toEqual([expect.stringContaining('not on a branch')]);
  }, 60_000);

  it('never hands git a remote or branch name that could be read as an option', async () => {
    const { stale } = repositories(0);
    // A branch whose name starts with a dash, as a repository's own configuration can name one.
    git(stale, 'update-ref', 'refs/heads/-q', 'HEAD');
    git(stale, 'push', '--quiet', 'origin', 'refs/heads/-q:refs/heads/-q');
    git(stale, 'symbolic-ref', 'HEAD', 'refs/heads/-q');
    git(stale, 'config', 'branch.-q.remote', 'origin');
    git(stale, 'config', 'branch.-q.merge', 'refs/heads/-q');
    process.chdir(stale);
    const result = await commands().run('hv_plan');
    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([expect.stringContaining('has a name Hypervibe will not hand to git')]);
    git(stale, 'config', 'branch.-q.remote', '--upload-pack=touch pwned');
    expect((await commands().run('hv_plan')).warnings).toHaveLength(1);
  }, 60_000);

  it('checks the checkout of the app the command is for, in a session with several directories', async () => {
    const { current, stale } = repositories(2);
    // Another app's checkout, up to date, listed first; the app the command names is the one that is behind.
    const other = path.join(base, 'other');
    mkdirSync(path.join(other, '.hypervibe'), { recursive: true });
    git(other, 'init', '--quiet');
    writeFileSync(path.join(other, '.hypervibe/spec.json'), `${JSON.stringify(specOf('other', ['api']))}\n`);
    const refused = await runWithWorkspaceDirectories([other, stale], () => commands().run('hv_plan', { project: 'app' }));
    expect(refused.error?.message).toBe(`This checkout (${stale}) is 2 commits behind origin/main. Run git pull, then run this again.`);
    // And a command for the other app is not held to this app's stale checkout.
    expect((await runWithWorkspaceDirectories([stale, other], () => commands().run('hv_plan', { project: 'other' }))).ok).toBe(true);
    expect((await runWithWorkspaceDirectories([other, current], () => commands().run('hv_plan', { project: 'app' }))).ok).toBe(true);
  }, 60_000);

  it('stands aside in CI, which deploys the commit it was given, and for a directory that holds no app setup', async () => {
    const { stale } = repositories(3);
    process.chdir(stale);
    expect(await checkoutFreshness()).toEqual({ state: 'behind', count: 3, upstream: 'origin/main' });
    vi.stubEnv('GITHUB_ACTIONS', 'true');
    expect(await checkoutFreshness()).toEqual({ state: 'not-applicable' });
    const inCi = await commands().run('hv_deploy');
    expect(inCi.ok).toBe(true);
    expect(inCi.warnings).toBeUndefined();
    vi.stubEnv('GITHUB_ACTIONS', '');
    rmSync(path.join(stale, '.hypervibe'), { recursive: true });
    expect(await checkoutFreshness()).toEqual({ state: 'not-applicable' });
  }, 60_000);
});

describe('repository setup and recorded provider bindings', () => {
  it('reads a committed Git revert as desired state and lets a teammate edit it normally', async () => {
    const { current } = repositories(0);
    process.chdir(current);
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'app', defaultPlatform: 'railway' });
    const store = new SpecStore();
    const file = path.join(current, '.hypervibe/spec.json');
    store.replace(project, specOf('app', ['api']));
    git(current, 'add', '.hypervibe/spec.json');
    git(current, 'commit', '--allow-empty', '-qm', 'record normalized setup');
    const second = store.replace(project, specOf('app', ['api', 'worker']));
    git(current, 'add', '.hypervibe/spec.json');
    git(current, 'commit', '-qm', 'add worker');
    git(current, 'revert', '--no-edit', 'HEAD');
    git(current, 'push', '--quiet');
    expect(Object.keys(store.preview(project)!.environments.staging!.services)).toEqual(['api']);
    expect(store.get(project)!.revision).toBe(second.revision + 1);
    const edited = await createCommandRegistry(ctx).execute('hv_spec', { project: 'app', spec: {
      environments: { staging: { services: { extra: { startCommand: 'npm start' } } } },
    } });
    expect(edited.ok, JSON.stringify(edited)).toBe(true);
    expect(Object.keys(JSON.parse(readFileSync(file, 'utf8')).environments.staging.services)).toEqual(['api', 'extra']);
  });

  it('never uses a touched stale export to replace provider identities or recreate another environment', () => {
    const { current } = repositories(0);
    process.chdir(current);
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'app', defaultPlatform: 'railway' });
    const env = ctx.repos.environments.create({ projectId: project.id, name: 'staging', platformBindings: {
      projectId: 'existing', services: { api: { serviceId: 'svc-current' } },
    } });
    const file = path.join(current, '.hypervibe/bindings.json');
    const stale = { version: 1, project: 'app', environments: {
      gone: { platformBindings: { projectId: 'gone' } },
      staging: { platformBindings: { projectId: 'existing', services: { api: { serviceId: 'svc-old' } } } },
    } };
    writeFileSync(file, JSON.stringify(stale));
    for (const time of [env.updatedAt.getTime() + 60_000, env.updatedAt.getTime() - 60_000]) {
      utimesSync(file, new Date(time), new Date(time));
      expect(() => ctx.resolveProject({ project: project.id })).toThrow(/bindings.*conflict|conflict.*bindings/i);
      expect(ctx.repos.environments.findById(env.id)!.platformBindings).toEqual(env.platformBindings);
      expect(ctx.repos.environments.findByProjectAndName(project.id, 'gone')).toBeNull();
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(stale);
    }
  });

  const bindingsFile = '.hypervibe/bindings.json';
  function publishService(checkout: string, serviceId: string) {
    const platformBindings = { projectId: 'host-project', services: { api: { serviceId } } };
    writeFileSync(path.join(checkout, bindingsFile), JSON.stringify({
      version: 1, project: 'app', environments: { staging: { platformBindings } },
    }));
    git(checkout, 'add', bindingsFile);
    git(checkout, 'commit', '-qm', 'Bind ' + serviceId);
    git(checkout, 'push', '-q');
    return platformBindings;
  }

  it('hydrates a teammate offline and accepts a published update after pulling, regardless of file time', () => {
    const { current, stale } = repositories(0);
    const initial = publishService(current, 'svc-1');
    git(stale, 'pull', '-q');
    git(stale, 'config', 'remote.origin.uploadpack', 'false');
    process.chdir(stale);
    const ctx = createCommandContext();
    const project = ctx.resolveProjectOrThrow({ project: 'app' });
    const env = ctx.repos.environments.findByProjectAndName(project.id, 'staging')!;
    expect(env.platformBindings).toEqual(initial);
    git(stale, 'config', '--unset', 'remote.origin.uploadpack');
    const next = publishService(current, 'svc-2');
    git(stale, 'pull', '-q');
    const oldTime = new Date(env.updatedAt.getTime() - 60_000);
    utimesSync(path.join(stale, bindingsFile), oldTime, oldTime);
    expect(ctx.resolveProjectOrThrow({ project: project.id }).id).toBe(project.id);
    expect(ctx.repos.environments.findById(env.id)!.platformBindings).toEqual(next);
  });

  it('keeps the published A after A → B → A when a second checkout still contains B', () => {
    const { current, stale } = repositories(0);
    const initial = publishService(current, 'svc-A');
    process.chdir(current);
    const ctx = createCommandContext();
    const project = ctx.resolveProjectOrThrow({ project: 'app' });
    const env = ctx.repos.environments.findByProjectAndName(project.id, 'staging')!;
    const next = publishService(current, 'svc-B');
    ctx.resolveProjectOrThrow({ project: project.id });
    expect(ctx.repos.environments.findById(env.id)!.platformBindings).toEqual(next);
    git(stale, 'pull', '-q');
    publishService(current, 'svc-A');
    ctx.resolveProjectOrThrow({ project: project.id });
    expect(ctx.repos.environments.findById(env.id)!.platformBindings).toEqual(initial);
    process.chdir(stale);
    expect(() => ctx.resolveProjectOrThrow({ project: project.id })).toThrow(/bindings.*conflict/i);
    expect(ctx.repos.environments.findById(env.id)!.platformBindings).toEqual(initial);
  });

  it('preserves a newer provider change even when a checkout still matches the published export', () => {
    const { current, stale } = repositories(0);
    const initial = publishService(current, 'svc-A');
    process.chdir(current);
    const ctx = createCommandContext();
    const project = ctx.resolveProjectOrThrow({ project: 'app' });
    const env = ctx.repos.environments.findByProjectAndName(project.id, 'staging')!;
    const next = publishService(current, 'svc-B');
    ctx.resolveProjectOrThrow({ project: project.id });
    expect(ctx.repos.environments.findById(env.id)!.platformBindings).toEqual(next);
    git(stale, 'pull', '-q');
    ctx.repos.environments.update(env.id, { platformBindings: initial });
    process.chdir(stale);
    expect(() => ctx.resolveProjectOrThrow({ project: project.id })).toThrow(/bindings.*conflict/i);
    expect(ctx.repos.environments.findById(env.id)!.platformBindings).toEqual(initial);

    // Once the owner publishes the verified local change, the next published
    // replacement can again be received by this device.
    process.chdir(current);
    publishService(current, 'svc-A');
    ctx.resolveProjectOrThrow({ project: project.id });
    const latest = publishService(current, 'svc-C');
    ctx.resolveProjectOrThrow({ project: project.id });
    expect(ctx.repos.environments.findById(env.id)!.platformBindings).toEqual(latest);
  });
});
