import { OpenTofuEngine } from '../../adapters/engine/opentofu/engine.js';
import * as publishedGit from '../production-git.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import * as install from '../../adapters/engine/opentofu/install.js';
import * as preparation from '../../domain/services/cloud-prepare.execute.js';
import * as ciAccess from '../infrastructure-engine-ci.js';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { withProjectLogin } from '../project-login.js';
import { operatorScope } from '../../lib/operator-login.js';
import { withProjectState } from '../../adapters/providers/project-engine-state.js';
import { publicPlatformBindings } from '../../domain/spec/repo-bindings-file.js';
import { canonicalJsonSha256 } from '../../lib/canonical-json.js';
import { runWithWorkspaceDirectories } from '../../lib/workspace-context.js';
import { createCommandRegistry } from '../commands.js';
import { createCommandContext } from '../context.js';
import { recordTransferredRelease, reviewedReleaseOwners } from '../gcp-ci-release-scope.js';

const from = 'builder/shop';
const to = 'customer/shop';
const remote = (slug: string) => 'git@github.com:' + slug + '.git';
const name = 'shop';
const oldRemote = remote(from);
const projectId = randomUUID();
const previous = { version: 1, project: name, gitRemoteUrl: oldRemote, github: { repository: from }, environments: {
  staging: { hosting: { provider: 'cloudrun', managementState: 'project', region: 'us-central1', gcpProjectId: 'shop-staging' }, services: { web: {} },
    production: false, deploy: { strategy: 'branch', trigger: 'ci', branch: 'main', autoDeploy: true } },
  production: { hosting: { provider: 'cloudrun', managementState: 'project', region: 'us-central1', gcpProjectId: 'shop-production' }, services: { web: {} },
    production: true, deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' } },
} };
const fixture = (target: string) => {
  const project = 'shop-' + target;
  const environment = randomUUID();
  const region = 'us-central1';
  const bucket = 'hv-state-' + canonicalJsonSha256([from, name, project, region]).slice(0, 24);
  // Existing, pre-transfer Google release receipts for repository 725.
  const trust = target === 'staging' ? 'a1bbfae48d4f62c1b0b8520a767cfefb9d3a14e643e4d61ba7d6f8b0465e60b0'
    : '5c9187cecdb0031b7c20531a4623bcc73d081ec84085ae46250454ed9863d795';
  return { platformBindings: { provider: 'cloudrun', projectId: project, engine: { ci: { repository: from, trust } },
    projectState: { version: 1, repository: from, project: projectId, environment, stage: 'active',
    store: { provider: 'gcp', project, region, bucket }, partitions: [{ environmentId: environment, partition: 'environment', lineage: randomUUID() }] } } };
};
const environments = { staging: fixture('staging'), production: fixture('production') };
const bindings = { version: 1, project: name, environments };
const ctx = createCommandContext();
const commands = createCommandRegistry(ctx);
let root: string;
let publishedSpec: string;
let publishedBindings: string;
let github: { id: number; full_name: string; default_branch: string; permissions: { admin: boolean } };
let oldId: number;
const path = (file: string) => join(root, '.hypervibe', file + '.json');
const spec = () => readFileSync(path('spec'), 'utf8');
const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
const run = (args: Record<string, unknown> = {}) => runWithWorkspaceDirectories([root],
  () => commands.execute('hv_spec', { project: name, ...args }));
const transfer = (confirm?: string) => run({ githubTransfer: { from, ...(confirm && { confirm }) } });
const review = async () => {
  const result = await transfer();
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, agentInstruction: { action: 'ask_user' },
    data: { from, to, repositoryId: 725, changed: false, googleProjects: ['shop-production', 'shop-staging'] } });
  return z.object({ confirmation: z.string().length(64) }).parse(result.data).confirmation;
};
const scoped = (repo: string) => repo + '#gcp:shop-production';
const save = (provider: string, scope: string, projectId = 'shop-production') => ctx.repos.connections.upsertVerifiedBatch([{
  provider, scope, credentialsEncrypted: ctx.secretStore.encryptObject(provider === 'cloudrun' ?
    { projectId, credentials: JSON.stringify({ type: 'service_account', client_email: 'synthetic@' + projectId + '.iam.gserviceaccount.com', project_id: projectId }) } :
    { apiToken: 'private-fixture' }),
}]);
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hv-transfer-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', root);
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(join(root, 'fixture.sqlite')).migrate();
  git('init', '-q');
  git('remote', 'add', 'origin', remote(to));
  mkdirSync(join(root, '.hypervibe'));
  publishedSpec = JSON.stringify(previous);
  publishedBindings = JSON.stringify(bindings);
  writeFileSync(path('spec'), publishedSpec);
  writeFileSync(path('bindings'), JSON.stringify(bindings));
  ctx.repos.projects.create({ name, gitRemoteUrl: oldRemote, policies: {
    'localLogin.cloudrun': ctx.secretStore.encryptObject({ projectId, provider: 'cloudrun', identity: '123456789012345678901' }),
  } }, projectId);
  for (const [name, entry] of Object.entries(environments)) ctx.repos.environments.create({ projectId, name, ...entry });
  save('github', from);
  save('cloudrun', scoped(from));
  save('cloudsql', 'builder/shop-other');
  github = { id: 725, full_name: to, default_branch: 'main', permissions: { admin: true } };
  oldId = github.id;
  vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit) => {
    if (options.method !== 'GET') throw new Error('Unexpected write');
    const resource = new URL(url).pathname;
    if (resource === '/repos/' + from) return Response.json({ ...github, id: oldId });
    if (resource === '/repos/' + github.full_name) return Response.json(github);
    if (resource === '/repos/' + github.full_name + '/git/ref/heads%2Fmain') return Response.json({ ref: 'refs/heads/main', object: { type: 'commit', sha: 'a'.repeat(40) } });
    if (resource.startsWith('/repos/' + github.full_name + '/contents/.hypervibe/')) {
      const content = resource.endsWith('/spec.json') ? publishedSpec : publishedBindings;
      return Response.json({ content: Buffer.from(content).toString('base64') });
    }
    throw new Error('Unexpected GitHub request');
  }));
});
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); SqliteAdapter.resetInstance();
  rmSync(root, { recursive: true, force: true });
});

