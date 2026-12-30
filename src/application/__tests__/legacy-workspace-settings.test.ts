import { randomUUID } from 'node:crypto';
import * as awsLogin from '../aws-sign-in.js';
import * as sharedEngine from '../engine-shared.js';
import * as infrastructure from '../infrastructure-engine.js';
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
import { adapterFactory } from '../../domain/services/adapter.factory.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { SecretStore } from '../../adapters/secrets/secret-store.js';
import { runWithWorkspaceDirectories } from '../../lib/workspace-context.js';
import { createCommandContext } from '../context.js';
import { createCommandRegistry } from '../commands.js';
import * as publishedGit from '../production-git.js';

const directories: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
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

it('keeps a conflicting preview out of independent site operations and out of provider reads', async () => {
  const { ctx, call, checkout } = freshClone(false);
  const config = path.join(checkout, '.hypervibe');
  const settings = path.join(config, 'spec.json');
  const spec = JSON.parse(readFileSync(settings, 'utf8'));
  spec.primaryEnvironment = 'staging';
  spec.environments.preview = spec.environments.staging;
  writeFileSync(settings, JSON.stringify(spec));
  const file = path.join(config, 'bindings.json');
  const binding = (name: string) => ({ platformBindings: { provider: 'aws', environmentId: 'us-east-1',
    services: { web: { serviceId: name, url: `https://${name}.example.test` } } } });
  const saved = { version: 1, project: 'site', environments: { staging: binding('live'), preview: binding('previous') } };
  writeFileSync(file, JSON.stringify(saved));
  expect(await call('hv_spec')).toMatchObject({ ok: true });
  const project = ctx.repos.projects.findByName('site');
  if (!project) throw new Error('Missing checkout project');
  const preview = () => ctx.repos.environments.findByProjectAndName(project.id, 'preview');
  const original = preview();
  expect(original?.platformBindings).toMatchObject(saved.environments.preview.platformBindings);
  saved.environments.preview = binding('replacement');
  const changed = JSON.stringify(saved);
  writeFileSync(file, changed);
  const http = vi.fn(async () => new Response('ok'));
  vi.stubGlobal('fetch', http);
  const adapter = vi.spyOn(adapterFactory, 'getProviderAdapter');
  const health = await call('hv_health', { env: 'staging' });
  expect.soft(health, JSON.stringify(health.error)).toMatchObject({ ok: true, data: {
    check: { ok: true, url: 'https://live.example.test/' },
    deploymentHealth: { state: 'unknown', environments: expect.arrayContaining([
      expect.objectContaining({ environment: 'preview', provider: 'aws', state: 'unknown', reason: expect.stringMatching(/bindings/i) }),
    ]) },
  } });
  expect.soft(adapter.mock.calls.map(call => call[3]?.environment?.name)).toEqual(['staging']);
  expect.soft(http).toHaveBeenCalledTimes(1);
  expect.soft(await call('hv_status')).toMatchObject({ ok: true, data: { environment: 'staging' } });
  expect.soft(await call('hv_logs', { env: 'staging', source: 'stripe-webhooks' })).toMatchObject({ ok: false, error: { code: 'MISSING_CONNECTION' } });
  expect.soft(await call('hv_deploy', { env: 'staging' })).toMatchObject({ ok: false, error: { message: expect.stringContaining('no AWS access') } });
  expect(await call('hv_plan', { env: 'staging' })).toMatchObject({ ok: false, error: { message: expect.stringMatching(/bindings differ/i) } });
  expect(preview()).toEqual(original);
  expect(readFileSync(file, 'utf8')).toBe(changed);
  http.mockClear();
  adapter.mockClear();
  for (const command of ['hv_health', 'hv_status', 'hv_deploy']) {
    const result = await call(command, { env: 'preview' });
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringMatching(/bindings (conflict|differ)/i) } });
  }
  writeFileSync(file, JSON.stringify({ ...saved, project: 'another-site' }));
  expect(await call('hv_health', { env: 'staging' })).toMatchObject({ ok: false,
    error: { code: 'VALIDATION', message: expect.stringContaining('belongs to project') } });
  expect(http).not.toHaveBeenCalled();
  expect(adapter).not.toHaveBeenCalled();
});

it('still checks other environments for shared provisioning and hostname transfers', async () => {
  const { call, checkout } = freshClone(false);
  const config = path.join(checkout, '.hypervibe');
  const settings = path.join(config, 'spec.json');
  const spec = JSON.parse(readFileSync(settings, 'utf8'));
  spec.environments.staging.hosting.provider = 'railway';
  spec.environments.next = { hosting: { provider: 'cloudrun' }, services: { web: {} },
    edgeDomain: { hostname: 'example.com', service: 'web', fromEnvironment: 'production' } };
  writeFileSync(settings, JSON.stringify(spec));
  const file = path.join(config, 'bindings.json');
  const save = (projectId: string) => writeFileSync(file, JSON.stringify({ version: 1, project: 'site',
    environments: { production: { platformBindings: { provider: 'railway', projectId } } } }));
  save('original');
  expect(await call('hv_spec')).toMatchObject({ ok: true });
  save('replacement');
  expect.soft(await call('hv_status', { env: 'next' })).toMatchObject({ ok: false, error: { message: expect.stringMatching(/bindings differ/i) } });
  expect(await call('hv_deploy', { env: 'staging' })).toMatchObject({ ok: false, error: { message: expect.stringMatching(/bindings conflict/i) } });
});

