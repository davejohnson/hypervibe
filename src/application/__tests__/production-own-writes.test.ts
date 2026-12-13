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

it('allows production teardown when only other environments changed locally and rejects edits to the target itself', async () => {
  const remote = path.join(directory, 'teardown-origin.git'), checkout = path.join(directory, 'teardown-app');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['init', '-q', '-b', 'main', checkout]);
  const git = (...args: string[]) => execFileSync('git', ['-C', checkout, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' }).toString('utf8').trim();
  git('remote', 'add', 'origin', remote);
  const file = (name: string) => path.join(checkout, name);
  mkdirSync(file('.hypervibe')); mkdirSync(file('.github/workflows'), { recursive: true });
  const baseSpec = {
    version: 1, project: 'shop',
    secrets: {
      APP_KEY: { ownership: 'delegated', principal: 'owner', environments: ['staging-gcp', 'production-gcp'] },
      STAGING_ONLY: { ownership: 'delegated', principal: 'owner', environments: ['staging-gcp'] },
    },
    environments: {
      production: { hosting: { provider: 'railway' }, domain: 'example.com', domainProxy: true, domainTarget: { environment: 'production-gcp', service: 'web' }, maintenance: { enabled: true, mode: 'application', page: 'off' }, services: { web: {} } },
      'staging-gcp': { production: false, hosting: { provider: 'cloudrun' }, services: { web: {} } },
      'production-gcp': { hosting: { provider: 'cloudrun' }, services: { web: {} } },
    },
  };
  const baseBindings = {
    version: 1, project: 'shop',
    environments: {
      'staging-gcp': { platformBindings: { provider: 'cloudrun', projectId: 'gcp-1' } },
      'production-gcp': { platformBindings: { provider: 'cloudrun', projectId: 'gcp-1' } },
    },
  };
  writeFileSync(file('.hypervibe/spec.json'), JSON.stringify(baseSpec, null, 2) + '\n');
  writeFileSync(file('.hypervibe/bindings.json'), JSON.stringify(baseBindings, null, 2) + '\n');
  writeFileSync(file('.github/workflows/hypervibe-release-staging-gcp.yml'), 'name: staging\n');
  writeFileSync(file('.github/workflows/hypervibe-release-production-gcp.yml'), 'name: production\n');
  git('add', '.'); git('commit', '-qm', 'published setup'); git('push', '-q', 'origin', 'main');
  const publishedCommit = git('rev-parse', 'HEAD');

  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'shop', defaultPlatform: 'cloudrun', gitRemoteUrl: remote });
  const prodEnv = ctx.repos.environments.create({ projectId: project.id, name: 'production-gcp' });
  const check = (command: string, input: Record<string, unknown>) => runWithWorkspaceDirectories([checkout], () => checkedProductionSource(ctx, command, { project: project.id, ...input }));
  const refused = (command: string, input: Record<string, unknown>) => check(command, input).then(() => 'admitted', error => (error as Error).message);

  // Staging teardown + Railway cleanup leave uncommitted changes in spec, bindings, and workflows, while production-gcp is untouched.
  const afterStaging = {
    version: 1, project: 'shop',
    secrets: { APP_KEY: { ownership: 'delegated', principal: 'owner', environments: ['production-gcp'] } },
    environments: {
      production: { hosting: { provider: 'railway' }, services: { web: {} } },
      'production-gcp': { hosting: { provider: 'cloudrun' }, services: { web: {} } },
    },
  };
  const bindingsAfterStaging = {
    version: 1, project: 'shop',
    environments: { 'production-gcp': { platformBindings: { provider: 'cloudrun', projectId: 'gcp-1' } } },
  };
  writeFileSync(file('.hypervibe/spec.json'), JSON.stringify(afterStaging, null, 2) + '\n');
  writeFileSync(file('.hypervibe/bindings.json'), JSON.stringify(bindingsAfterStaging, null, 2) + '\n');
  rmSync(file('.github/workflows/hypervibe-release-staging-gcp.yml'));

  // Teardown planning and apply for production-gcp are admitted; normal production planning is still blocked.
  const admitted = await check('hv_plan', { env: 'production-gcp', scope: 'teardown' });
  expect(admitted).toMatchObject({ environment: 'production-gcp', branch: 'main', commit: publishedCommit });
  expect(await refused('hv_plan', { env: 'production-gcp', scope: 'infrastructure' })).toEqual(unpublished);

  const teardownPlanId = ctx.repos.runs.create({
    projectId: project.id, environmentId: prodEnv.id, type: 'plan',
    plan: { kind: 'hv_plan', scope: 'infrastructure-engine', environmentName: 'production-gcp', specRevision: 2, observedFingerprint: null,
      actions: [], engine: { planId: 'td-1', teardown: true }, productionSource: admitted },
  }).id;
  expect(await check('hv_apply', { planId: teardownPlanId })).toEqual(admitted);

  // Any local edit to production-gcp itself (spec, secrets, bindings, or its own release workflow) must still be refused.
  writeFileSync(file('.hypervibe/spec.json'), JSON.stringify({ ...afterStaging, environments: { ...afterStaging.environments, 'production-gcp': { hosting: { provider: 'cloudrun', gcpProjectId: 'other-gcp' }, services: { web: {} } } } }, null, 2) + '\n');
  expect(await refused('hv_plan', { env: 'production-gcp', scope: 'teardown' })).toEqual(unpublished);

  writeFileSync(file('.hypervibe/spec.json'), JSON.stringify({ ...afterStaging, secrets: {} }, null, 2) + '\n');
  expect(await refused('hv_plan', { env: 'production-gcp', scope: 'teardown' })).toEqual(unpublished);
  writeFileSync(file('.hypervibe/spec.json'), JSON.stringify(afterStaging, null, 2) + '\n');

  writeFileSync(file('.hypervibe/bindings.json'), JSON.stringify({ ...bindingsAfterStaging, environments: { 'production-gcp': { platformBindings: { provider: 'cloudrun', projectId: 'other-gcp' } } } }, null, 2) + '\n');
  expect(await refused('hv_plan', { env: 'production-gcp', scope: 'teardown' })).toEqual(unpublished);
  writeFileSync(file('.hypervibe/bindings.json'), JSON.stringify(bindingsAfterStaging, null, 2) + '\n');

  writeFileSync(file('.github/workflows/hypervibe-release-production-gcp.yml'), 'name: tampered\n');
  expect(await refused('hv_plan', { env: 'production-gcp', scope: 'teardown' })).toEqual(unpublished);
  writeFileSync(file('.github/workflows/hypervibe-release-production-gcp.yml'), 'name: production\n');

  // After production-gcp is torn down locally, shared-database server removal still succeeds without a second PR merge.
  writeFileSync(file('.hypervibe/spec.json'), JSON.stringify({ version: 1, project: 'shop', secrets: {}, environments: { production: { hosting: { provider: 'railway' }, services: { web: {} } } } }, null, 2) + '\n');
  writeFileSync(file('.hypervibe/bindings.json'), JSON.stringify({ version: 1, project: 'shop', environments: {} }, null, 2) + '\n');
  rmSync(file('.github/workflows/hypervibe-release-production-gcp.yml'));

  expect(await check('hv_plan', { scope: 'shared-database', intent: 'remove' })).toBeUndefined();
  const removalPlanId = ctx.repos.runs.create({
    projectId: project.id, environmentId: prodEnv.id, type: 'plan',
    plan: { kind: 'hv_plan', scope: 'infrastructure-engine', environmentName: 'production-gcp', specRevision: 3, observedFingerprint: null,
      actions: [{ id: 'shared-database:unprotect-server', type: 'update', resource: { kind: 'database', name: 'postgres', provider: 'gcp' }, verified: true, requiresConfirm: true, reason: 'Unprotect shared server', metadata: { operation: 'gcpSharedDatabase', step: 'unprotect-server' } }],
      engine: { planId: 'srv-1', serverRemoval: true } },
  }).id;
  expect(await check('hv_apply', { planId: removalPlanId })).toBeUndefined();

  // A forged serverRemoval flag on a non-server-removal action must not bypass the production checkout guard.
  const forgedPlanId = ctx.repos.runs.create({
    projectId: project.id, environmentId: prodEnv.id, type: 'plan',
    plan: { kind: 'hv_plan', scope: 'infrastructure-engine', environmentName: 'production-gcp', specRevision: 3, observedFingerprint: null,
      actions: [{ id: 'service:web', type: 'update', resource: { kind: 'service', name: 'web', provider: 'gcp' }, verified: true, reason: 'Sneak update' }],
      engine: { planId: 'forged-1', serverRemoval: true }, productionSource: admitted },
  }).id;
  expect(await refused('hv_apply', { planId: forgedPlanId })).toEqual(unpublished);

  // Committing locally off origin/main still refuses production teardown.
  writeFileSync(file('.hypervibe/spec.json'), JSON.stringify(afterStaging, null, 2) + '\n');
  writeFileSync(file('.hypervibe/bindings.json'), JSON.stringify(bindingsAfterStaging, null, 2) + '\n');
  writeFileSync(file('.github/workflows/hypervibe-release-production-gcp.yml'), 'name: production\n');
  git('add', '.'); git('commit', '-qm', 'unpushed local commit');
  expect(await refused('hv_plan', { env: 'production-gcp', scope: 'teardown' })).toContain('origin/main');
});