it('keeps the old checkout guard until the reviewed move and opens the same two stores afterwards', async () => {
  expect(await run()).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
  const key = ctx.repos.connections.findByProviderAndScope('cloudrun', scoped(from));
  const approval = await review();
  expect(spec()).toBe(publishedSpec);
  expect(ctx.repos.projects.findById(projectId)?.gitRemoteUrl).toBe(oldRemote);
  expect(ctx.repos.connections.findByProviderAndScope('cloudrun', scoped(to))).toBeNull();
  const moved = await transfer(approval);
  expect(moved, JSON.stringify(moved)).toMatchObject({ ok: true, data: { changed: true } });
  expect(JSON.stringify(moved)).not.toContain('private-fixture');
  expect(JSON.parse(spec())).toEqual({ ...previous, gitRemoteUrl: remote(to), github: { repository: to } });
  expect(readFileSync(path('bindings'), 'utf8')).toBe(JSON.stringify(bindings));
  expect(ctx.repos.connections.findByProviderAndScope('cloudrun', scoped(to))).toMatchObject({ id: key?.id, credentialsEncrypted: key?.credentialsEncrypted });
  expect(ctx.repos.connections.findByProviderAndScope('cloudrun', scoped(from))).toBeNull();
  expect(ctx.repos.connections.findByProviderAndScope('cloudsql', 'builder/shop-other')).toBeTruthy();
  expect(await run()).toMatchObject({ ok: true });
  expect(await runWithWorkspaceDirectories([root], async () => withProjectLogin(ctx, { project: name },
    () => operatorScope.getStore()?.('cloudrun')?.identity))).toBe('123456789012345678901');
  for (const [name, entry] of Object.entries(environments)) {
    const env = ctx.repos.environments.findByProjectAndName(projectId, name);
    if (!env) throw new Error('Missing environment');
    expect(publicPlatformBindings(env)).toEqual(entry.platformBindings);
    const state = entry.platformBindings.projectState;
    const target = { provider: 'gcp' as const, project: state.store.project, region: state.store.region };
    const auth = withProjectState({ env: {}, redact: [] }, env, to, target, 'shop');
    const current = auth.projectState?.({ provider: 'gcp', projectId, environmentId: env.id, partition: 'environment' });
    expect(current).toMatchObject({ backend: { gcs: { bucket: state.store.bucket } }, lineage: state.partitions[0]?.lineage });
    expect(() => withProjectState({ env: {}, redact: [] }, env, 'other/shop', target, 'shop')).toThrow();
  }
  git('remote', 'set-url', 'origin', oldRemote);
  expect(await run()).toMatchObject({ ok: false });
});

