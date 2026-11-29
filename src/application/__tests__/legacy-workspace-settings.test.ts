import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { initializeDatabase, SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { SecretStore } from '../../adapters/secrets/secret-store.js';
import { runWithWorkspaceDirectories } from '../../lib/workspace-context.js';
import { createCommandContext } from '../context.js';
import { createCommandRegistry } from '../commands.js';

const directories: string[] = [];
afterEach(() => {
  SqliteAdapter.resetInstance();
  SecretStore.resetInstance();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function freshClone(legacy: boolean) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hv-app-clone-'));
  directories.push(root);
  const source = path.join(root, 'upstream');
  const checkout = path.join(root, 'app');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init', '-b', 'main', source);
  const config = path.join(source, '.hypervibe');
  mkdirSync(config);
  const project = 'site';
  const spec = {
    version: 1, project, gitRemoteUrl: 'https://github.com/example/site',
    ...(legacy && { ownerState: { enabled: true } }),
    environments: { staging: { hosting: { provider: 'aws' }, services: { web: { startCommand: 'node server.js' } } } },
  };
  writeFileSync(path.join(config, 'spec.json'), JSON.stringify(spec));
  if (legacy) writeFileSync(path.join(config, 'owner.json'), JSON.stringify({
    version: 1, nativeId: 'fixture-vault',
    scope: { project, repository: 'example/site', repositoryId: '815', cloud: 'aws', account: '111122223333' },
    vault: { provider: 'aws', account: '111122223333', region: 'us-east-1', bucket: 'site-private-state',
      key: 'arn:aws:kms:us-east-1:111122223333:key/00000000-0000-4000-8000-000000000000' },
  }));
  git('-C', source, 'add', '.hypervibe');
  git('-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-m', 'App settings');
  git('clone', source, checkout);
  // Identity comes from origin, while the tracked upstream for freshness checks stays local.
  git('-C', checkout, 'remote', 'rename', 'origin', 'upstream');
  git('-C', checkout, 'remote', 'add', 'origin', spec.gitRemoteUrl);
  vi.stubEnv('HYPERVIBE_DATA_DIR', path.join(root, 'new-device'));
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
  initializeDatabase();
  const ctx = createCommandContext();
  const registry = createCommandRegistry(ctx);
  const call = (id: string, input: Record<string, unknown> = {}) =>
    runWithWorkspaceDirectories([checkout], () => registry.execute(id, { project, ...input }));
  return { ctx, call, checkout };
}

it.each([false, true])('uses ordinary settings, planning and release on a fresh clone (legacy backup settings: %s)', async legacy => {
  const { call } = freshClone(legacy);
  expect.soft(await call('hv_spec')).toMatchObject({ ok: true, data: { spec: { project: 'site' } } });
  expect.soft(await call('hv_spec', { spec: { environments: { staging: { envVars: { APP_MODE: 'staging' } } } } }))
    .toMatchObject({ ok: true });
  expect.soft(await call('hv_plan', { env: 'staging' })).toMatchObject({ ok: false,
    error: { details: { blocked: [expect.stringContaining('no AWS access')] } } });
  expect(await call('hv_deploy', { env: 'staging' })).toMatchObject({ ok: false,
    error: { message: expect.stringContaining('no AWS access') } });
});

it.each([
  ['hv_health', { env: 'staging' }],
  ['hv_logs', { env: 'staging', source: 'stripe-webhooks' }],
  ['hv_ci_status', {}],
] as const)('%s cannot adopt changed checkout settings on an already recorded project', async (command, input) => {
  const { ctx, call, checkout } = freshClone(true);
  expect(await call('hv_spec')).toMatchObject({ ok: true });
  const project = ctx.repos.projects.findByName('site')!;
  ctx.repos.environments.create({ projectId: project.id, name: 'staging' });
  const revisions = new ProjectSpecRepository();
  const saved = revisions.findLatest(project.id);
  const settings = path.join(checkout, '.hypervibe/spec.json');
  const changed = JSON.parse(readFileSync(settings, 'utf8'));
  changed.environments.staging.envVars = { APP_MODE: 'unreviewed' };
  writeFileSync(settings, JSON.stringify(changed));

  const result = await call(command, input);
  expect.soft(revisions.findLatest(project.id)).toEqual(saved);
  expect(result.error?.message).toContain('differs from its recorded revision');
});

it('can read logs on a fresh checkout and preserves the recorded bindings on later inspections', async () => {
  const { ctx, call, checkout } = freshClone(true);
  const bindingsFile = path.join(checkout, '.hypervibe/bindings.json');
  const bindings = (region: string) => ({ version: 1, project: 'site',
    environments: { staging: { platformBindings: { provider: 'aws', environmentId: region } } } });
  writeFileSync(bindingsFile, JSON.stringify(bindings('us-east-1')));
  const input = { env: 'staging', source: 'stripe-webhooks' };
  expect(await call('hv_logs', input)).toMatchObject({ ok: false, error: { code: 'MISSING_CONNECTION' } });
  const project = ctx.repos.projects.findByName('site')!;
  const saved = ctx.repos.environments.findByProjectAndName(project.id, 'staging')!;
  expect(saved.platformBindings).toMatchObject({ environmentId: 'us-east-1' });
  writeFileSync(bindingsFile, JSON.stringify(bindings('us-west-2')));
  const result = await call('hv_logs', input);
  expect.soft(ctx.repos.environments.findByProjectAndName(project.id, 'staging')?.platformBindings).toEqual(saved.platformBindings);
  expect(result.error?.message).toContain('bindings differ');
});

it('refuses an explicit request to enable the retired backup on an ordinary project', async () => {
  const { call } = freshClone(false);
  expect(await call('hv_spec', { spec: { ownerState: { enabled: true } } })).toMatchObject({
    ok: false, error: { code: 'VALIDATION', details: [{ message: expect.stringContaining('ownerState') }] },
  });
});

it.each(['owner-enroll', 'owner-vault'])('refuses a previously saved %s plan before reserving an apply', async scope => {
  const { ctx, call } = freshClone(false);
  await call('hv_spec');
  const project = ctx.repos.projects.findByName('site')!;
  const environment = ctx.repos.environments.create({ projectId: project.id, name: 'staging' });
  const enrollment = scope === 'owner-enroll';
  const action = { id: enrollment ? 'owner-state:enroll:site' : 'owner-state:setup-vault', type: enrollment ? 'update' : 'create',
    verified: true, requiresConfirm: true,
    billable: true, dataBearing: true, resource: { provider: 'aws', kind: 'storage', name: 'site-private-state' },
    reason: 'Save private management records.' };
  const oldPlan = ctx.repos.runs.create({ projectId: project.id, environmentId: environment.id, type: 'plan', plan: {
    kind: 'hv_plan', scope, environmentName: 'staging', specRevision: 1, observedFingerprint: null,
    actions: [action], engine: { [enrollment ? 'ownerEnrollment' : 'ownerVault']: {} },
  } });
  ctx.repos.runs.updateStatus(oldPlan.id, 'succeeded');
  const result = await call('hv_apply', { planId: oldPlan.id, confirmActions: [action.id] });
  expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining('not a valid persisted hv_plan') } });
  expect(ctx.repos.runs.findByProjectId(project.id).map(run => run.type)).toEqual(['plan']);
});