it('refuses to change established shared state lineage even through a sibling', async () => {
  const { call, checkout } = freshClone(false);
  const file = path.join(checkout, '.hypervibe/bindings.json');
  const project = randomUUID(), environment = randomUUID(), repository = 'example/site', account = '111122223333', region = 'us-east-1';
  const bucket = 'hv-state-' + canonicalJsonSha256([repository, 'site', account, region]).slice(0, 24);
  const shared = { environmentId: 'server', partition: 'project-shared', lineage: randomUUID() };
  const projectState = { version: 1, repository, project, environment, stage: 'active',
    store: { provider: 'aws', account, region, bucket, key: 'arn:aws:kms:' + region + ':' + account + ':key/' + randomUUID() },
    partitions: [{ environmentId: environment, partition: 'environment' }, shared] };
  const save = () => writeFileSync(file, JSON.stringify({ version: 1, project: 'site',
    environments: { preview: { platformBindings: { projectState } } } }));
  save();
  expect(await call('hv_spec')).toMatchObject({ ok: true });
  shared.lineage = randomUUID();
  save();
  for (const command of ['hv_status', 'hv_deploy', 'hv_health']) {
    expect.soft(await call(command, { env: 'staging' })).toMatchObject({ ok: false,
      error: { message: expect.stringMatching(/lineage/i) } });
  }
});

it.each(['aws', 'cloudrun'])('checks %s placement dependencies without importing an independent third environment', async provider => {
  const { ctx, call, checkout } = freshClone(false);
  const config = path.join(checkout, '.hypervibe');
  const settings = path.join(config, 'spec.json');
  const spec = JSON.parse(readFileSync(settings, 'utf8'));
  const aws = provider === 'aws';
  spec.primaryEnvironment = 'main';
  const site = { ...spec.environments.staging, hosting: { provider }, ...(aws && { database: { provider: 'rds', placement: 'app' } }) };
  spec.environments = { main: site, staging: site, preview: spec.environments.staging };
  writeFileSync(settings, JSON.stringify(spec));
  const original = aws ? '111122223333' : 'example-main';
  const replacement = aws ? '444455556666' : 'example-replacement';
  const save = (projectId: string, region: string) => writeFileSync(path.join(config, 'bindings.json'), JSON.stringify({
    version: 1, project: 'site', environments: {
      preview: { platformBindings: { provider: 'aws', environmentId: region } },
      main: { platformBindings: { provider, projectId } },
      staging: { platformBindings: { provider, ...(aws && { projectId: original }) } } },
  }));
  save(original, 'us-east-1');
  expect(await call('hv_spec')).toMatchObject({ ok: true });
  save(original, 'us-west-2');
  if (!aws) vi.spyOn(infrastructure, 'engineWorkerStatus').mockResolvedValue({ workers: [], warnings: [] });
  const status = await call('hv_status', { env: 'staging' });
  expect(status, JSON.stringify(status.error)).toMatchObject({ ok: true });
  save(replacement, 'us-west-2');
  expect.soft(await call('hv_logs', { env: 'staging', source: 'stripe-webhooks' })).toMatchObject({
    ok: false, error: { code: 'MISSING_CONNECTION' },
  });
  for (const command of ['hv_deploy', 'hv_rollback']) {
    expect.soft(await call(command, { env: 'staging' })).toMatchObject({ ok: false,
      error: { message: expect.stringMatching(/bindings conflict.*main/i) } });
  }
  const project = ctx.repos.projects.findByName('site')!;
  expect(ctx.repos.environments.findByProjectAndName(project.id, 'preview')?.platformBindings.environmentId).toBe('us-east-1');
});

it('keeps an already bound Google project independent of the primary site', async () => {
  const { call, checkout } = freshClone(false);
  const config = path.join(checkout, '.hypervibe');
  const settings = path.join(config, 'spec.json');
  const spec = JSON.parse(readFileSync(settings, 'utf8'));
  spec.primaryEnvironment = 'main';
  spec.environments.staging.hosting.provider = 'cloudrun';
  spec.environments.main = spec.environments.staging;
  writeFileSync(settings, JSON.stringify(spec));
  const site = (projectId: string) => ({ platformBindings: { provider: 'cloudrun', projectId } });
  const save = (id: string) => writeFileSync(path.join(config, 'bindings.json'), JSON.stringify({
    version: 1, project: 'site', environments: { main: site(id), staging: site('staging-own') },
  }));
  save('example-main');
  expect(await call('hv_spec')).toMatchObject({ ok: true });
  save('example-replacement');
  const workers = vi.spyOn(infrastructure, 'engineWorkerStatus').mockResolvedValue({ workers: [], warnings: [] });
  const status = await call('hv_status', { env: 'staging' });
  expect(status, JSON.stringify(status.error)).toMatchObject({ ok: true, data: { environment: 'staging' } });
  expect(workers).toHaveBeenCalledOnce();
  expect(await call('hv_deploy', { env: 'staging' })).toMatchObject({ ok: false,
    error: { message: expect.stringContaining('no Google Cloud connection of its own') } });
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