const renamed = 'builder/new-shop';
const localRelease = { repository: from, provider: 'projects/123456789/locations/global/workloadIdentityPools/hypervibe-github/providers/github',
  releaseIdentity: 'hypervibe-release@shop-staging.iam.gserviceaccount.com',
  trust: 'a1bbfae48d4f62c1b0b8520a767cfefb9d3a14e643e4d61ba7d6f8b0465e60b0' };

const privateWeb = (uid: string) => ({ address: 'google_cloud_run_v2_service.web', type: 'google_cloud_run_v2_service',
  mode: 'managed', values: { id: 'projects/shop-staging/locations/us-central1/services/running-web', uid } });

function privateInstallation(explicit = false) {
  // Older projects recorded only github.repository. The state on this computer
  // and earlier release predate the rename and cannot come from the new checkout.
  const region = 'us-central1';
  const platformBindings = { provider: 'cloudrun', projectId: 'shop-staging', environmentId: region, region,
    engine: { kind: 'opentofu', ci: localRelease }, services: { web: { serviceId: 'running-web', resourceUid: 'original-uid' } } };
  const project = ctx.repos.environments;
  for (const env of project.findByProjectId(projectId)) project.delete(env.id);
  const env = project.importRecorded({ projectId, name: 'staging', platformBindings });
  const state = join(root, 'engine', 'gcp', projectId, env.id, 'environment');
  mkdirSync(state, { recursive: true });
  const file = join(state, 'terraform.tfstate');
  const key = join(state, 'passphrase.enc');
  writeFileSync(file, 'retained private state');
  writeFileSync(key, ctx.secretStore.encrypt('a'.repeat(43)));
  vi.spyOn(install, 'ensureEngineBinary').mockResolvedValue({ ok: true, binary: 'fixture-tofu' });
  const inspect = vi.spyOn(OpenTofuEngine.prototype, 'inspectState').mockImplementation(async request => ({
    ok: true, present: true, value: request.project({ values: { root_module: { resources: [privateWeb('original-uid')] } } }),
  }));
  publishedSpec = JSON.stringify({ version: 1, project: name, ...(explicit && { gitRemoteUrl: oldRemote }), github: { repository: from }, environments: {
    staging: { ...previous.environments.staging, hosting: { provider: 'cloudrun', region, ...(explicit && { managementState: 'local' }) } },
  } });
  publishedBindings = JSON.stringify({ version: 1, project: name, environments: { staging: { platformBindings } } });
  writeFileSync(path('spec'), publishedSpec);
  writeFileSync(path('bindings'), publishedBindings);
  git('remote', 'set-url', 'origin', remote(renamed));
  github.full_name = renamed;
  ctx.repos.connections.upsertVerifiedBatch([{ provider: 'cloudrun', scope: from, credentialsEncrypted: ctx.secretStore.encryptObject({
    projectId: 'shop-staging', runtimeServiceAccountEmail: 'runtime@shop-staging.iam.gserviceaccount.com',
    credentials: JSON.stringify({ type: 'service_account', project_id: 'shop-staging', private_key: 'synthetic-test-key', client_email: 'synthetic@shop-staging.iam.gserviceaccount.com' }),
  }) }]);
  return { env, file, key, inspect, platformBindings };
}

