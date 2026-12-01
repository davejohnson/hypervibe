import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initializeDatabase, SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { GitHubAdapter } from '../../adapters/providers/github/github.adapter.js';
import { createCommandRegistry } from '../../application/commands.js';
import { createCommandContext } from '../../application/context.js';
import { toMcpToolResponse } from '../../interfaces/mcp/adapter.js';
import * as infrastructure from '../../application/infrastructure-engine.js';
import { mockManagedPublication } from '../../domain/services/__tests__/managed-publication.test-utils.js';
import { ConvergeExecutor, planRunDocumentSchema } from '../../domain/plan/converge.executor.js';

let directory: string;
let cwd: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'hypervibe-repository-plan-'));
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

it.each(['aws', 'cloudrun', 'azure'])('reviews and applies new %s app repository defaults through the registered commands', async provider => {
  const project = 'sample';
  const repo = 'acme/sample';
  const ctx = createCommandContext();
  const commands = createCommandRegistry(ctx);
  const github = ctx.repos.connections.create({ provider: 'github', scope: repo,
    credentialsEncrypted: ctx.secretStore.encryptObject({ apiToken: 'fixture-token' }) });
  ctx.repos.connections.updateStatus(github.id, 'verified');
  const mockFiles = new Map<string, string>();
  vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockImplementation(async (_owner, _repo, path) => mockFiles.get(path) ?? null);
  const readSecrets = vi.spyOn(GitHubAdapter.prototype, 'listRepositorySecrets');
  const planCloud = vi.spyOn(infrastructure, 'planInfrastructureEngine');
  const applyCloud = vi.spyOn(infrastructure, 'applyInfrastructureEngine');
  const { createPull } = mockManagedPublication(19);
  vi.spyOn(GitHubAdapter.prototype, 'verify').mockResolvedValue({ success: true });
  vi.spyOn(GitHubAdapter.prototype, 'getFile').mockResolvedValue(null);
  const proposals = new Map<string, string>();
  vi.spyOn(GitHubAdapter.prototype, 'createOrUpdateFile').mockImplementation(async (_owner, _repo, path, content, _message, branch) => {
    expect(branch).toBe('hypervibe/github-infrastructure');
    proposals.set(path, content);
    return { created: true, updated: false };
  });
  let deletesMergedBranches = false;
  vi.spyOn(GitHubAdapter.prototype, 'getRepository').mockImplementation(async () => ({
    default_branch: 'main', private: true, delete_branch_on_merge: deletesMergedBranches,
    security_and_analysis: { dependabot_security_updates: { status: 'enabled' } },
  }));
  vi.spyOn(GitHubAdapter.prototype, 'getVulnerabilityAlertsEnabled').mockResolvedValue(true);
  vi.spyOn(GitHubAdapter.prototype, 'listLabels').mockResolvedValue([]);
  const setCleanup = vi.spyOn(GitHubAdapter.prototype, 'enableMergedBranchCleanup').mockImplementation(async () => { deletesMergedBranches = true; });
  const enableScanning = vi.spyOn(GitHubAdapter.prototype, 'enableCodeScanningDefaultSetup');
  const environment = { hosting: { provider }, services: { web: {} } };
  const saved = await commands.execute('hv_spec', { project, spec: {
    project, gitRemoteUrl: 'https://github.com/acme/sample.git',
    secrets: { UNRELATED_TOKEN: { principal: 'github:owner', githubActions: { repository: true } } },
    environments: { staging: environment, production: environment },
  } });
  expect(saved, JSON.stringify(saved.error)).toMatchObject({ ok: true });

  const plan = () => commands.execute('hv_plan', { project, scope: 'repository' });
  const first = await plan();
  expect(first, JSON.stringify(first.error)).toMatchObject({ ok: true, data: { environment: 'repository', scope: 'repository', blocked: [] } });
  const text = toMcpToolResponse(first, 'hv_plan').content[0]!.text;
  expect(text).toMatch(/pull request[^\n]*acme\/sample/i);
  expect(text).toMatch(/files[^\n]+merg(?:e|es|ed)/i);
  expect(text).toContain('.github/workflows/hyperteam-backlog.yml · Create the declared file');
  expect(saved.hint).toContain('hv_plan scope="repository"');
  const planId = (first.data as { planId: string }).planId;
  const reviewed = new ConvergeExecutor().loadPlan(planId);
  if ('error' in reviewed) throw new Error(reviewed.error);
  expect(reviewed.document.scope).toBe('repository');
  expect(reviewed.document.actions.map(a => a.resource.kind)).toEqual(['repo']);
  const publication = reviewed.document.actions[0]!;
  expect(publication).toMatchObject({ resource: { name: repo, provider: 'github' }, requiresConfirm: true });
  const desired = publication.metadata!.desiredFiles as { path: string; content: string }[];
  expect(desired.map(file => file.path)).toEqual(expect.arrayContaining([
    '.github/workflows/hypervibe-dependabot-patches.yml', '.github/workflows/hyperteam-backlog.yml',
    '.github/hyperteam/backlog-review.mjs', '.github/dependabot.yml',
  ]));

  const wrongEnvironment = await commands.execute('hv_plan', { project, scope: 'repository', env: 'staging' });
  expect(wrongEnvironment).toMatchObject({ ok: false, error: { message: expect.stringContaining('repository') } });
  const wrongInput = await commands.execute('hv_plan', { project, scope: 'repository', secretRefs: { UNRELATED_TOKEN: 'env:SECRET' } });
  expect(wrongInput).toMatchObject({ ok: false });

  const publicationResult = await commands.execute('hv_apply', { project, planId, confirmActions: [publication.id] });
  expect(publicationResult, JSON.stringify(publicationResult)).toMatchObject({ ok: true, data: { applied: false,
    receipts: [expect.objectContaining({ status: 'pending' })] } });
  expect(createPull).toHaveBeenCalledOnce();
  expect(setCleanup).not.toHaveBeenCalled();
  expect(proposals).toEqual(new Map(desired.map(file => [file.path, file.content])));
  // The owner merges the pending PR. Only the next saved plan may change native settings.
  for (const [path, content] of proposals) mockFiles.set(path, content);
  const next = await plan();
  expect(next).toMatchObject({ ok: true, data: { actions: [expect.objectContaining({ id: 'repo:github-branch-cleanup' })] } });
  const applied = await commands.execute('hv_apply', { project, planId: (next.data as { planId: string }).planId });
  expect(applied, JSON.stringify(applied)).toMatchObject({ ok: true, data: { applied: true, environment: 'repository' } });
  expect(setCleanup).toHaveBeenCalledExactlyOnceWith('acme', 'sample');
  expect(await plan()).toMatchObject({ ok: true, data: { pendingActionCount: 0 } });
  expect(enableScanning).not.toHaveBeenCalled();
  expect(readSecrets).not.toHaveBeenCalled();
  expect(planCloud).not.toHaveBeenCalled();
  expect(applyCloud).not.toHaveBeenCalled();

  expect(planRunDocumentSchema.safeParse({ ...reviewed.document, overrides: { services: ['web'] } }).success).toBe(false);
  expect(planRunDocumentSchema.safeParse({ ...reviewed.document, actions: [{ ...publication,
    resource: { kind: 'service', name: 'web', provider } }] }).success).toBe(false);
});

it('requests only the missing GitHub connection for a cloud repository review', async () => {
  const ctx = createCommandContext();
  const commands = createCommandRegistry(ctx);
  const project = 'no-connections';
  expect(await commands.execute('hv_spec', { project, spec: {
    project, gitRemoteUrl: 'https://github.com/acme/no-connections.git',
    environments: { production: { hosting: { provider: 'aws' }, services: { web: {} } } },
  } })).toMatchObject({ ok: true });
  const plan = await commands.execute('hv_plan', { project, scope: 'repository' });
  expect(plan).toMatchObject({ ok: true, data: { verified: false, blocked: [
    expect.objectContaining({ provider: 'github', scope: 'acme/no-connections' }),
  ] }, next: ['hv_connections', 'hv_plan'] });
  expect(await commands.execute('hv_apply', { project, planId: (plan.data as { planId: string }).planId }))
    .toMatchObject({ ok: false });
});
