import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { SqliteAdapter, initializeDatabase } from '../../adapters/db/sqlite.adapter.js';
import { LocalReviewCatalog } from '../../adapters/storage/local-review-catalog.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import * as productionGit from '../../application/production-git.js';
import { GitHubAdapter } from '../../adapters/providers/github/github.adapter.js';
import { createCommandContext } from '../../application/context.js';
import { createCommandRegistry } from '../../application/commands.js';
import { planRunDocumentSchema } from '../../domain/plan/converge.executor.js';
import { PlanService } from '../../domain/plan/plan.service.js';
import { mockManagedPublication } from '../../domain/services/__tests__/managed-publication.test-utils.js';

const path = '.github/workflows/deploy-railway-staging.yml';
const push = '  push:\n    branches: [main]\n';
// Captured from an older installed release, through its first deploy step. The dispatch inputs
// and jobs deliberately differ from the current renderer. No repository-specific IDs are needed.
const installed = readFileSync(new URL('./fixtures/legacy-managed-ci-push.yml', import.meta.url), 'utf8');
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
let directory: string;
let cwd: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'hv-ci-pause-'));
  cwd = process.cwd();
  process.chdir(directory);
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  SqliteAdapter.resetInstance();
  initializeDatabase(join(directory, 'hypervibe.db'));
});
afterEach(() => {
  process.chdir(cwd);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  SqliteAdapter.resetInstance();
  rmSync(directory, { recursive: true, force: true });
});

async function fixture(options: { content?: string; accepted?: string; autoDeploy?: boolean; omitBranch?: boolean } = {}) {
  const ctx = createCommandContext();
  const commands = createCommandRegistry(ctx);
  const scope = 'owner/sample';
  const input = { project: 'sample', env: 'staging', scope: 'pause-autodeploy' };
  const github = ctx.repos.connections.create({ provider: 'github', scope,
    credentialsEncrypted: ctx.secretStore.encryptObject({ apiToken: 'test-token' }) });
  ctx.repos.connections.updateStatus(github.id, 'verified');
  const publication = mockManagedPublication(19);
  const repository = { id: 42, full_name: scope, owner: { id: 13 }, default_branch: 'main' };
  vi.mocked(GitHubAdapter.prototype.getRepository).mockResolvedValue(repository);
  vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({ success: true });
  const live = { content: options.content ?? installed, publishedSpec: '' };
  vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockImplementation(async (_owner, _repo, requested, ref) => {
    expect(ref).toMatch(/^[a-f0-9]{40}$/);
    return requested === path ? live.content : requested === '.hypervibe/spec.json' ? live.publishedSpec : null;
  });
  const observe = vi.spyOn(PlanService.prototype, 'observeEnvironment');
  const secrets = vi.spyOn(GitHubAdapter.prototype, 'listEnvironmentSecrets');
  const dispatch = vi.spyOn(GitHubAdapter.prototype, 'triggerWorkflow');
  const spec = { project: input.project, gitRemoteUrl: 'https://github.com/' + scope,
    github: {enabled: true, canonicalEnvironment: 'repository'}, environments: { staging: {
      production: false, hosting: { provider: 'railway' }, services: { web: {} },
      maintenance: { enabled: true, mode: 'application' },
      deploy: { strategy: 'branch', ...(options.omitBranch ? {} : { branch: 'main' }), trigger: 'ci', autoDeploy: options.autoDeploy ?? false },
    } } };
  const saved = await commands.execute('hv_spec', { project: input.project, spec });
  expect(saved, JSON.stringify(saved.error)).toMatchObject({ok:true});
  const project = ctx.repos.projects.findByName(input.project)!;
  live.publishedSpec = JSON.stringify(new ProjectSpecRepository().findLatest(project.id)!.document);
  const receipt = { contentHash: sha256(options.accepted ?? installed), inputHash: 'b'.repeat(64), managedPaths: [path] };
  const environment = ctx.repos.environments.create({projectId: project.id, name: input.env,
    platformBindings: {provider:'railway', ci:{ deployBranch:{[path]:receipt}}, repositoryVariableOwnership: {}}});
  const plan = () => commands.execute('hv_plan', input);
  const apply = (planId:string) => commands.execute('hv_apply', {project:input.project, planId, useBrowserApproval:true});
  function approve(planId:string) {
    const catalog = new LocalReviewCatalog(directory);
    catalog.approve(planId, catalog.get(planId)!.approval!.digest);
  }
  return { plan, apply, approve, publication, live, observe, secrets, dispatch, ctx, environment, receipt, repository };
}

