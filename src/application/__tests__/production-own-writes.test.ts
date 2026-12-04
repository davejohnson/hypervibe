import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { runWithWorkspaceDirectories } from '../../lib/workspace-context.js';
import { productionSource } from '../../lib/production-source.js';
import { createCommandContext } from '../context.js';
import { checkedProductionSource } from '../production-checkout.js';

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-own-writes-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', path.join(directory, 'data'));
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'test.db')).migrate();
});
afterEach(() => { vi.unstubAllEnvs(); SqliteAdapter.resetInstance(); rmSync(directory, { recursive: true, force: true }); });

const setup = (staging: Record<string, unknown> = {}) => ({ version: 1, project: 'shop', environments: {
  staging: { hosting: { provider: 'railway' }, domain: 'staging.example.com', domainProxy: true, services: { web: {} }, ...staging },
  'staging-gcp': { production: false, hosting: { provider: 'cloudrun' }, services: { web: {} } },
  elsewhere: { production: false, hosting: { provider: 'cloudrun' }, services: { web: {} } } } });

/** A published, clean checkout of an app whose staging environment is being moved to another cloud. */
function moving() {
  const remote = path.join(directory, 'published.git'), checkout = path.join(directory, 'app');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['init', '-q', '-b', 'main', checkout]);
  const git = (...args: string[]) => execFileSync('git', ['-C', checkout, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
  git('remote', 'add', 'origin', remote);
  const file = (name: string) => path.join(checkout, name);
  mkdirSync(file('.hypervibe')); mkdirSync(file('.github/workflows'), { recursive: true });
  writeFileSync(file('.hypervibe/spec.json'), JSON.stringify(setup()));
  writeFileSync(file('.hypervibe/bindings.json'), '{"environments":{}}');
  writeFileSync(file('.github/workflows/release.yml'), 'name: release\n');
  git('add', '.'); git('commit', '-qm', 'setup'); git('push', '-q', 'origin', 'main');
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'shop', defaultPlatform: 'railway', gitRemoteUrl: remote });
  const check = (command: string, input: Record<string, unknown>) => runWithWorkspaceDirectories([checkout], () => checkedProductionSource(ctx, command, { project: project.id, ...input }));
  const refused = (command: string, input: Record<string, unknown>) => check(command, input).then(() => 'admitted', error => (error as Error).message);
  return { file, check, refused };
}
const move = { from: 'staging', to: 'staging-gcp' };
const unpublished = expect.stringContaining('Publish the changed project setup, bindings or workflows');

it('lets a move continue with the records and the pause it wrote itself, and nothing else', async () => {
  const { file, check, refused } = moving();
  expect(await check('hv_migrate', move)).toMatchObject({ environment: 'staging', branch: 'main' });
  // What the move records about its own progress.
  writeFileSync(file('.hypervibe/bindings.json'), '{"environments":{"staging-gcp":{"platformBindings":{"engine":{"migration":{"from":"staging"}}}}}}');
  expect(await refused('hv_migrate', move)).toBe('admitted');
  expect(await refused('hv_plan', { env: 'staging' })).toEqual(unpublished);
  // Applying one of the move's plans directly is refused, and the refusal says how the move continues.
  expect(await refused('hv_launch', { env: 'staging' })).toMatch(/Publish the changed project setup.*continue it with hv_migrate and the same planId/);
  expect(await refused('hv_plan', { env: 'staging' })).not.toMatch(/hv_migrate/);
  // The pause a cutover puts on the environment it is moving.
  writeFileSync(file('.hypervibe/spec.json'), JSON.stringify(setup({ maintenance: { enabled: true, mode: 'application', page: 'active' } })));
  expect(await refused('hv_migrate', move)).toBe('admitted');
  expect(await refused('hv_plan', { env: 'staging' })).toEqual(unpublished);
  // Where the cutover then sends the moved environment's visitors: the environment being moved to, and no other.
  const paused = { enabled: true, mode: 'application', page: 'off' };
  writeFileSync(file('.hypervibe/spec.json'), JSON.stringify(setup({ maintenance: paused, domainTarget: { environment: 'staging-gcp', service: 'web' } })));
  expect(await refused('hv_migrate', move)).toBe('admitted');
  writeFileSync(file('.hypervibe/spec.json'), JSON.stringify(setup({ maintenance: paused, domainTarget: { environment: 'elsewhere', service: 'web' } })));
  expect(await refused('hv_migrate', move)).toEqual(unpublished);
  // Any other unpublished edit to the setup still stops the move.
  writeFileSync(file('.hypervibe/spec.json'), JSON.stringify(setup({ maintenance: { enabled: true, mode: 'application', page: 'active' }, services: { web: {}, extra: {} } })));
  expect(await refused('hv_migrate', move)).toEqual(unpublished);
  writeFileSync(file('.hypervibe/spec.json'), JSON.stringify(setup()));
  writeFileSync(file('.github/workflows/release.yml'), 'name: changed\n');
  expect(await refused('hv_migrate', move)).toEqual(unpublished);
});

it('lets the steps a cutover runs itself proceed past its own writes, at the commit it was admitted for only', async () => {
  const { file, check, refused } = moving();
  const admitted = (await check('hv_migrate', move))!;
  writeFileSync(file('.hypervibe/bindings.json'), '{"environments":{"staging":{"platformBindings":{"maintenance":{"enabled":true}}}}}');
  writeFileSync(file('.hypervibe/spec.json'), JSON.stringify(setup({ maintenance: { enabled: true, mode: 'application', page: 'active' } })));
  expect(await refused('hv_plan', { env: 'staging' })).toEqual(unpublished);
  expect(await productionSource.run(admitted, () => refused('hv_plan', { env: 'staging' }))).toBe('admitted');
  expect(await productionSource.run({ ...admitted, commit: 'f'.repeat(40) }, () => refused('hv_plan', { env: 'staging' }))).toEqual(unpublished);
  writeFileSync(file('.github/workflows/release.yml'), 'name: changed\n');
  expect(await productionSource.run(admitted, () => refused('hv_plan', { env: 'staging' }))).toEqual(unpublished);
});
