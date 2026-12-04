import { randomUUID } from 'node:crypto';
import * as awsLogin from '../aws-sign-in.js';
import * as sharedEngine from '../engine-shared.js';
import { cloudEngines } from '../cloud-engines.js';
import type { OpenTofuEngine } from '../../adapters/engine/opentofu/engine.js';
import { canonicalJsonSha256 } from '../../lib/canonical-json.js';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { initializeDatabase, SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { SecretStore } from '../../adapters/secrets/secret-store.js';
import { runWithWorkspaceDirectories } from '../../lib/workspace-context.js';
import { createCommandContext } from '../context.js';
import { createCommandRegistry } from '../commands.js';
import * as publishedGit from '../production-git.js';

const directories: string[] = [];
afterEach(() => {
  SqliteAdapter.resetInstance();
  SecretStore.resetInstance();
  vi.restoreAllMocks();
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
    environments: { staging: { production: false, hosting: { provider: 'aws' }, services: { web: { startCommand: 'node server.js' } } } },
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
  // The fixture's GitHub identity has a local mirror of its published main branch.
  git('-C', checkout, 'remote', 'rename', 'origin', 'upstream');
  git('-C', checkout, 'remote', 'add', 'origin', spec.gitRemoteUrl);
  vi.spyOn(publishedGit, 'readPublishedSetup').mockImplementation(async dir => {
    const defaultCommit = git('-C', dir, 'rev-parse', 'refs/remotes/upstream/main').toString().trim();
    const document = git('-C', dir, 'show', defaultCommit + ':.hypervibe/spec.json').toString();
    return { defaultBranch: 'main', defaultCommit, spec: projectSpecSchema.parse(JSON.parse(document)) };
  });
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

it.each(['cloudrun', 'aws', 'azure'])('gives a new %s project cloud-owned state on the first settings write', async provider => {
  const { call, checkout } = freshClone(false);
  rmSync(path.join(checkout, '.hypervibe/spec.json'));
  const result = await call('hv_spec', { spec: { project: 'site', gitRemoteUrl: 'https://github.com/example/site',
    environments: { staging: { hosting: { provider }, services: {} } } } });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
  expect(JSON.parse(readFileSync(path.join(checkout, '.hypervibe/spec.json'), 'utf8')).environments.staging.hosting.managementState).toBe('project');
});

it.each([['project', 'project'], ['local', undefined], [undefined, undefined]])(
  'uses the project’s existing Azure management choice for a later environment (%s)', async (existingMode, expected) => {
    const { call, checkout } = freshClone(false);
    const specFile = path.join(checkout, '.hypervibe/spec.json');
    const initial = JSON.parse(readFileSync(specFile, 'utf8'));
    initial.environments = { first: { hosting: { provider: 'azure', managementState: existingMode }, services: {} } };
    writeFileSync(specFile, JSON.stringify(initial));
    expect(await call('hv_spec', { spec: { environments: { second: { hosting: {provider: 'azure'}, services: {} } } } })).toMatchObject({ok: true});
    const saved = JSON.parse(readFileSync(specFile, 'utf8'));
    expect(saved.environments.first.hosting.managementState).toBe(existingMode);
    expect(saved.environments.second.hosting.managementState).toBe(expected);
  });

it('keeps a new project with a local-only origin on its existing management path', async () => {
  const { call, checkout } = freshClone(false);
  rmSync(path.join(checkout, '.hypervibe/spec.json'));
  execFileSync('git', ['remote', 'set-url', 'origin', path.join(path.dirname(checkout), 'upstream')], {cwd: checkout});
  const result = await call('hv_spec', { spec: { project: 'site', environments: { staging: { hosting: { provider: 'aws' }, services: {} } } } });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
  const read = await call('hv_spec');
  const current = read.data as {spec: {environments: {staging: {hosting: Record<string, unknown>}}}};
  expect(current.spec.environments.staging.hosting.managementState).toBeUndefined();
});

it('rejects two Git environment bindings claiming the same cloud state before it creates local records', async () => {
  const { ctx, call, checkout } = freshClone(false);
  const project = randomUUID(), environment = randomUUID(), repository = 'example/site', account = '111122223333', region = 'us-east-1';
  const bucket = 'hv-state-' + canonicalJsonSha256([repository, 'site', account, region]).slice(0, 24);
  const projectState = {version: 1, repository, project, environment, stage: 'active',
    store: { provider: 'aws', account, region, bucket, key: 'arn:aws:kms:' + region + ':' + account + ':key/' + randomUUID() },
    partitions: [{environmentId: environment, partition: 'environment'}]};
  const entry = {platformBindings:{projectState}};
  writeFileSync(path.join(checkout, '.hypervibe/bindings.json'), JSON.stringify({version:1,project:'site',environments:{staging:entry,production:entry}}));
  expect(await call('hv_plan', {env:'staging'})).toMatchObject({ok:false, error:{code:'VALIDATION'}});
  expect(ctx.repos.projects.findByName('site')).toBeNull();
  expect(ctx.repos.environments.findById(environment)).toBeNull();
});

it('uses the ordinary approval to provision a project store and loads its identities from a second clone with independent access', async () => {
  const { ctx, call, checkout } = freshClone(false);
  const aws = cloudEngines.find(c => c.id === 'aws')!;
  const account = '111122223333', region = 'us-east-1';
  const bucket = 'hv-state-' + canonicalJsonSha256(['example/site', 'site', account, region]).slice(0,24);
  const store = { provider: 'aws' as const, account, region, bucket, key: 'arn:aws:kms:' + region + ':' + account + ':key/' + randomUUID() };
  const apply = vi.fn(async () => ({ outcomes: { 'terraform_data.store': 'succeeded' }, diagnostics: [] }));
  const mockEngine = vi.spyOn(sharedEngine, 'openTofuEngine').mockResolvedValue({
    plan: async ({ planId }: { planId: string }) => ({ ok: true, blockers: [], actions: apply.mock.calls.length ? [] : [{
      id: 'project-state:setup', type: 'create', billable: true, requiresConfirm: true, verified: true, reason: 'Create project state storage.',
      resource: { provider: 'aws', kind: 'storage', name: bucket },
      metadata: { engineSegment: { id: 'opentofu:' + planId, engine: 'opentofu', planDigest: 'a'.repeat(64), configurationDigest: 'b'.repeat(64),
        engineVersion: '1', providerVersions: {}, addresses: ['terraform_data.store'] } },
    }] }),
    apply, inspectState: async () => ({ ok: true, present: true, value: store }),
  } as unknown as OpenTofuEngine);
  const setup = vi.spyOn(aws, 'projectManagement').mockImplementation(async (context, params) => {
    const environment = context.repos.environments.findByProjectAndName(params.project.id, params.environmentName)
      ?? context.repos.environments.create({ projectId: params.project.id, name: params.environmentName });
    const auth = { env: {}, redact: [] };
    return { environment, auth, backend: { provider: 'aws', engine: 'opentofu', providerRequirements: {}, capabilities: [], buildConfiguration: () => ({ files: {}, resources: {} }),
      buildAuthenticationProbe: () => ({ files: {}, resources: {} }) }, configuration: { files: {}, resources: {} },
      partitions: [{ provider: 'aws', projectId: params.project.id, environmentId: environment.id, partition: 'environment' }],
      label: bucket, available: async () => 'absent', administrator: async () => auth, storeFromState: () => store, accepts: () => true };
  });
  try {
    expect(await call('hv_spec', { spec: { environments: { staging: { hosting: { provider: 'aws', managementState: 'project' } } } } })).toMatchObject({ ok: true });
    const preview = await call('hv_plan', { env: 'staging' });
    expect(preview).toMatchObject({ ok: true, data: { confirmActions: ['project-state:setup'] } });
    const planId = (preview.data as { planId: string }).planId;
    await call('hv_apply', { planId });
    expect(apply).not.toHaveBeenCalled();
    const next = await call('hv_plan', { env: 'staging' });
    const accepted = await call('hv_apply', { planId: (next.data as { planId: string }).planId, confirmActions: ['project-state:setup'] });
    expect(accepted, JSON.stringify(accepted)).toMatchObject({ ok: true });
    expect(apply).toHaveBeenCalledOnce();
    const project = ctx.repos.projects.findByName('site')!;
    const original = ctx.repos.environments.findByProjectAndName(project.id, 'staging')!;
    const exported = JSON.parse(readFileSync(path.join(checkout, '.hypervibe/bindings.json'), 'utf8'));
    expect(exported.environments.staging.platformBindings.projectState).toMatchObject({ project: project.id, environment: original.id, stage: 'active', store });
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });
    git(checkout, 'add', '.hypervibe');
    git(checkout, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-m', 'Shared project settings');
    const second = path.join(path.dirname(checkout), 'teammate');
    git(checkout, 'clone', checkout, second);
    git(second, 'remote', 'rename', 'origin', 'upstream'); git(second, 'remote', 'add', 'origin', 'https://github.com/example/site');
    SqliteAdapter.resetInstance(); SecretStore.resetInstance();
    vi.stubEnv('HYPERVIBE_DATA_DIR', path.join(path.dirname(checkout), 'second-device')); initializeDatabase();
    const newContext = createCommandContext();
    const signIn = vi.spyOn(awsLogin, 'signInToAws').mockResolvedValue({ status: 'waiting', url: 'http://127.0.0.1/sign-in', message: 'Sign in to AWS' });
    try {
      const teammateCall = (command: string, input: Record<string, unknown>) => runWithWorkspaceDirectories([second],
        () => createCommandRegistry(newContext).execute(command, input));
      expect(await teammateCall('hv_plan', { env: 'staging' })).toMatchObject({ ok: false, next: ['hv_spec'] });
      expect(newContext.repos.projects.findByName('site')).toBeNull();
      const recorded = await teammateCall('hv_spec', { project: 'site', spec: {} });
      expect(recorded.ok, recorded.error?.message).toBe(true);
      const result = await teammateCall('hv_plan', { env: 'staging' });
      expect(result).toMatchObject({ ok: false, error: { details: { blocked: [expect.stringContaining('Finish your AWS sign-in')] } } });
      expect(signIn).toHaveBeenCalledOnce();
    } finally { signIn.mockRestore(); }
    expect(newContext.repos.projects.findByName('site')?.id).toBe(project.id);
    expect(newContext.repos.environments.findByProjectAndName(project.id, 'staging')?.id).toBe(original.id);
    expect(apply).toHaveBeenCalledOnce();
  } finally { setup.mockRestore(); mockEngine.mockRestore(); }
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