it('publishes only the push removal on browser approval while the source is paused, then reports convergence', async () => {
  const f = await fixture();
  const plan = await f.plan();
  expect(plan, JSON.stringify(plan.error)).toMatchObject({ok:true, data:{scope:'pause-autodeploy', environment:'staging',
    actions:[{type:'update',resource:{kind:'ci',provider:'github'}}]}});
  const {planId} = plan.data as {planId:string};
  expect((await f.apply(planId)).ok).toBe(false);
  expect(f.publication.write).not.toHaveBeenCalled();
  f.approve(planId);
  const applied = await f.apply(planId);
  expect(applied, JSON.stringify(applied)).toMatchObject({ok:true,data:{applied:false,receipts:[{status:'pending'}]}});
  const paused = installed.replace(push, '');
  expect(f.publication.write).toHaveBeenCalledWith('owner','sample','a'.repeat(40),expect.any(String),[{path,content:paused}]);
  expect(applied.hint).toContain('scope="pause-autodeploy"');
  const nextId = ((await f.plan()).data as {planId:string}).planId;
  f.approve(nextId);
  const retry = await f.apply(nextId);
  expect(retry, JSON.stringify(retry)).toMatchObject({ ok: true, data: { applied: false, receipts: [{ status: 'pending' }] } });
  expect(f.publication.write).toHaveBeenCalledTimes(1);
  expect(f.publication.createPull).toHaveBeenCalledTimes(1);
  f.live.content = paused;
  const settled = await f.plan();
  expect(settled).toMatchObject({ok:true,data:{actions:[],confirmActions:[],workflowUrl:'https://github.com/owner/sample/blob/' + 'a'.repeat(40) + '/' + path}});
  const noopId = (settled.data as {planId:string}).planId;
  const applyNoop = () => createCommandRegistry(f.ctx).execute('hv_apply', {project: 'sample', planId: noopId});
  expect(await applyNoop()).toMatchObject({ok:true,data:{applied:true}});
  f.live.content += '# changed after the noop review\n';
  expect((await applyNoop()).ok).toBe(false);
  expect(f.observe).not.toHaveBeenCalled();
  expect(f.secrets).not.toHaveBeenCalled();
  expect(f.dispatch).not.toHaveBeenCalled();
});

it.each([
  ['unreviewed job content', installed + '# owner edit', installed],
  ['an unowned manual-only file', installed.replace(push, '') + '# owner edit', installed],
  ['extra release event', installed.replace('  workflow_dispatch:', '  workflow_run: {}\n  workflow_dispatch:')],
  ['a second branch', installed.replace('[main]', '[main, feature]')],
  ['a filtered push', installed.replace('    branches:', '    paths: [src/**]\n    branches:')],
  ['missing dispatch', installed.replace('  workflow_dispatch:', '  workflow_call:')],
])('rejects %s before proposing a change', async (_label, content, accepted?: string) => {
  const f = await fixture({content, accepted: accepted ?? content});
  expect((await f.plan()).ok).toBe(false);
  expect(f.publication.write).not.toHaveBeenCalled();
});

it('requires published manual deployment intent', async () => {
  const f = await fixture({autoDeploy:true});
  expect((await f.plan()).ok).toBe(false);
  expect(f.publication.write).not.toHaveBeenCalled();
});