it.each([false, true])('keeps a private Google installation through a verified rename (explicit origin %s)', async explicit => {
  const { env, file, platformBindings } = privateInstallation(explicit);
  const before = ctx.repos.connections.findByProviderAndScope('cloudrun', from);
  const plan = await transfer();
  expect(plan, JSON.stringify(plan)).toMatchObject({ ok: true, agentInstruction: { action: 'ask_user' },
    data: { from, to: renamed, repositoryId: 725, changed: false, googleProjects: ['shop-staging'], updateSettings: true } });
  expect(spec()).toEqual(publishedSpec);
  expect(ctx.repos.connections.findByProviderAndScope('cloudrun', renamed)).toBeNull();
  const result = await transfer(z.object({ confirmation: z.string().length(64) }).parse(plan.data).confirmation);
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, data: { changed: true } });
  expect(JSON.parse(spec())).toMatchObject({ project: name, gitRemoteUrl: remote(renamed), github: { repository: renamed } });
  expect(ctx.repos.connections.findByProviderAndScope('cloudrun', renamed)).toMatchObject({
    id: before?.id, credentialsEncrypted: before?.credentialsEncrypted });
  expect(ctx.repos.connections.findByProviderAndScope('cloudrun', from)).toBeNull();
  expect(ctx.repos.connections.findByProviderAndScope('cloudrun', scoped(from))).toBeTruthy();
  expect(readFileSync(file, 'utf8')).toBe('retained private state');
  expect(readFileSync(path('bindings'), 'utf8')).toBe(publishedBindings);
  const moved = ctx.repos.environments.findById(env.id);
  if (!moved) throw new Error('Lost the local staging environment');
  expect(publicPlatformBindings(moved)).toEqual(platformBindings);
  const access = { projectId, repository: renamed, repositoryId: '725', gcpProjectId: 'shop-staging',
    releases: [{ environmentName: 'staging', branch: 'main', autoDeploy: true }] };
  const review = reviewedReleaseOwners(ctx, access);
  expect(review.transferredFrom).toBe(from);
  expect(() => reviewedReleaseOwners(ctx, { ...access, repositoryId: '726' })).toThrow();
  expect(() => reviewedReleaseOwners(ctx, { ...access, gcpProjectId: 'other-project' })).toThrow();
  expect(() => reviewedReleaseOwners(ctx, { ...access, releases: [{ environmentName: 'staging', branch: 'other', autoDeploy: true }] })).toThrow();
  expect(await run()).toMatchObject({ ok: true });
  expect(await transfer()).toMatchObject({ ok: false });
  const updated = { ...localRelease, repository: renamed, trust: '03c77018b981ec61f59f49e28c0e1a3f323da7e6ea98a02efa479d5036602b12' };
  recordTransferredRelease(ctx, review.transferredEnvironments, updated);
  const after = ctx.repos.environments.findById(env.id);
  expect(after?.platformBindings).toEqual({ ...platformBindings, engine: { kind: 'opentofu', ci: updated } });
  expect(reviewedReleaseOwners(ctx, access).transferredFrom).toBeUndefined();
  expect(() => recordTransferredRelease(ctx, review.transferredEnvironments, updated)).toThrow(/binding changed/);
});

it('rejects an approval if the local installation disappears during the review', async () => {
  const { file } = privateInstallation();
  const result = await transfer();
  const { confirmation } = z.object({ confirmation: z.string() }).parse(result.data);
  rmSync(file);
  expect(await transfer(confirmation)).toMatchObject({ ok: false });
  expect(ctx.repos.connections.findByProviderAndScope('cloudrun', from)).toBeTruthy();
  expect(spec()).toEqual(publishedSpec);
});

it.each(['missing state', 'different local project', 'recycled name', 'different connection', 'unpublished binding', 'absent environment'])(
  'stops a private Google rename before moving any connection for %s', async change => {
    const { env, file } = privateInstallation();
    switch (change) {
      case 'missing state': rmSync(file); break;
      case 'different local project': ctx.repos.environments.updatePlatformBindings(env.id, { projectId: 'shop-other' }); break;
      case 'recycled name': github.id = oldId = 726; break;
      case 'different connection': save('cloudrun', from, 'shop-other'); break;
      case 'unpublished binding': publishedBindings += '\n'; break;
      case 'absent environment': ctx.repos.environments.delete(env.id); break;
    }
    expect(await transfer()).toMatchObject({ ok: false });
    expect(ctx.repos.projects.findById(projectId)?.gitRemoteUrl).toBe(oldRemote);
    expect(ctx.repos.connections.findByProviderAndScope('github', renamed)).toBeNull();
    expect(spec()).toBe(publishedSpec);
  });

