import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { SecretStore } from '../../adapters/secrets/secret-store.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import { RunRepository } from '../../adapters/db/repositories/run.repository.js';
import { runWithWorkspaceDirectories } from '../../lib/workspace-context.js';
import { CommandRegistry, createCommandRegistry } from '../commands.js';
import { createCommandContext } from '../context.js';

let base: string;
const cwd = process.cwd();
const git = (dir: string, ...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' } }).trim();
const specOf = (project: string, services: string[]) => ({ version: 1, project, environments: { staging: { hosting: { provider: 'cloudrun' },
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

beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), 'hv-stale-'));
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
  vi.stubEnv('HYPERVIBE_DATA_DIR', path.join(base, 'data'));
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

describe('production source', () => {
  function fixture() {
    const { current, stale } = repositories(0);
    const spec = specOf('app', ['web']);
    writeFileSync(path.join(current, '.hypervibe/spec.json'), JSON.stringify({ ...spec, environments: { staging: { ...spec.environments.staging, production: false }, production: { ...spec.environments.staging, production: true } } }));
    git(current, 'commit', '-qam', 'Production'); git(current, 'push', '-q');
    git(stale, 'pull', '-q'); process.chdir(stale);
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'app' });
    const env = ctx.repos.environments.create({ projectId: project.id, name: 'production' });
    const registry = new CommandRegistry(ctx);
    const ran: string[] = [];
    for (const name of ['hv_plan', 'hv_apply', 'hv_deploy', 'hv_spec', 'hv_status']) {
      registry.register(name, name, { scope: z.string().optional(), env: z.string().optional(), planId: z.string().optional(), project: z.string().optional(), spec: z.object({}).optional() }, () => {
        ran.push(name);
        const run = name === 'hv_plan' && new RunRepository().create({ projectId: project.id, environmentId: env.id, type: 'plan',
          plan: { kind: 'hv_plan', environmentName: 'production', specRevision: 1, observedFingerprint: null, actions: [], unmanaged: [], warnings: [] } });
        return { ok: true, data: run ? { planId: run.id } : {} };
      });
    }
    return { ctx, current, stale, ran, project, run: (name: string, args = {}): ReturnType<typeof registry.execute> => registry.execute(name, args) };
  }
  it('rejects a published feature tip, even in CI, while allowing an old checkout for edits, inspection and staging', async () => {
    const { current, stale, ran, run } = fixture();
    git(stale, 'switch', '-qc', 'feature'); writeFileSync(path.join(stale, 'work'), 'new');
    git(stale, 'add', '.'); git(stale, 'commit', '-qm', 'Feature'); git(stale, 'push', '-qu', 'origin', 'feature');
    vi.stubEnv('CI', 'true');
    expect((await run('hv_deploy', { env: 'production' })).ok).toBe(false); expect(ran).toEqual([]);
    git(stale, 'switch', '-q', 'main');
    writeFileSync(path.join(current, 'merged'), 'new'); git(current, 'add', '.'); git(current, 'commit', '-qm', 'Merge'); git(current, 'push', '-q');
    vi.stubEnv('CI', '');
    expect((await run('hv_spec', { spec: {} })).ok).toBe(true);
    expect((await run('hv_status')).ok).toBe(true);
    expect((await run('hv_deploy', { env: 'staging' })).ok).toBe(true);
  });
  it('protects the published live environment even when a teammate has its older spec', async () => {
    const { current, stale, run, ran } = fixture();
    const config = path.join(current, '.hypervibe/spec.json');
    const spec = JSON.parse(readFileSync(config, 'utf8'));
    spec.environments.storefront = { ...spec.environments.staging, production: true };
    spec.environments.staging.production = true;
    spec.environments.preprod = { ...spec.environments.staging, production: false };
    writeFileSync(config, JSON.stringify(spec));
    git(current, 'commit', '-qam', 'Mark the customer-facing environment'); git(current, 'push', '-q');
    expect((await run('hv_deploy', { env: 'storefront' })).ok).toBe(false);
    expect((await run('hv_deploy')).ok).toBe(false);
    expect(ran).toEqual([]);
    expect((await run('hv_deploy', { env: 'preprod' })).ok).toBe(true);
    git(stale, 'pull', '-q');
    expect((await run('hv_deploy', { env: 'storefront' })).ok).toBe(true);
  });

  it('allows a preview against an empty Git origin and requires the live setup to be published', async () => {
    const { stale, run } = fixture();
    const empty = path.join(base, 'new-app.git');
    git(base, 'init', '--bare', '--quiet', '--initial-branch=main', empty);
    git(stale, 'remote', 'set-url', 'origin', empty);
    expect((await run('hv_plan', { env: 'staging' })).ok).toBe(true);
    expect((await run('hv_deploy', { env: 'production' })).ok).toBe(false);
  });

  it('requires the same reviewed revision on apply even after pulling a newer commit', async () => {
    const { current, stale, run, ran, project } = fixture();
    const review = await run('hv_plan', { project: project.id, env: 'production' });
    expect(review.ok).toBe(true);
    writeFileSync(path.join(current, 'change'), 'next'); git(current, 'add', '.');
    git(current, 'commit', '-qm', 'Another member merged'); git(current, 'push', '-q'); git(stale, 'pull', '-q');
    expect((await run('hv_apply', review.data as object)).ok).toBe(false); expect(ran).toEqual(['hv_plan']);
    const fresh = await run('hv_plan', { env: 'production' });
    expect((await run('hv_apply', fresh.data as object)).ok).toBe(true);
  });
  it('uses the published production branch, accepts its detached commit and rejects changed binding inputs', async () => {
    const { current, stale, run } = fixture();
    const config = path.join(current, '.hypervibe/spec.json');
    const spec = JSON.parse(readFileSync(config, 'utf8')); spec.environments.production.deploy = { strategy: 'branch', branch: 'live' };
    writeFileSync(config, JSON.stringify(spec)); git(current, 'commit', '-qam', 'Choose live'); git(current, 'push', '-q');
    git(current, 'switch', '-qc', 'live'); writeFileSync(path.join(current, 'release'), 'x');
    git(current, 'add', '.'); git(current, 'commit', '-qm', 'Release'); git(current, 'push', '-qu', 'origin', 'live');
    git(stale, 'fetch', '-q'); git(stale, 'checkout', '-q', '--detach', 'origin/live');
    expect((await run('hv_deploy', { env: 'production' })).ok).toBe(true);
    writeFileSync(path.join(stale, '.hypervibe/bindings.json'), '{}');
    expect((await run('hv_deploy', { env: 'production' })).ok).toBe(false);
  });
  it.each(['aws', 'azure'] as const)('admits rollback after a local %s release export, and checks edits to that export', async provider => {
    const { current } = repositories(0);
    process.chdir(current);
    const origin = 'file://mirror' + path.join(base, 'remote.git');
    git(current, 'remote', 'set-url', 'origin', origin);
    const services = { web: { serviceId: 'bound-service', url: 'https://service.example.test' } };
    writeFileSync(path.join(current, '.hypervibe/spec.json'), JSON.stringify({ version: 1, project: 'app',
      environments: { production: { hosting: { provider }, services: { web: {} } } } }));
    const ctx = createCommandContext();
    const project = ctx.resolveProjectOrThrow({});
    const initial = { provider, projectId: 'account', environmentId: 'region', services, [provider]: { kind: 'opentofu' } };
    const env = ctx.repos.environments.create({ projectId: project.id, name: 'production', platformBindings: initial });
    git(current, 'add', '.hypervibe'); git(current, 'commit', '-qm', 'Publish bound production service'); git(current, 'push', '-q');
    const digest = 'example.registry/app@sha256:' + 'a'.repeat(64);
    const result = provider === 'aws' ? { imageUri: digest, imageHasDockerfile: true } : { image: digest, imageCommit: 'a'.repeat(40), imageEvidence: 'release',
      verifiedWebReleases: { web: { image: digest, commit: 'a'.repeat(40), hostname: 'service.example.test', revisionId: 'prior-revision' } } };
    ctx.repos.environments.updatePlatformBindings(env.id, { [provider]: { kind: 'opentofu', ...result } });
    const registry = new CommandRegistry(ctx);
    registry.register('hv_rollback', 'Resolve the selected rollback environment', { env: z.string() }, () => {
      expect(ctx.resolveProjectOrThrow({}).id).toBe(project.id);
      return { ok: true };
    });
    const rollback = () => registry.execute('hv_rollback', { env: 'production' });
    const file = path.join(current, '.hypervibe/bindings.json');
    const raw = readFileSync(file, 'utf8');
    // A release keeps its image on this computer, so the committed file stays as published.
    expect(git(current, 'status', '--porcelain', '--', '.hypervibe/bindings.json')).toBe('');
    expect(raw).not.toContain(digest);
    const restored = await rollback();
    expect(restored.ok, JSON.stringify(restored.error)).toBe(true);
    writeFileSync(file, raw.replace('"kind": "opentofu"', `"kind": "opentofu",\n        "${provider === 'aws' ? 'imageUri' : 'image'}": "edited-image"`));
    expect(readFileSync(file, 'utf8')).toContain('edited-image');
    expect((await rollback()).ok).toBe(false);
    writeFileSync(file, raw);
    ctx.repos.environments.updatePlatformBindings(env.id, { services: { web: { ...services.web, serviceId: 'different-service' } } });
    expect((await rollback()).ok).toBe(false);
  });

  it('checks the matching origin even when an older checkout has no setup file', async () => {
    const { stale, project, ctx, run, ran } = fixture();
    ctx.repos.projects.update(project.id, { gitRemoteUrl: git(stale, 'remote', 'get-url', 'origin') });
    git(stale, 'switch', '-qc', 'old');
    git(stale, 'rm', '-q', '.hypervibe/spec.json'); git(stale, 'commit', '-qm', 'Old checkout without setup');
    expect((await run('hv_deploy', { project: project.id, env: 'production' })).ok).toBe(false);
    expect((await run('hv_deploy', { env: 'production' })).ok).toBe(false);
    expect(ran).toEqual([]);
  });
  it('cannot redirect the production branch from a feature branch or apply from another workspace', async () => {
    const { current, stale, run } = fixture();
    const plan = await run('hv_plan', { env: 'production' });
    expect(plan.ok).toBe(true);
    const result = await runWithWorkspaceDirectories([base], () => run('hv_apply', plan.data as object));
    expect(result.ok).toBe(false);
    const config = path.join(stale, '.hypervibe/spec.json');
    const spec = JSON.parse(readFileSync(config, 'utf8')); spec.environments.production.deploy = { strategy: 'branch', branch: 'feature' };
    git(stale, 'switch', '-qc', 'feature'); writeFileSync(config, JSON.stringify(spec));
    git(stale, 'commit', '-qam', 'Choose feature'); git(stale, 'push', '-qu', 'origin', 'feature');
    expect((await run('hv_deploy', { env: 'production' })).ok).toBe(false);
    expect((await runWithWorkspaceDirectories([current], () => run('hv_deploy', { env: 'production' }))).ok).toBe(true);
  });
  it('applies a reviewed billing report independently of application source', async () => {
    const { ctx, project, run } = fixture();
    const env = ctx.repos.environments.findByProjectAndName(project.id, 'production')!;
    const saved = ctx.repos.runs.create({ projectId: project.id, environmentId: env.id, type: 'plan', plan: { scope: 'spend', environmentName: 'production' } });
    expect((await run('hv_apply', { planId: saved.id })).ok).toBe(true);
  });
  it('keeps a production change from running when the production branch cannot be read', async () => {
    const { stale, run } = fixture();
    git(stale, 'remote', 'set-url', 'origin', path.join(base, 'offline.git'));
    expect((await run('hv_deploy', { env: 'production' })).ok).toBe(false);
    expect((await run('hv_spec', { spec: {} })).ok).toBe(true);
  });
});