it.each(['workflow', 'owner', 'repository', 'branch', 'accepted inputs', 'companion', 'second owner', 'another local receipt', 'published spec'])(
  'rechecks the %s before any approved write', async change => {
    const f = await fixture();
    const plan = await f.plan();
    expect(plan.ok).toBe(true);
    const {planId} = plan.data as {planId:string};
    f.approve(planId);
    if (change === 'published spec') f.live.publishedSpec = f.live.publishedSpec.replace('"autoDeploy":false', '"autoDeploy":true');
    if (change === 'workflow') f.live.content += '# owner edit';
    if (change === 'owner') f.repository.owner.id += 1;
    if (change === 'repository') f.repository.id += 1;
    if (change === 'branch') f.repository.default_branch = 'release';
    if (change === 'accepted inputs') f.receipt.inputHash = 'e'.repeat(64);
    if (change === 'companion') f.receipt.managedPaths.push('.github/workflows/another.yml');
    if (change === 'accepted inputs' || change === 'companion') {
      f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { ci: {deployBranch:{[path]:f.receipt}} });
    }
    if (change === 'another local receipt') {
      f.ctx.repos.environments.updatePlatformBindings(f.environment.id, {ci: {deployBranch: {
        [path]: f.receipt, other: {...f.receipt, managedPaths:['other', path]},
      }}});
    }
    if (change === 'second owner') f.ctx.repos.environments.create({ projectId:f.environment.projectId, name:'other',
      platformBindings:{ ci:{deployBranch:{[path]:f.receipt}} } });
    const applied = await f.apply(planId);
    expect(applied.data).not.toMatchObject({applied:true});
    expect(f.publication.write).not.toHaveBeenCalled();
    expect(f.publication.createPull).not.toHaveBeenCalled();
  });

it('rejects additional actions, inputs and altered confirmation authority in a saved pause', async () => {
  const f = await fixture();
  const plan = await f.plan();
  const data = f.ctx.repos.runs.findById((plan.data as {planId:string}).planId)!.plan as Record<string, unknown>;
  const action = (data.actions as Record<string,unknown>[])[0]!;
  expect(planRunDocumentSchema.safeParse(data).success).toBe(true);
  for (const patch of [{actions:[action, action]}, {overrides:{services:['web']}}, {scope:'full'},
    {actions:[{...action,requiresConfirm:false}]}, {reviewConfirmActions:[]}]) {
    expect(planRunDocumentSchema.safeParse({...data,...patch}).success).toBe(false);
  }
});

it('leaves checkout edits and unrelated exported bindings unadopted on a rejected apply', async () => {
  const f = await fixture();
  const preview = await f.plan();
  const planId = (preview.data as {planId:string}).planId;
  const specs = new ProjectSpecRepository();
  const saved = specs.findLatest(f.environment.projectId)!;
  const original = projectSpecSchema.parse(saved.document);
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
  vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
  vi.spyOn(productionGit, 'readPublishedSetup').mockResolvedValue({defaultBranch:'main', defaultCommit:'a'.repeat(40), spec:original});
  execFileSync('git', ['init','-q','-b','main']);
  execFileSync('git', ['remote','add','origin','https://github.com/owner/sample']);
  mkdirSync('.hypervibe', {recursive:true});
  writeFileSync('.hypervibe/spec.json', JSON.stringify({...original, environments:{...original.environments,
    staging:{...original.environments.staging, deploy:{...original.environments.staging.deploy,autoDeploy:true}}}}));
  expect((await f.apply(planId)).ok).toBe(false);
  expect(specs.findLatest(f.environment.projectId)?.revision).toBe(saved.revision);
  writeFileSync('.hypervibe/spec.json', JSON.stringify(original));
  writeFileSync('.hypervibe/bindings.json', JSON.stringify({version:1, project:'sample',
    environments:{unrelated:{platformBindings:{provider:'railway',projectId:'other-project'}}}}));
  expect((await f.apply(planId)).ok).toBe(false);
  expect(f.ctx.repos.environments.findByProjectAndName(f.environment.projectId,'unrelated')).toBeNull();
  expect(f.publication.write).not.toHaveBeenCalled();
});