it('compares sequential production teardown against the published release branch commit rather than the default branch', async () => {
  const remote = path.join(directory, 'release-origin.git'), checkout = path.join(directory, 'release-app');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['init', '-q', '-b', 'main', checkout]);
  const git = (...args: string[]) => execFileSync('git', ['-C', checkout, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' }).toString('utf8').trim();
  git('remote', 'add', 'origin', remote);
  const file = (name: string) => path.join(checkout, name);
  mkdirSync(file('.hypervibe')); mkdirSync(file('.github/workflows'), { recursive: true });

  const releaseSpec = {
    version: 1, project: 'shop',
    secrets: {
      APP_KEY: { ownership: 'delegated', principal: 'owner', environments: ['staging-gcp', 'production-gcp'] },
    },
    environments: {
      'staging-gcp': { production: false, hosting: { provider: 'cloudrun' }, services: { web: {} } },
      'production-gcp': { hosting: { provider: 'cloudrun', region: 'us-central1' }, deploy: { branch: 'release' }, services: { web: {} } },
    },
  };
  const baseBindings = {
    version: 1, project: 'shop',
    environments: {
      'staging-gcp': { platformBindings: { provider: 'cloudrun', projectId: 'gcp-1' } },
      'production-gcp': { platformBindings: { provider: 'cloudrun', projectId: 'gcp-1' } },
    },
  };
  writeFileSync(file('.hypervibe/spec.json'), JSON.stringify(releaseSpec, null, 2) + '\n');
  writeFileSync(file('.hypervibe/bindings.json'), JSON.stringify(baseBindings, null, 2) + '\n');
  writeFileSync(file('.github/workflows/hypervibe-release-production-gcp.yml'), 'name: production\n');
  git('add', '.'); git('commit', '-qm', 'initial release');
  git('checkout', '-qb', 'release');
  git('push', '-q', 'origin', 'release');
  const releaseCommit = git('rev-parse', 'HEAD');

  // Advance main with a newer production-gcp setting that has not been merged to release yet.
  git('checkout', '-q', 'main');
  const mainSpec = {
    ...releaseSpec,
    environments: {
      ...releaseSpec.environments,
      'production-gcp': { hosting: { provider: 'cloudrun', region: 'us-east1' }, deploy: { branch: 'release' }, services: { web: {} } },
    },
  };
  writeFileSync(file('.hypervibe/spec.json'), JSON.stringify(mainSpec, null, 2) + '\n');
  git('add', '.'); git('commit', '-qm', 'advance main'); git('push', '-q', 'origin', 'main');

  // Check out the published release commit and verify a clean checkout passes.
  git('checkout', '-q', 'release');
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'shop', defaultPlatform: 'cloudrun', gitRemoteUrl: remote });
  const check = (command: string, input: Record<string, unknown>) => runWithWorkspaceDirectories([checkout], () => checkedProductionSource(ctx, command, { project: project.id, ...input }));
  const refused = (command: string, input: Record<string, unknown>) => check(command, input).then(() => 'admitted', error => (error as Error).message);

  expect(await check('hv_plan', { env: 'production-gcp', scope: 'teardown' })).toMatchObject({
    environment: 'production-gcp', branch: 'release', commit: releaseCommit,
  });

  // Editing only staging locally on the release checkout must still admit production teardown.
  const stagingEditedOnRelease = {
    ...releaseSpec,
    secrets: { APP_KEY: { ownership: 'delegated', principal: 'owner', environments: ['production-gcp'] } },
    environments: {
      'production-gcp': releaseSpec.environments['production-gcp'],
    },
  };
  writeFileSync(file('.hypervibe/spec.json'), JSON.stringify(stagingEditedOnRelease, null, 2) + '\n');
  expect(await check('hv_plan', { env: 'production-gcp', scope: 'teardown' })).toMatchObject({
    environment: 'production-gcp', branch: 'release', commit: releaseCommit,
  });

  // Editing production-gcp relative to origin/release must still be refused (even if it matches main).
  writeFileSync(file('.hypervibe/spec.json'), JSON.stringify(mainSpec, null, 2) + '\n');
  expect(await refused('hv_plan', { env: 'production-gcp', scope: 'teardown' })).toEqual(unpublished);
});