it.each(['missing key', 'state replaced', 'key replaced', 'unreadable state', 'foreign workload'])(
  'refuses a private move after %s', async change => {
    const { key, file, inspect } = privateInstallation();
    const { confirmation } = z.object({ confirmation: z.string() }).parse((await transfer()).data);
    switch (change) {
      case 'missing key': rmSync(key); break;
      case 'state replaced': writeFileSync(file, 'different state'); break;
      case 'key replaced': writeFileSync(key, 'different encrypted key'); break;
      case 'unreadable state': inspect.mockResolvedValue({ ok: true, present: false }); break;
      case 'foreign workload': inspect.mockImplementation(async request => ({ ok: true, present: true, value: request.project(
        { values: { root_module: { resources: [privateWeb('different-uid')] } } }) })); break;
    }
    expect(await transfer(confirmation)).toMatchObject({ ok: false });
    expect(ctx.repos.connections.findByProviderAndScope('cloudrun', from)).toBeTruthy();
    expect(ctx.repos.connections.findByProviderAndScope('github', renamed)).toBeNull();
    expect(spec()).toBe(publishedSpec);
  });

it('does not move a private deployment connection on the strength of an unrelated shared store', async () => {
  const local = ctx.repos.environments.findByProjectAndName(projectId, 'staging');
  if (!local) throw new Error('Missing local installation');
  const platformBindings = { provider: 'cloudrun', region: 'us-central1', projectId: 'shop-staging', engine: { kind: 'opentofu', ci: localRelease } };
  ctx.repos.environments.replacePlatformBindingsIfUnchanged(local, platformBindings);
  save('cloudrun', from, 'shop-staging');
  publishedBindings = JSON.stringify({ ...bindings, environments: { ...environments, staging: { platformBindings } } });
  publishedSpec = JSON.stringify({ ...previous, environments: { ...previous.environments,
    staging: { ...previous.environments.staging, hosting: { provider: 'cloudrun', region: 'us-central1' } } } });
  writeFileSync(path('bindings'), publishedBindings);
  writeFileSync(path('spec'), publishedSpec);
  expect(await transfer()).toMatchObject({ ok: false });
  expect(ctx.repos.connections.findByProviderAndScope('cloudrun', from)).toBeTruthy();
});

it('previews the existing branch workflow and consumes private proof only on a verified Google result', async () => {
  const { env } = privateInstallation();
  const { confirmation } = z.object({ confirmation: z.string() }).parse((await transfer()).data);
  const moved = await transfer(confirmation);
  expect(moved).toMatchObject({ ok: true });
  vi.spyOn(publishedGit, 'readPublishedSetup').mockResolvedValue({ defaultBranch: 'main', defaultCommit: 'a'.repeat(40),
    spec: projectSpecSchema.parse(JSON.parse(publishedSpec)) });
  const launch = () => runWithWorkspaceDirectories([root], () =>
    commands.execute('hv_launch', { project: name, env: 'staging', stopAfter: 'ci-workflow' }));
  vi.spyOn(preparation, 'getDefaultAdminAccessToken').mockResolvedValue('synthetic-token');
  const preview = { success: true, mode: 'preview', actions: [], projectNumber: '123456789',
    provider: localRelease.provider, releaseIdentity: localRelease.releaseIdentity } as const;
  const grant = vi.spyOn(ciAccess, 'grantCiReleaseAccess').mockResolvedValueOnce({ ...preview, actions: [] })
    .mockResolvedValueOnce({ ...preview, actions: [], ciReleaseAlreadyCurrent: true });
  const plan = await launch();
  expect(plan, JSON.stringify(plan)).toMatchObject({ data: { status: 'needs_access', accessId: 'ci-release' } });
  expect(grant).toHaveBeenCalledWith(expect.objectContaining({ transferredFrom: from, repository: renamed, repositoryId: '725', authorization: { mode: 'preview' } }));
  expect(ctx.repos.environments.findById(env.id)?.platformBindings.githubTransfer).toBeDefined();
  const done = await launch();
  expect(done, JSON.stringify(done)).toMatchObject({ data: { status: 'ready', phase: 'ci-workflow' } });
  expect(ctx.repos.environments.findById(env.id)?.platformBindings.githubTransfer).toBeUndefined();
  expect(ctx.repos.environments.findById(env.id)?.platformBindings.engine).toMatchObject({ ci: { repository: renamed } });
  expect(readFileSync(path('bindings'), 'utf8')).not.toContain('githubTransfer');
  expect(moved.hint).toContain('stopAfter="ci-workflow"');
});

