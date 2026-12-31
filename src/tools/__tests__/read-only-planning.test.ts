import { execFileSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { createCommandContext } from '../../application/context.js';
import { createCommandRegistry } from '../../application/commands.js';
import * as launch from '../../application/launch.js';
import { preflightRepoSpecWrite } from '../../domain/spec/repo-spec-file.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { runWithWorkspaceDirectories } from '../../lib/workspace-context.js';
import {
  registerImperativeFixtureProvider,
  unregisterImperativeFixtureProvider,
} from '../../test/imperative-fixture-provider.js';

let temp: string;
let root: string;
beforeEach(() => {
  registerImperativeFixtureProvider();
  temp = mkdtempSync(path.join(os.tmpdir(), 'hv-read-only-plan-'));
  root = path.join(temp, 'checkout');
  mkdirSync(root);
  execFileSync('git', ['init', '-q'], { cwd: root });
  mkdirSync(path.join(root, '.hypervibe'));
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(temp, 'state.db')).migrate();
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('No provider in this fixture'));
});
afterEach(() => {
  unregisterImperativeFixtureProvider();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  SqliteAdapter.resetInstance();
  rmSync(temp, { recursive: true, force: true });
});

function fixture(provider: 'fixture-hosting' | 'cloudrun' = 'fixture-hosting') {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'checkout' });
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: {
    staging: { hosting: { provider }, production: false, services: { web: { public: true } } },
  } });
  const specs = new ProjectSpecRepository();
  specs.insert(project.id, 1, spec);
  ctx.repos.environments.create({ projectId: project.id, name: 'staging' });
  const specPath = path.join(root, '.hypervibe/spec.json');
  writeFileSync(specPath, JSON.stringify(spec));
  const commands = createCommandRegistry(ctx);
  const run = (name: string, args: Record<string, unknown>) => runWithWorkspaceDirectories([root],
    () => commands.execute(name, { project: project.id, ...args }));
  const state = () => ({
    revision: specs.findLatest(project.id)?.revision,
    environments: ctx.repos.environments.findByProjectId(project.id).map(env => [env.name, env.platformBindings]),
    files: readdirSync(root, { recursive: true, encoding: 'utf8' }).sort().filter(file =>
      !file.startsWith('.git/') && !lstatSync(path.join(root, file)).isDirectory()).map(file =>
      [file, lstatSync(path.join(root, file)).mode & 0o777, readFileSync(path.join(root, file), 'base64')]),
  });
  return { spec, specPath, run, state };
}

const previews = [
  ['plan', 'hv_plan', { env: 'staging' }],
  ['migrate', 'hv_migrate', { from: 'staging', to: 'candidate' }],
] as const;

it.each(previews.flatMap(([label, command, input]) => ['settings', 'bindings'].map(change => ({ label, command, input, change }))))
('$label leaves new checkout $change unadopted', async ({ command, input, change }) => {
  const f = fixture();
  if (change === 'settings') {
    f.spec.environments.staging!.services.web!.startCommand = 'npm run reviewed';
    writeFileSync(f.specPath, JSON.stringify(f.spec));
  } else writeFileSync(path.join(root, '.hypervibe/bindings.json'), JSON.stringify({
    version: 1, project: f.spec.project, environments: { candidate: { platformBindings: { provider: 'cloudrun', projectId: 'checkout-only' } } },
  }));
  const before = f.state();
  const result = await f.run(command, input);
  expect(f.state()).toEqual(before);
  expect(result.ok).toBe(false);
});

it('keeps a new migration target out of the saved setup and checkout pending approval', async () => {
  const f = fixture('cloudrun');
  vi.spyOn(launch, 'launchEnvironment').mockResolvedValue({ status: 'blocked', message: 'No cloud connected' });
  const before = f.state();
  const input = { from: 'staging', to: 'candidate' };
  const first = await f.run('hv_migrate', input);
  expect(first).toMatchObject({ ok: true, data: { status: 'needs_setup_approval' } });
  const { confirmSetup } = first.data as { confirmSetup: string };
  expect(await f.run('hv_migrate', { ...input, to: 'other', confirmSetup })).toMatchObject({ ok: false });
  expect(f.state()).toEqual(before);
  expect(await f.run('hv_migrate', { ...input, confirmSetup })).toMatchObject({ ok: true, data: { status: 'setup_saved' } });
  expect(f.state().revision).toBe(2);
  expect(JSON.parse(readFileSync(f.specPath, 'utf8')).environments.candidate.hosting.provider).toBe('cloudrun');
  // A Google Cloud target collects its keys on a local page, so no fill-in file is written for it.
  expect(readdirSync(root)).not.toContain('.env.candidate');
  const saved = f.state();
  expect(await f.run('hv_migrate', { ...input, confirmSetup })).toMatchObject({ ok: false });
  expect(launch.launchEnvironment).not.toHaveBeenCalled();
  expect(f.state()).toEqual(saved);
});