describe('repository setup and recorded provider bindings', () => {
  it.each([false, true])('keeps published migration settings and IDs when an old checkout has a target binding: %s', async hasOldTarget => {
    const { current, stale } = repositories(0);
    process.chdir(current);
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'app' });
    const store = new SpecStore();
    const initial = specOf(project.name, ['api']);
    store.replace(project, { ...initial, environments: { staging: { ...initial.environments.staging, production: false } } });
    ctx.repos.environments.create({ projectId: project.id, name: 'staging', platformBindings: { projectId: 'source-project' } });
    const binding = { provider: 'cloudrun', projectId: 'example-bound-project', environmentId: 'us-central1' };
    const target = { production: false, hosting: { provider: 'cloudrun', gcpProjectId: binding.projectId }, services: { api: {} } };
    const oldTarget = hasOldTarget ? ctx.repos.environments.create({ projectId: project.id, name: 'target',
      platformBindings: { ...binding, services: { api: { serviceId: 'old-service' } } } }) : undefined;
    git(current, 'add', '.hypervibe');
    git(current, 'commit', '-qm', 'Record the earlier bindings');
    git(current, 'push', '-q');
    git(stale, 'pull', '--ff-only', '-q');

    const latest = specOf(project.name, ['api', 'worker']);
    const saved = store.replace(project, { ...latest, environments: { staging: { ...latest.environments.staging, production: false }, target } });
    const platformBindings = { ...binding, services: { api: { serviceId: 'current-service' } } };
    const env = oldTarget ? ctx.repos.environments.update(oldTarget.id, { platformBindings })!
      : ctx.repos.environments.create({ projectId: project.id, name: 'target', platformBindings });
    git(current, 'add', '.hypervibe');
    git(current, 'commit', '-qm', 'Publish the target project and current service');
    git(current, 'push', '-q');

    process.chdir(stale);
    const specFile = path.join(stale, '.hypervibe/spec.json');
    const bindingsFile = path.join(stale, '.hypervibe/bindings.json');
    const dotenv = path.join(stale, '.env.example');
    writeFileSync(dotenv, '# Local template\n');
    const original = readFileSync(specFile, 'utf8');
    const oldBindings = readFileSync(bindingsFile, 'utf8');
    const commands = createCommandRegistry(ctx);
    for (const [command, args] of [['hv_plan', { env: 'staging' }], ['hv_migrate', { from: 'staging', to: 'target' }]] as const) {
      const result = await commands.execute(command, { project: project.name, ...args });
      expect(result).toMatchObject({ ok: false, error: { message: expect.stringMatching(/differs from its recorded revision|bindings differ/i) } });
      expect(readFileSync(specFile, 'utf8')).toBe(original);
      expect(readFileSync(bindingsFile, 'utf8')).toBe(oldBindings);
      expect(readFileSync(dotenv, 'utf8')).toBe('# Local template\n');
      expect(store.latestRevision(project.id)).toBe(saved.revision);
      expect(ctx.repos.environments.findById(env.id)).toEqual(env);
      expect(git(stale, 'status', '--porcelain')).toBe('?? .env.example');
    }
  });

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
  function publishService(checkout: string, serviceId: string, environment = 'staging') {
    const platformBindings = { projectId: 'host-project', services: { api: { serviceId } } };
    writeFileSync(path.join(checkout, bindingsFile), JSON.stringify({
      version: 1, project: 'app', environments: { [environment]: { platformBindings } },
    }));
    git(checkout, 'add', bindingsFile);
    git(checkout, 'commit', '-qm', 'Bind ' + serviceId);
    git(checkout, 'push', '-q');
    return platformBindings;
  }

  it('adopts updated production IDs published on the configured release branch', async () => {
    const { current, stale } = repositories(0);
    const spec = specOf('app', ['api']);
    writeFileSync(path.join(current, '.hypervibe/spec.json'), JSON.stringify({ ...spec, environments: {
      production: { ...spec.environments.staging, deploy: { strategy: 'branch', branch: 'live' } },
    } }));
    git(current, 'commit', '-qam', 'Choose production branch'); git(current, 'push', '-q');
    git(current, 'switch', '-qc', 'live'); git(current, 'push', '-qu', 'origin', 'live');
    publishService(current, 'first', 'production');
    git(stale, 'fetch', '-q'); git(stale, 'switch', '-q', 'live'); process.chdir(stale);
    const ctx = createCommandContext();
    const project = ctx.resolveProjectOrThrow({ project: 'app' });
    const updated = publishService(current, 'next', 'production');
    git(stale, 'pull', '-q');
    const commands = new CommandRegistry(ctx);
    commands.register('hv_plan', 'Plan using recorded resource IDs', { env: z.string() }, () => {
      ctx.resolveProjectOrThrow({ project: project.id });
      return { ok: true };
    });
    const result = await commands.execute('hv_plan', { env: 'production' });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(ctx.repos.environments.findByProjectAndName(project.id, 'production')!.platformBindings).toEqual(updated);
  });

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

  it('reads status after two devices release and publish in turn', async () => {
    const { current, stale } = repositories(0);
    for (const checkout of [current, stale]) git(checkout, 'remote', 'set-url', 'origin', 'file://mirror' + path.join(base, 'remote.git'));
    const spec = { version: 1, project: 'app', environments: { staging: { hosting: { provider: 'azure' }, services: {} } } };
    writeFileSync(path.join(current, '.hypervibe/spec.json'), JSON.stringify(spec));
    git(current, 'commit', '-qam', 'Configure Azure'); git(current, 'push', '-q');
    const first = { provider: 'azure', projectId: 'subscription', environmentId: 'group', azure: { kind: 'opentofu', imageCommit: 'a'.repeat(40) } };
    writeFileSync(path.join(current, bindingsFile), JSON.stringify({ version: 1, project: 'app', environments: { staging: { platformBindings: first } } }, null, 2) + '\n');
    git(current, 'add', bindingsFile); git(current, 'commit', '-qm', 'Bind application'); git(current, 'push', '-q');
    const open = (checkout: string, database: string) => {
      process.chdir(checkout);
      SqliteAdapter.resetInstance(); SqliteAdapter.getInstance(path.join(base, database)).migrate();
      const ctx = createCommandContext();
      const project = ctx.resolveProjectOrThrow({ project: 'app' });
      new SpecStore().get(project);
      return { ctx, project, env: ctx.repos.environments.findByProjectAndName(project.id, 'staging')! };
    };
    const release = (checkout: string, database: string, letter: string) => {
      const { ctx, env } = open(checkout, database);
      ctx.repos.environments.updatePlatformBindings(env.id, { azure: { ...first.azure, imageCommit: letter.repeat(40) } });
      if (letter === 'b') ctx.repos.environments.create({ projectId: env.projectId, name: 'testing', platformBindings: { projectId: 'separate' } });
      // A release changes nothing in the committed file, so only the first device's new environment is there to publish.
      if (letter === 'b') { git(checkout, 'commit', '-qam', 'Publish the new environment'); git(checkout, 'push', '-q'); }
      else expect(git(checkout, 'status', '--porcelain')).toBe('');
    };
    release(current, 'first.db', 'b');
    git(stale, 'pull', '-q'); release(stale, 'second.db', 'c');
    process.chdir(current); git(current, 'pull', '-q');
    SqliteAdapter.resetInstance(); SqliteAdapter.getInstance(path.join(base, 'first.db')).migrate();
    const ctx = createCommandContext();
    const env = ctx.repos.environments.findByProjectId(ctx.repos.projects.findAll()[0]!.id)[0]!;
    const status = await createCommandRegistry(ctx).execute('hv_status', { env: 'staging' });
    expect(status.ok, JSON.stringify(status.error)).toBe(true);
    expect(ctx.repos.environments.findById(env.id)).toEqual(env);
    expect(ctx.resolveProjectOrThrow({}).name).toBe('app');
    // Each device keeps the record of its own release; the other's is read from Azure when it is needed.
    expect(ctx.repos.environments.findById(env.id)!.platformBindings.azure).toMatchObject({ imageCommit: 'b'.repeat(40) });
  });

  it('takes a teammate\'s published change after this device made a write that published nothing', () => {
    const { current, stale } = repositories(0);
    for (const checkout of [current, stale]) git(checkout, 'remote', 'set-url', 'origin', 'file://mirror' + path.join(base, 'remote.git'));
    const spec = { version: 1, project: 'app', environments: { staging: { hosting: { provider: 'aws' }, services: { web: {} } } } };
    writeFileSync(path.join(current, '.hypervibe/spec.json'), JSON.stringify(spec));
    git(current, 'commit', '-qam', 'Configure AWS'); git(current, 'push', '-q');
    const first = { provider: 'aws', projectId: 'account', environmentId: 'region', services: { web: { serviceId: 'one' } }, aws: { kind: 'opentofu' } };
    writeFileSync(path.join(current, bindingsFile), JSON.stringify({ version: 1, project: 'app', environments: { staging: { platformBindings: first } } }, null, 2) + '\n');
    git(current, 'add', bindingsFile); git(current, 'commit', '-qm', 'Bind application'); git(current, 'push', '-q');
    const open = (checkout: string, database: string) => {
      process.chdir(checkout);
      SqliteAdapter.resetInstance(); SqliteAdapter.getInstance(path.join(base, database)).migrate();
      const ctx = createCommandContext();
      const project = ctx.resolveProjectOrThrow({ project: 'app' });
      new SpecStore().get(project);
      return { ctx, env: ctx.repos.environments.findByProjectAndName(project.id, 'staging')! };
    };
    // This device records something that is never written to the repository, so the committed file does not change.
    const mine = open(current, 'first.db');
    mine.ctx.repos.environments.updatePlatformBindings(mine.env.id, { delegatedEnvBindings: { noted: 'locally' } });
    expect(git(current, 'status', '--porcelain')).toBe('');
    // A teammate applies an infrastructure change and publishes it.
    git(stale, 'pull', '-q');
    const theirs = open(stale, 'second.db');
    theirs.ctx.repos.environments.updatePlatformBindings(theirs.env.id, { services: { web: { serviceId: 'two' } } });
    git(stale, 'commit', '-qam', 'Publish the replaced service'); git(stale, 'push', '-q');
    // Pulling it must not lock this device out, and must not cost it its own release record.
    git(current, 'pull', '-q');
    const after = open(current, 'first.db');
    expect(after.env.platformBindings).toMatchObject({ services: { web: { serviceId: 'two' } }, delegatedEnvBindings: { noted: 'locally' } });
  });

  it('accepts a teammate’s replacement after a private update while another environment awaited publication', () => {
    const { current, stale } = repositories(0);
    publishService(current, 'first');
    process.chdir(current);
    const ctx = createCommandContext();
    const project = ctx.resolveProjectOrThrow({ project: 'app' });
    const environments = ctx.repos.environments;
    const staging = environments.findByProjectAndName(project.id, 'staging')!;
    const testing = environments.create({ projectId: project.id, name: 'testing', platformBindings: { projectId: 'separate' } });
    const file = path.join(current, bindingsFile);
    const before = readFileSync(file, 'utf8');
    environments.updatePlatformBindings(staging.id, { delegatedEnvBindings: { noted: 'locally' } });
    expect(readFileSync(file, 'utf8')).toBe(before);
    git(current, 'commit', '-qam', 'Publish testing'); git(current, 'push', '-q');

    git(stale, 'pull', '-q');
    const next = { projectId: 'host-project', services: { api: { serviceId: 'replacement' } } };
    writeFileSync(path.join(stale, bindingsFile), JSON.stringify({ version: 1, project: 'app', environments: {
      staging: { platformBindings: next }, testing: { platformBindings: testing.platformBindings },
    } }));
    git(stale, 'commit', '-qam', 'Replace staging service'); git(stale, 'push', '-q');
    git(current, 'pull', '-q');
    ctx.resolveProjectOrThrow({ project: project.id });
    expect(environments.findById(staging.id)?.platformBindings).toEqual({ ...next, delegatedEnvBindings: { noted: 'locally' } });
    expect(environments.findById(testing.id)?.platformBindings).toEqual(testing.platformBindings);
    expect(git(current, 'status', '--porcelain')).toBe('');
  });

  it('protects an unpublished replacement when a teammate publishes a different service', () => {
    const { current, stale } = repositories(0);
    publishService(current, 'first');
    process.chdir(current);
    const ctx = createCommandContext();
    const project = ctx.resolveProjectOrThrow({ project: 'app' });
    const environments = ctx.repos.environments;
    const staging = environments.findByProjectAndName(project.id, 'staging')!;
    environments.create({ projectId: project.id, name: 'testing', platformBindings: { projectId: 'separate' } });
    const local = { api: { serviceId: 'unpublished' } };
    environments.updatePlatformBindings(staging.id, { services: local });
    git(stale, 'pull', '-q');
    publishService(stale, 'replacement');
    process.chdir(stale);
    expect(() => ctx.resolveProjectOrThrow({ project: project.id })).toThrow(/bindings.*conflict/i);
    expect(environments.findById(staging.id)?.platformBindings.services).toEqual(local);
  });

  it('can still prove an earlier export after a private conditional write and a lost race', () => {
    const { current } = repositories(0);
    publishService(current, 'first');
    process.chdir(current);
    const ctx = createCommandContext();
    const project = ctx.resolveProjectOrThrow({ project: 'app' });
    const environments = ctx.repos.environments;
    const staging = environments.findByProjectAndName(project.id, 'staging')!;
    const local = environments.updatePlatformBindings(staging.id, { services: { api: { serviceId: 'second' } } })!;
    git(current, 'commit', '-qam', 'Publish second service'); git(current, 'push', '-q');
    environments.create({ projectId: project.id, name: 'testing', platformBindings: { projectId: 'separate' } });
    const privateUpdate = { delegatedEnvBindings: { noted: 'locally' } };
    expect(environments.replacePlatformBindingsIfUnchanged(local, { ...local.platformBindings, ...privateUpdate })).toBe(true);
    environments.syncRepoBindingsForId(local.id);
    expect(environments.replacePlatformBindingsIfUnchanged(local, staging.platformBindings)).toBe(false);
    git(current, 'commit', '-qam', 'Publish testing'); git(current, 'push', '-q');
    const next = publishService(current, 'third');
    ctx.resolveProjectOrThrow({ project: project.id });
    expect(environments.findById(staging.id)?.platformBindings).toEqual({ ...next, ...privateUpdate });
  });

  it.each([false, true])('protects a local return to an older ID even in a matching checkout (sibling edit: %s)', sibling => {
    const { current, stale } = repositories(0);
    const first = publishService(current, 'first');
    git(stale, 'pull', '-q');
    process.chdir(current);
    const ctx = createCommandContext();
    const project = ctx.resolveProjectOrThrow({ project: 'app' });
    const environments = ctx.repos.environments;
    const staging = environments.findByProjectAndName(project.id, 'staging')!;
    const second = publishService(current, 'second');
    ctx.resolveProjectOrThrow({ project: project.id });
    expect(environments.findById(staging.id)?.platformBindings).toEqual(second);
    process.chdir(stale);
    if (sibling) environments.create({ projectId: project.id, name: 'testing', platformBindings: { projectId: 'separate' } });
    environments.update(staging.id, { platformBindings: first });
    process.chdir(current);
    expect(() => ctx.resolveProjectOrThrow({ project: project.id })).toThrow(/bindings.*conflict/i);
    expect(environments.findById(staging.id)?.platformBindings).toEqual(first);
  });

  it.each(['first', 'second'])('does not count a historical %s ID as publication of a later local change', id => {
    const { current, stale } = repositories(0);
    const first = publishService(current, 'first');
    git(stale, 'pull', '-q');
    process.chdir(current);
    const ctx = createCommandContext();
    const project = ctx.resolveProjectOrThrow({ project: 'app' });
    const environments = ctx.repos.environments;
    const staging = environments.findByProjectAndName(project.id, 'staging')!;
    const second = publishService(current, 'second');
    publishService(current, 'first');
    const third = publishService(current, 'third');
    ctx.resolveProjectOrThrow({ project: project.id });
    expect(environments.findById(staging.id)?.platformBindings).toEqual(third);
    if (id === 'first') git(stale, 'fetch', '-q');
    process.chdir(stale);
    const local = id === 'first' ? first : second;
    environments.update(staging.id, { platformBindings: local });
    environments.updatePlatformBindings(staging.id, { delegatedEnvBindings: { noted: 'locally' } });
    process.chdir(current);
    expect(() => ctx.resolveProjectOrThrow({ project: project.id })).toThrow(/bindings.*conflict/i);
    expect(environments.findById(staging.id)?.platformBindings).toMatchObject(local);

    publishService(current, id);
    // A separate clone without the third commit needs to see the published IDs agree.
    if (id === 'second') ctx.resolveProjectOrThrow({ project: project.id });
    const latest = publishService(current, 'fourth');
    ctx.resolveProjectOrThrow({ project: project.id });
    expect(environments.findById(staging.id)?.platformBindings).toEqual({ ...latest, delegatedEnvBindings: { noted: 'locally' } });
  });

  it('does not trust older history if an identity write was interrupted before export', () => {
    const { current } = repositories(0);
    publishService(current, 'initial');
    process.chdir(current);
    const ctx = createCommandContext();
    const project = ctx.resolveProjectOrThrow({ project: 'app' });
    const environments = ctx.repos.environments;
    const staging = environments.findByProjectAndName(project.id, 'staging')!;
    const second = publishService(current, 'second');
    publishService(current, 'third');
    expect(environments.replacePlatformBindingsIfUnchanged(staging, second)).toBe(true);
    expect(() => ctx.resolveProjectOrThrow({ project: project.id })).toThrow(/bindings.*conflict/i);
    expect(environments.findById(staging.id)?.platformBindings).toEqual(second);
    environments.syncRepoBindingsForId(staging.id);
    git(current, 'commit', '-qam', 'Publish recovered service'); git(current, 'push', '-q');
    const latest = publishService(current, 'fourth');
    ctx.resolveProjectOrThrow({ project: project.id });
    expect(environments.findById(staging.id)?.platformBindings).toEqual(latest);
  });

  it('keeps an unpublished release on the same workload when another checkout still contains a published image', () => {
    const { current, stale } = repositories(0);
    for (const checkout of [current, stale]) git(checkout, 'remote', 'set-url', 'origin', 'file://mirror' + path.join(base, 'remote.git'));
    const initial = { provider: 'azure', projectId: 'subscription', environmentId: 'group', azure: { kind: 'opentofu', imageCommit: 'a'.repeat(40) } };
    writeFileSync(path.join(current, bindingsFile), JSON.stringify({ version: 1, project: 'app', environments: { staging: { platformBindings: initial } } }, null, 2) + '\n');
    git(current, 'add', bindingsFile); git(current, 'commit', '-qm', 'First release'); git(current, 'push', '-q'); git(stale, 'pull', '-q');
    process.chdir(current);
    const ctx = createCommandContext();
    const project = ctx.resolveProjectOrThrow({});
    const env = ctx.repos.environments.findByProjectAndName(project.id, 'staging')!;
    const next = { ...initial.azure, imageCommit: 'b'.repeat(40) };
    ctx.repos.environments.updatePlatformBindings(env.id, { azure: next });
    process.chdir(stale);
    // The other checkout's file, written by an earlier version, still names the earlier image. It neither replaces this device's release nor locks it out.
    expect(ctx.resolveProjectOrThrow({ project: project.id }).id).toBe(project.id);
    expect(ctx.repos.environments.findById(env.id)!.platformBindings.azure).toEqual(next);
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