it.each(['matching', 'other environment', 'wrong release job', 'two foreign labels', 'two matching labels'])('compares immutable IDs and verifies each available billing label (%s)', async example => {
  const { env, platformBindings, inspect } = privateInstallation();
  const environmentLabel = ['other environment', 'two foreign labels'].includes(example) ? 'other-owner' : env.id;
  const labels = example.startsWith('two ') ? { 'hv-environment': environmentLabel } : {};
  const web = privateWeb('original-uid');
  const records = { ...platformBindings, services: { web: { ...platformBindings.services.web, environmentLabel } },
    engine: { ...platformBindings.engine, releaseJob: 'run-release', releaseJobIdentity: {
      environmentLabel, resourceUid: example === 'wrong release job' ? 'replaced' : 'release-uid' } } };
  ctx.repos.environments.replacePlatformBindingsIfUnchanged(env, records);
  publishedBindings = JSON.stringify({ version: 1, project: name, environments: { staging: { platformBindings: records } } });
  writeFileSync(path('bindings'), publishedBindings);
  inspect.mockImplementation(async request => ({ ok: true, present: true, value: request.project({ values: { root_module: {
    resources: [{ ...web, values: { ...web.values, labels } }, { address: 'google_cloud_run_v2_job.release_command', type: 'google_cloud_run_v2_job', mode: 'managed',
      values: { id: 'projects/shop-staging/locations/us-central1/jobs/run-release', uid: 'release-uid', labels } }],
  } } }) }));
  expect(await transfer()).toMatchObject({ ok: example === 'matching' || example === 'two matching labels' });
});

function unchanged() {
  expect(ctx.repos.projects.findById(projectId)?.gitRemoteUrl).toBe(oldRemote);
  expect(ctx.repos.connections.findByProviderAndScope('cloudrun', scoped(from))).toBeTruthy();
  for (const [environment, entry] of Object.entries(environments))
    expect(ctx.repos.environments.findByProjectAndName(projectId, environment)?.platformBindings).toEqual(entry.platformBindings);
  expect(spec()).toBe(publishedSpec);
}

it.each(['wrong ID', 'old name reused', 'reader only', 'edited settings', 'changed connection', 'new project', 'running apply', 'new origin'])(
  'refuses an approved move after %s', async change => {
    const confirmation = await review();
    switch (change) {
      case 'wrong ID': oldId++; break;
      case 'old name reused': github.full_name = from; break;
      case 'reader only': github.permissions.admin = false; break;
      case 'edited settings': writeFileSync(path('spec'), publishedSpec + '\n'); break;
      case 'changed connection': save('cloudrun', scoped(from)); break;
      case 'new project': ctx.repos.projects.create({ name: 'another', gitRemoteUrl: remote(to) }); break;
      case 'running apply': {
        const environmentId = environments.production.platformBindings.projectState.environment;
        const plan = ctx.repos.runs.create({ projectId, environmentId, type: 'plan' });
        const result = ctx.repos.runs.reserveApply({ projectId, environmentId, planRunId: plan.id, environmentName: 'production', specRevision: 1 });
        expect(result.reserved).toBe(true);
        break;
      }
      case 'new origin': git('remote', 'set-url', 'origin', remote('other/shop')); break;
    }
    expect(await transfer(confirmation)).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    if (change === 'edited settings') expect(spec()).toBe(publishedSpec + '\n');
    else unchanged();
  });

it('never overwrites another key and never widens a scope', async () => {
  const confirmation = await review();
  save('cloudrun', scoped(to));
  const before = ctx.repos.connections.findAll();
  expect(await transfer(confirmation)).toMatchObject({ ok: false, error: { message: expect.stringContaining('overwrite') } });
  expect(ctx.repos.connections.findAll()).toEqual(before);
  unchanged();
});

it('rejects a changed GitHub identity even when both names now resolve to that same new repository', async () => {
  const confirmation = await review();
  github.id = ++oldId;
  expect(await transfer(confirmation)).toMatchObject({ ok: false, error: { message: expect.stringContaining('release') } });
  unchanged();
});

it('rejects two matching GitHub responses that disagree with saved release history even at the first preview', async () => {
  github.id = ++oldId;
  expect(await transfer()).toMatchObject({ ok: false, error: { message: expect.stringContaining('release') } });
  unchanged();
});

it('rejects a saved deployment account belonging to a different Google project', async () => {
  save('cloudrun', scoped(from), 'some-other-project');
  expect(await transfer()).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
  unchanged();
});

