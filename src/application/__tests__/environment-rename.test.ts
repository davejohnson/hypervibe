import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { createCommandContext } from '../context.js';
import { createCommandRegistry } from '../commands.js';
import { runWithWorkspaceDirectories } from '../../lib/workspace-context.js';
import { SpecStore } from '../../domain/spec/spec.store.js';

let root: string;
const ctx = createCommandContext();
const registry = createCommandRegistry(ctx);
const run = (id: string, args: Record<string, unknown>) => runWithWorkspaceDirectories([root], () => registry.execute(id, { project: 'fixture', ...args }));
const rename = (from: string, to: string) => run('hv_spec', { renameEnvironment: { from, to } });
const raw = { version: 1, project: 'fixture', environments: {
  old: { hosting: { provider: 'cloudrun' }, production: false, services: { web: {} }, envVars: { CHANNEL: 'old' }, backups: { mode: 'disabled', reason: 'Synthetic fixture' } },
}, secrets: { KEY: { ownership: 'delegated', principal: 'operator', environments: ['old'] } } };
beforeEach(() => {
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
  root = mkdtempSync(join(tmpdir(), 'hv-rename-'));
  execFileSync('git', ['init', '-q', root]);
  mkdirSync(join(root, '.hypervibe'));
  writeFileSync(join(root, '.hypervibe/spec.json'), JSON.stringify(raw));
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(join(root, 'fixture.sqlite')).migrate();
});
afterEach(() => { vi.unstubAllEnvs(); SqliteAdapter.resetInstance(); rmSync(root, { recursive: true, force: true }); });

it('can find and follow a local run from an older checkout without importing stale bindings', async () => {
  const project = ctx.repos.projects.create({ name: 'fixture' });
  const env = await runWithWorkspaceDirectories([root], async () => {
    new SpecStore().get(project);
    return ctx.repos.environments.create({ projectId: project.id, name: 'old', platformBindings: {
      provider: 'cloudrun', projectId: 'fixture-cloud', environmentId: 'us-central1', services: { web: { serviceId: 'current-web' } },
    } });
  });
  const path = join(root, '.hypervibe/bindings.json');
  const previous = readFileSync(path, 'utf8').replace('current-web', 'earlier-web');
  writeFileSync(path, previous);
  const current = ctx.repos.runs.create({ projectId: project.id, environmentId: env.id, type: 'deploy' });
  ctx.repos.runs.updateStatus(current.id, 'running');
  const resolve = () => runWithWorkspaceDirectories([root], async () => ctx.resolveProjectOrThrow({ project: project.name }));
  await expect(resolve()).rejects.toThrow(/bindings conflict/);
  expect(await run('hv_runs', { env: 'old', limit: 1 })).toMatchObject({ ok: true, data: { latest: { id: current.id } } });
  expect(await run('hv_runs', { env: 'old', action: 'progress', runId: current.id })).toMatchObject({
    ok: true, data: { runId: current.id, status: 'running', receiptCount: 0 },
  });
  expect(readFileSync(path, 'utf8')).toBe(previous);
  expect(ctx.repos.environments.findById(env.id)?.platformBindings).toEqual(env.platformBindings);
  await expect(resolve()).rejects.toThrow(/bindings conflict/);
});

it('addresses one installed environment and its original runs by the new name, preserving release input, exported identities and private files', async () => {
  const project = ctx.repos.projects.create({ name: 'fixture' });
  const env = await runWithWorkspaceDirectories([root], async () => {
    new SpecStore().get(project);
    return ctx.repos.environments.create({ projectId: project.id, name: 'old', platformBindings: {
      provider: 'cloudrun', projectId: 'fixture-cloud', environmentId: 'us-central1', services: { web: { serviceId: 'workload-123' } },
    } });
  });
  const history = ctx.repos.runs.create({ projectId: project.id, environmentId: env.id, type: 'deploy' });
  writeFileSync(join(root, '.env.old'), 'PROBE=synthetic\n');
  const bindings = readFileSync(join(root, '.hypervibe/bindings.json'));
  const result = await rename('old', 'staging-gcp');
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
  const saved = JSON.parse(readFileSync(join(root, '.hypervibe/spec.json'), 'utf8'));
  expect(saved.environments).toEqual(raw.environments);
  expect(saved.secrets).toEqual(raw.secrets);
  expect(readFileSync(join(root, '.hypervibe/bindings.json'))).toEqual(bindings);
  expect(readFileSync(join(root, '.env.old'), 'utf8')).toBe('PROBE=synthetic\n');
  const displayed = await run('hv_spec', {});
  expect(displayed).toMatchObject({ ok: true, data: { spec: { environments: { 'staging-gcp': { envVars: { CHANNEL: 'old' } } }, secrets: { KEY: { environments: ['staging-gcp'] } } } } });
  expect(Object.keys((displayed.data as { spec: typeof raw }).spec.environments)).toEqual(['staging-gcp']);
  const plan = await run('hv_plan', { env: 'staging-gcp', scope: 'backups' });
  expect(plan, JSON.stringify(plan)).toMatchObject({ ok: true, data: { environment: 'staging-gcp', mode: 'observation' } });
  const runs = await run('hv_runs', { env: 'staging-gcp' });
  expect(runs, JSON.stringify(runs)).toMatchObject({ ok: true, data: { runs: [expect.objectContaining({ id: history.id })] } });
  const progress = await run('hv_runs', { env: 'staging-gcp', action: 'progress', runId: history.id });
  expect(progress).toMatchObject({ ok: true, data: { runId: history.id, environment: 'staging-gcp' } });
  expect(ctx.repos.environments.findByProjectId(project.id).map(e => e.id)).toEqual([env.id]);
  const patch = await run('hv_spec', { spec: { environments: { 'staging-gcp': { envVars: { RELEASE_CHANNEL: 'staging-gcp' } } } } });
  expect(patch, JSON.stringify(patch)).toMatchObject({ ok: true });
  const edited = JSON.parse(readFileSync(join(root, '.hypervibe/spec.json'), 'utf8'));
  expect(Object.keys(edited.environments)).toEqual(['old']);
  expect(edited.environments.old.envVars.RELEASE_CHANNEL).toBe('staging-gcp');
  expect(edited.secrets.KEY.environments).toEqual(['old']);
});