it('plans a recorded setup without preparing checkout files', async () => {
  const f = fixture();
  writeFileSync(path.join(root, '.env'), 'PORTABLE_VALUE=sample\n');
  chmodSync(path.join(root, '.env'), 0o600);
  const before = f.state();
  const planned = await f.run('hv_plan', { env: 'staging', includeEnvFile: false });
  expect(f.state()).toEqual(before);
  expect(planned.ok, planned.error?.message).toBe(true);
});

it('preflights a spec write without editing .gitignore', () => {
  const f = fixture();
  const before = f.state();
  expect(preflightRepoSpecWrite(f.spec, root)).not.toBeNull();
  expect(f.state()).toEqual(before);
});

it('records a reviewed teammate checkout and continues with its setup and provider identities', async () => {
  const spec = { version: 1, project: 'checkout', environments: {
    staging: { production: false, hosting: { provider: 'fixture-hosting' }, services: { web: { public: true } } },
    source: { production: false, hosting: { provider: 'cloudrun' }, services: { web: { public: true } } },
  } };
  const bindings = { provider: 'fixture-hosting', projectId: 'shared-project', environmentId: 'shared-stage' };
  const sourceBindings = { provider: 'cloudrun', projectId: 'shared-gcp-project', environmentId: 'us-central1' };
  writeFileSync(path.join(root, '.hypervibe/spec.json'), JSON.stringify(spec));
  writeFileSync(path.join(root, '.hypervibe/bindings.json'), JSON.stringify({ version: 1, project: spec.project,
    environments: { staging: { platformBindings: bindings }, source: { platformBindings: sourceBindings } } }));
  writeFileSync(path.join(root, 'Dockerfile'), 'FROM scratch\n');
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Reviewed setup'], { cwd: root });
  const checkout = path.join(temp, 'teammate');
  execFileSync('git', ['clone', '-q', root, checkout]);
  const ctx = createCommandContext();
  const commands = createCommandRegistry(ctx);
  const run = (command: string, args: Record<string, unknown>) => runWithWorkspaceDirectories([checkout],
    () => commands.execute(command, { project: 'checkout', ...args }));
  const first = await run('hv_plan', { env: 'staging' });
  expect(first).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' }, next: ['hv_spec'] });
  expect(ctx.repos.projects.findByName('checkout')).toBeNull();
  expect(execFileSync('git', ['status', '--porcelain'], { cwd: checkout, encoding: 'utf8' })).toBe('');
  const saved = await run('hv_spec', { spec: {} });
  expect(saved.ok, saved.error?.message).toBe(true);
  const project = ctx.repos.projects.findByName('checkout')!;
  expect(ctx.repos.environments.findByProjectAndName(project.id, 'staging')?.platformBindings).toMatchObject(bindings);
  const journal = new ProjectSpecRepository();
  const before = journal.findLatest(project.id)!;
  const plan = await run('hv_plan', { env: 'staging', includeEnvFile: false });
  expect(plan.ok, plan.error?.message).toBe(true);
  expect(plan.data).toMatchObject({ environment: 'staging', specRevision: before.revision });
  const preview = await run('hv_migrate', { from: 'source', to: 'candidate' });
  expect(preview).toMatchObject({ ok: true, data: { status: 'needs_setup_approval' } });
  expect(journal.findLatest(project.id)).toEqual(before);
  const { confirmSetup } = preview.data as { confirmSetup: string };
  expect(await run('hv_migrate', { from: 'source', to: 'candidate', confirmSetup }))
    .toMatchObject({ ok: true, data: { status: 'setup_saved' } });
  expect(ctx.repos.environments.findByProjectAndName(project.id, 'staging')?.platformBindings).toMatchObject(bindings);
});