it('accepts implicit placement only with matching recorded targets', async () => {
  const legacy = { ...previous, environments: { ...previous.environments, staging: {
    ...previous.environments.staging, hosting: { provider: 'cloudrun', managementState: 'project' },
  } } };
  publishedSpec = JSON.stringify(legacy);
  writeFileSync(path('spec'), publishedSpec);
  save('cloudrun', from, 'shop-staging');
  const approval = await review();
  expect(await transfer(approval)).toMatchObject({ ok: true });
});

it('rolls back both environment approvals, keys, project and journal on a failed settings write', async () => {
  const confirmation = await review();
  const files = await import('../../domain/spec/repo-spec-file.js');
  const failure = vi.spyOn(files, 'writeSpecDocument').mockImplementationOnce(() => { throw new Error('Synthetic disk failure'); });
  try {
    expect(await transfer(confirmation)).toMatchObject({ ok: false });
    expect(failure).toHaveBeenCalledOnce();
    unchanged();
    expect(await transfer(confirmation)).toMatchObject({ ok: true });
    expect(await transfer(confirmation)).toMatchObject({ ok: false });
  } finally { failure.mockRestore(); }
});

it('does not import another computer’s authorization and supports a separate verified checkout after publication', async () => {
  const confirmation = await review();
  expect(await transfer(confirmation)).toMatchObject({ ok: true });
  publishedSpec = spec();
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(join(root, 'teammate.sqlite')).migrate();
  save('github', to);
  const injected = structuredClone(bindings);
  Object.assign(injected.environments.staging.platformBindings, { githubTransfer: { repository: to, repositoryId: 725 } });
  writeFileSync(path('bindings'), JSON.stringify(injected));
  expect(await run()).toMatchObject({ ok: false });
  expect(ctx.repos.projects.findById(projectId)).toBeNull();
  writeFileSync(path('bindings'), JSON.stringify(bindings));
  expect(await run()).toMatchObject({ ok: false });
  expect(await transfer(confirmation)).toMatchObject({ ok: false });
  const own = await review();
  const imported = await transfer(own);
  expect(imported, JSON.stringify(imported)).toMatchObject({ ok: true, data: { changed: true, updateSettings: false, connections: [] } });
  expect(spec()).toBe(publishedSpec);
  expect(await run()).toMatchObject({ ok: true });
  expect(ctx.repos.environments.findByProjectId(projectId).map(e => e.id).sort()).toEqual(
    Object.values(environments).map(e => e.platformBindings.projectState.environment).sort());
});

it.each(['wrong project', 'wrong bucket'])('refuses a %s even when the published and local records agree', async change => {
  const snapshot = structuredClone(bindings);
  const before = snapshot.environments.production.platformBindings;
  if (change === 'wrong project') before.projectId = 'other-customer';
  else before.projectState.store.bucket = 'hv-state-' + '0'.repeat(24);
  const env = ctx.repos.environments.findById(before.projectState.environment);
  if (!env) throw new Error('Missing environment');
  expect(ctx.repos.environments.replacePlatformBindingsIfUnchanged(env, before)).toBe(true);
  writeFileSync(path('bindings'), JSON.stringify(snapshot));
  publishedBindings = JSON.stringify(snapshot);
  expect(await transfer()).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
  expect(ctx.repos.projects.findById(projectId)?.gitRemoteUrl).toBe(oldRemote);
});

it('rejects a conflicting destination account that would shadow the selected project after approval', async () => {
  const confirmation = await review();
  save('cloudrun', to + '#gcp:shop-staging', 'other-project');
  expect(await transfer(confirmation)).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
  unchanged();
});

it('distinguishes a remembered Google identity from a current session and withholds private identifiers', async () => {
  const result = await transfer();
  expect(result).toMatchObject({ ok: true, data: { googleLogin: { status: 'not_signed_in', accountSelected: true }, connections: [
    { provider: 'cloudrun', from: scoped(from), to: scoped(to) }, { provider: 'github', from, to },
  ] } });
  expect(JSON.stringify(result)).not.toMatch(/private-fixture|credentialsEncrypted|synthetic@|123456789012345678901/);
  unchanged();
});

it('requires the deployment key itself to prove a pinned Google project', async () => {
  ctx.repos.connections.upsertVerifiedBatch([{ provider: 'cloudrun', scope: scoped(from),
    credentialsEncrypted: ctx.secretStore.encryptObject({ projectId: 'shop-production', credentials: '{}' }) }]);
  expect(await transfer()).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
  unchanged();
});
