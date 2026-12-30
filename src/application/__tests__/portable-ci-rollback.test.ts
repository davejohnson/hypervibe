import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getDb, initializeDatabase, SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { releaseWorkflowRecord } from '../../domain/spec/release-workflow-record.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import { runWithWorkspaceDirectories } from '../../lib/workspace-context.js';
import { registerHvDeployTools } from '../../tools/hv-deploy.tools.js';
import { cloudEngineFor } from '../cloud-engines.js';
import { CommandRegistry } from '../commands.js';
import { createCommandContext } from '../context.js';
import * as publishedGit from '../production-git.js';
import { serveReleaseArtifact } from './engine-ci-rollback.fixture.js';

const archived = new URL('./fixtures/production-workflows-v0.1.52/', import.meta.url);
const originalWorkflow = readFileSync(new URL('engine.yml', archived), 'utf8');
const olderWorkflow = originalWorkflow.replace('timeout-minutes: 45', 'timeout-minutes: 30');
let directory: string;

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-team-rollback-'));
  SqliteAdapter.resetInstance();
  initializeDatabase(path.join(directory, 'device.db'));
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '');
  vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
});
afterEach(() => {
  SqliteAdapter.resetInstance();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

function gitAt(root: string, ...args: string[]) {
  return execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
}

async function checkout() {
  const { receipt, bindings, spec: rawSpec } = JSON.parse(readFileSync(new URL('engine-run.json', archived), 'utf8'));
  const historicalBindings = structuredClone(bindings);
  const spec = projectSpecSchema.parse(rawSpec);
  const root = path.join(directory, 'checkout');
  const file = path.join(root, '.hypervibe/bindings.json');
  const writeBindings = () => writeFileSync(file, JSON.stringify(bindings, null, 2) + '\n');
  const git = (...args: string[]) => gitAt(root, ...args);
  mkdirSync(path.dirname(file), { recursive: true });
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', spec.gitRemoteUrl!);
  writeFileSync(path.join(root, '.hypervibe/spec.json'), JSON.stringify(spec));
  writeBindings();
  git('add', '.'); git('commit', '-qm', 'Applied production environment');
  const ctx = createCommandContext();
  const commands = new CommandRegistry(ctx);
  registerHvDeployTools(commands, ctx);
  const environment = await runWithWorkspaceDirectories([root], async () => {
    const project = ctx.resolveProjectOrThrow({ project: spec.project });
    new SpecStore().get(project);
    return ctx.resolveEnvironmentOrThrow(project, 'production');
  });
  const command = (action: 'execute' | 'preview') => runWithWorkspaceDirectories([root], () =>
    commands.execute('hv_rollback', { project: spec.project, env: 'production', toSha: receipt.revision, action, confirm: true }));
  const serve = (workflow: string) => {
    const head = git('rev-parse', 'HEAD');
    const publishedBindings = JSON.parse(git('show', head + ':.hypervibe/bindings.json'));
    vi.spyOn(publishedGit, 'readPublishedSetup').mockResolvedValue({ defaultBranch: 'main', defaultCommit: head, spec });
    return serveReleaseArtifact({ workflow, receipt, spec: rawSpec, repository: receipt.repository, environment: receipt.environment, sha: receipt.revision,
      bindings: historicalBindings, head: { sha: head, bindings: publishedBindings } });
  };
  return { root, git, ctx, receipt, spec, environment, bindings, writeBindings, command, serve };
}

it('previews an older release after pulling its published workflow record without changing the teammate’s database or checkout', async () => {
  const f = await checkout();
  const target = f.bindings.environments.production.platformBindings;
  Object.assign(target, releaseWorkflowRecord(target, olderWorkflow));
  const publisher = path.join(directory, 'publisher');
  gitAt(directory, 'clone', '-q', f.root, publisher);
  writeFileSync(path.join(publisher, '.hypervibe/bindings.json'), JSON.stringify(f.bindings, null, 2) + '\n');
  gitAt(publisher, 'commit', '-qam', 'Publish older workflow record');
  f.git('pull', '-q', '--ff-only', publisher, 'main');
  f.serve(olderWorkflow);
  const changes = () => getDb().prepare('SELECT total_changes() AS n').get();
  const before = changes();
  const result = await f.command('preview');
  expect(result.data, JSON.stringify(result)).toMatchObject({ sourceRunId: f.receipt.runId, mode: 'preview',
    workloads: [{ resource: f.receipt.results[0].serviceId, image: f.receipt.results[0].imageUri }] });
  expect(changes()).toEqual(before);
  expect(f.git('status', '--porcelain')).toBe('');

  target.engineCi.services.web.serviceId += '-another';
  f.writeBindings(); f.git('commit', '-qam', 'Replace a workload identity');
  expect(await f.command('preview')).toMatchObject({ ok: false, error: { message: expect.stringMatching(/bindings differ/) } });
});

it('checks the published production rollback without importing an unrelated checkout environment', async () => {
  const f = await checkout();
  f.bindings.environments.preview = { platformBindings: { provider: 'aws', environmentId: 'us-east-2' } };
  f.writeBindings();
  f.git('commit', '-qam', 'Publish independent preview');
  f.serve(originalWorkflow);
  const prepare = vi.spyOn(cloudEngineFor(f.spec, 'production')!, 'prepareRollback').mockResolvedValue({ blocked: 'Provider check reached' });
  const preview = await f.command('preview');
  expect.soft(preview, JSON.stringify(preview.error)).toMatchObject({ ok: true, data: { sourceRunId: f.receipt.runId } });
  const execute = await f.command('execute');
  expect(execute.error?.message).toContain('Provider check reached');
  expect(prepare).toHaveBeenCalledOnce();
  expect(f.ctx.repos.environments.findByProjectAndName(f.environment.projectId, 'preview')).toBeNull();
  expect(f.git('status', '--porcelain')).toBe('');
});

it('can roll back with an unpublished local workflow record while refusing to use that record as approval', async () => {
  const f = await checkout();
  const record = releaseWorkflowRecord({}, olderWorkflow)!;
  await runWithWorkspaceDirectories([f.root], async () => { f.ctx.repos.environments.updatePlatformBindings(f.environment.id, record); });
  expect(f.git('status', '--porcelain')).toBe('M .hypervibe/bindings.json');
  f.serve(olderWorkflow);
  expect(await f.command('preview')).toMatchObject({ ok: false, error: { message: expect.stringContaining('Select another successful release') } });
  expect(await f.command('execute')).toMatchObject({ ok: false, error: { message: expect.stringContaining('Select another successful release') } });

  f.serve(originalWorkflow);
  const prepare = vi.spyOn(cloudEngineFor(f.spec, 'production')!, 'prepareRollback').mockResolvedValue({ blocked: 'Provider check reached' });
  const result = await f.command('execute');
  expect(result.error?.message, JSON.stringify(result)).toContain('Provider check reached');
  expect(prepare).toHaveBeenCalledWith(f.ctx, expect.objectContaining({ candidate: expect.objectContaining({ sourceRunId: f.receipt.runId }) }));
});