it('uses the release contract default when a legacy spec omits its branch', async () => {
  const trunk = installed.replace('[main]', '[trunk]');
  const f = await fixture({content:trunk, accepted:trunk, omitBranch:true});
  f.repository.default_branch = 'trunk';
  const result = await f.plan();
  expect(result).toMatchObject({ok:false,error:{message:expect.stringContaining('default deployment branch')}});
});

it('rejects a repository transfer between apply readback and branch publication', async () => {
  const f = await fixture();
  const {planId} = (await f.plan()).data as {planId:string};
  f.approve(planId);
  vi.mocked(GitHubAdapter.prototype.getRepository).mockResolvedValueOnce(f.repository)
    .mockResolvedValue({...f.repository, owner:{id:89}});
  const result = await f.apply(planId);
  expect(result).toMatchObject({data:{applied:false,receipts:[{status:'blocked'}]}});
  expect(f.publication.write).not.toHaveBeenCalled();
});

it('preserves an open workflow proposal whose head changed independently', async () => {
  const f = await fixture();
  const initial = (await f.plan()).data as {planId:string};
  f.approve(initial.planId);
  await f.apply(initial.planId);
  f.publication.pulls[0]!.head.sha = 'c'.repeat(40);
  const next = (await f.plan()).data as {planId:string};
  f.approve(next.planId);
  expect(await f.apply(next.planId)).toMatchObject({data:{applied:false,receipts:[{status:'blocked'}]}});
  expect(f.publication.write).toHaveBeenCalledTimes(1);
  expect(f.publication.createPull).toHaveBeenCalledTimes(1);
});

it.each(['open', 'interrupted'] as const)('rejects an %s proposal after its base leaves the default branch', async state => {
  const f = await fixture();
  const initial = (await f.plan()).data as {planId:string};
  f.approve(initial.planId);
  await f.apply(initial.planId);
  if (state === 'interrupted') f.publication.pulls.splice(0);
  const rewound = 'c'.repeat(40);
  f.publication.refs.set('heads/main', rewound);
  const ancestry = vi.spyOn(GitHubAdapter.prototype, 'compareCommits').mockResolvedValue({
    status:'behind', ahead_by:0, behind_by:1,
  });
  const next = (await f.plan()).data as {planId:string};
  f.approve(next.planId);
  const result = await f.apply(next.planId);
  expect(result).toMatchObject({data:{applied:false,receipts:[{status:'blocked'}]}});
  expect(ancestry).toHaveBeenCalledWith('owner','sample','a'.repeat(40),rewound);
  expect(f.publication.write).toHaveBeenCalledTimes(1);
  expect(f.publication.createPull).toHaveBeenCalledTimes(1);
});

it('reuses the reviewed pull request after the default branch advances normally', async () => {
  const f = await fixture();
  const initial = (await f.plan()).data as {planId:string};
  f.approve(initial.planId);
  await f.apply(initial.planId);
  const previous = 'a'.repeat(40);
  const later = 'd'.repeat(40);
  f.publication.refs.set('heads/main', later);
  const comparison = {status:'ahead' as const, ahead_by:1, behind_by:0, base_commit:{sha:previous}, merge_base_commit:{sha:previous}};
  vi.spyOn(GitHubAdapter.prototype, 'compareCommits').mockResolvedValue(comparison);
  const next = (await f.plan()).data as {planId:string};
  f.approve(next.planId);
  expect(await f.apply(next.planId)).toMatchObject({data:{applied:false,receipts:[{status:'pending'}]}});
  expect(f.publication.createPull).toHaveBeenCalledTimes(1);
});