it('refuses a name still held by a resource, including a stale teardown marker', async () => {
  const project = ctx.repos.projects.create({ name: 'fixture' });
  await runWithWorkspaceDirectories([root], async () => ctx.repos.environments.create({ projectId: project.id, name: 'new', platformBindings: { gcp: { tornDownAt: new Date().toISOString() }, engine: { database: 'retained' } } }));
  const result = await rename('old', 'new');
  expect(result.error?.message).toMatch(/occupied|still holds/);
  expect(JSON.parse(readFileSync(join(root, '.hypervibe/spec.json'), 'utf8'))).toEqual(raw);
});

it('reuses a verified retired Google name and retains the original destination’s receipts by id', async () => {
  const project = ctx.repos.projects.create({ name: 'fixture' });
  const retired = await runWithWorkspaceDirectories([root], async () => ctx.repos.environments.create({ projectId: project.id, name: 'new',
    platformBindings: { provider: 'cloudrun', projectId: 'fixture-cloud', region: 'us-central1', services: {}, engine: {}, gcp: { tornDownAt: '2026-01-01T12:00:00Z' } } }));
  const oldRun = ctx.repos.runs.create({ projectId: project.id, environmentId: retired.id, type: 'deploy' });
  const first = await rename('old', 'new');
  expect(first, JSON.stringify(first)).toMatchObject({ ok: true, data: { environmentKey: 'old', changed: true } });
  expect(await rename('old', 'new')).toMatchObject({ ok: true, data: { changed: false } });
  expect(ctx.repos.runs.findById(oldRun.id)?.environmentId).toBe(retired.id);
  const competing = await Promise.all([rename('new', 'blue'), rename('new', 'green')]);
  expect(competing.filter(result => result.ok)).toHaveLength(1);
});

it('rejects a declared destination before any files or desired-state revisions change', async () => {
  const project = ctx.repos.projects.create({ name: 'fixture' });
  const occupied = { ...raw, environments: { ...raw.environments, new: raw.environments.old } };
  const path = join(root, '.hypervibe/spec.json');
  writeFileSync(path, JSON.stringify(occupied));
  const before = readFileSync(path);
  const result = await rename('old', 'new');
  expect(result.error?.message).toMatch(/occupied/);
  expect(readFileSync(path)).toEqual(before);
  expect(new SpecStore().latestRevision(project.id)).toBe(0);
});

it('stops an old checkout from silently retargeting a named command or overwriting a newer rename', async () => {
  const project = ctx.repos.projects.create({ name: 'fixture' });
  expect(await rename('old', 'blue')).toMatchObject({ ok: true });
  writeFileSync(join(root, '.hypervibe/spec.json'), JSON.stringify(raw));
  const revision = new SpecStore().latestRevision(project.id);
  expect((await rename('old', 'green')).error?.message).toMatch(/different environment names/);
  expect((await run('hv_plan', { env: 'blue', scope: 'backups' })).error?.message).toMatch(/different environment names/);
  expect(new SpecStore().latestRevision(project.id)).toBe(revision);
});

it('leaves the name alone while a release workflow still belongs to the destination', async () => {
  ctx.repos.projects.create({ name: 'fixture' });
  mkdirSync(join(root, '.github/workflows'), { recursive: true });
  writeFileSync(join(root, '.github/workflows/hypervibe-release-new.yml'), 'name: existing release\n');
  expect((await rename('old', 'new')).error?.message).toMatch(/release workflow/);
  expect(JSON.parse(readFileSync(join(root, '.hypervibe/spec.json'), 'utf8'))).toEqual(raw);
});
