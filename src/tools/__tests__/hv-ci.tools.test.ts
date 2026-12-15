import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { expectActionableConnectionSetup, parseToolEnvelope } from './tool-result.js';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createMcpCommandRegistrar } from '../../interfaces/mcp/adapter.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import '../../adapters/providers/railway/railway.adapter.js';
import '../../adapters/providers/gcp/cloudrun.adapter.js';
import { ProjectRepository } from '../../adapters/db/repositories/project.repository.js';
import { ConnectionRepository } from '../../adapters/db/repositories/connection.repository.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import { GitHubAdapter } from '../../adapters/providers/github/github.adapter.js';
import '../../application/devops-providers.js';
import { createToolContext } from '../../application/context.js';
import { registerHvCiTools } from '../hv-ci.tools.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import { environmentDeploymentContractHash } from '../../domain/services/deployment-contract.service.js';
import * as credentialActivation from '../../adapters/providers/github/github-credential-activation.js';

let tempDir: string;

beforeEach(() => {
  SqliteAdapter.resetInstance();
  tempDir = mkdtempSync(path.join(tmpdir(), 'hypervibe-hv-ci-'));
  SqliteAdapter.getInstance(path.join(tempDir, 'test.db')).migrate();

  const github = new ConnectionRepository().create({
    provider: 'github',
    credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'gh-token' }),
  });
  new ConnectionRepository().updateStatus(github.id, 'verified');
});

afterEach(() => {
  vi.restoreAllMocks();
  SqliteAdapter.resetInstance();
  rmSync(tempDir, { recursive: true, force: true });
});

function seedProject(policies?: Record<string, unknown>) {
  return new ProjectRepository().create({
    name: 'billforge',
    defaultPlatform: 'railway',
    gitRemoteUrl: 'https://github.com/davejohnson/billforge',
    ...(policies ? { policies } : {}),
  });
}

async function makeClient() {
  const server = new McpServer({ name: 'hv-ci-test', version: '1.0.0' });
  registerHvCiTools(createMcpCommandRegistrar(server), createToolContext());
  const client = new Client({ name: 'hv-ci-test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    async call(name: string, args: Record<string, unknown> = {}) {
      const result = await client.callTool({ name, arguments: args });
      return parseToolEnvelope(result) as Record<string, any>;
    },
    async close() {
      await client.close();
      await server.close();
    },
  };
}

describe('hv_ci_status', () => {
  const run = { id: 42, path: '.github/workflows/live.yml', status: 'in_progress', conclusion: null, head_sha: 'abc',
    head_branch: 'main', event: 'workflow_dispatch', run_attempt: 2,
    repository: { full_name: 'davejohnson/billforge' }, head_repository: { full_name: 'davejohnson/billforge' } };
  const job = { id: 17, run_id: 42, run_attempt: 2, head_sha: 'abc', name: 'deploy', status: 'in_progress',
    conclusion: null, started_at: '2026-01-01T00:00:00Z', completed_at: null,
    steps: [{ name: 'Prepare', status: 'completed', conclusion: 'success' }, { name: 'Upload', status: 'in_progress', conclusion: null }] };
  const progress = { project: 'billforge', include: ['progress'], runId: '42' };

  it('follows one run and attempt, shows only active steps and stops at a rerun', async () => {
    seedProject();
    const read = vi.spyOn(GitHubAdapter.prototype, 'getWorkflowRun').mockResolvedValue(run);
    const jobs = vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRunAttemptJobs').mockResolvedValue({ total_count: 1, jobs: [job] });
    const t = await makeClient();
    const first = await t.call('hv_ci_status', progress);
    expect(first).toMatchObject({ ok: true, data: { repository: 'davejohnson/billforge', runId: '42', attempt: '2',
      phase: 'running', sha: 'abc', jobs: [{ name: 'deploy', step: 'Upload' }],
      suggestedCall: { command: 'hv_ci_status', input: { ...progress, attempt: '2', waitSeconds: 25 } } } });
    expect(JSON.stringify(first)).not.toContain('Prepare');
    expect(jobs).toHaveBeenCalledExactlyOnceWith('davejohnson', 'billforge', 42, 2);
    read.mockResolvedValue({ ...run, run_attempt: 3, status: 'completed', conclusion: 'success' });
    const next = await t.call('hv_ci_status', { ...first.data.suggestedCall.input, waitSeconds: 0 });
    expect(next).toMatchObject({ ok: false, error: { message: expect.stringMatching(/attempt/i) } });
    expect(jobs).toHaveBeenCalledTimes(1);
    await t.close();
  });

  it('reports failure with a targeted log lookup and never infers success from job count', async () => {
    seedProject();
    const read = vi.spyOn(GitHubAdapter.prototype, 'getWorkflowRun').mockResolvedValue({ ...run, status: 'completed', conclusion: 'failure' });
    const jobs = vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRunAttemptJobs').mockResolvedValue({ total_count: 1, jobs: [
      { ...job, status: 'completed', conclusion: 'failure', steps: [{ name: 'Upload', status: 'completed', conclusion: 'failure' }] },
    ] });
    const t = await makeClient();
    const failed = await t.call('hv_ci_status', progress);
    expect(failed.data).toMatchObject({ phase: 'failed', jobs: [{ name: 'deploy', step: 'Upload' }],
      suggestedCall: { input: { include: ['logs'], runId: '42', jobId: '17' } } });
    read.mockResolvedValue({ ...run, status: 'completed', conclusion: null });
    jobs.mockResolvedValue({ total_count: 0, jobs: [] });
    const unclear = await t.call('hv_ci_status', progress);
    expect(unclear.data.phase).toBe('unknown');
    expect(unclear.data.suggestedCall).toBeUndefined();
    await t.close();
  });

  it('keeps a failed job visible in a busy run and flags incomplete provider coverage', async () => {
    seedProject();
    vi.spyOn(GitHubAdapter.prototype, 'getWorkflowRun').mockResolvedValue(run);
    vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRunAttemptJobs').mockResolvedValue({
      total_count: 101, jobs: [...Array.from({ length: 99 }, (_, i) => ({ ...job, id: i + 1 })),
        { ...job, id: 100, name: 'Build', status: 'completed', conclusion: 'failure', steps: [] }],
    });
    const t = await makeClient();
    const current = await t.call('hv_ci_status', progress);
    expect(current.data.jobs).toHaveLength(5);
    expect(current.data.jobs[0]).toMatchObject({ id: '100', phase: 'failed' });
    expect(current.data).toMatchObject({ phase: 'running', totalJobs: 101, additionalJobs: 95 });
    expect(current.warnings).toContainEqual(expect.stringMatching(/incomplete/i));
    await t.close();
  });

  it('refuses ambiguous selectors and mismatched job evidence', async () => {
    seedProject();
    const read = vi.spyOn(GitHubAdapter.prototype, 'getWorkflowRun').mockResolvedValue(run);
    vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRunAttemptJobs').mockResolvedValue({ total_count: 1, jobs: [{ ...job, run_id: 41 }] });
    const t = await makeClient();
    for (const input of [{ include: ['progress'] }, { ...progress, include: ['progress', 'logs'] },
      { ...progress, definition: 'other.yml' }, { include: ['jobs'], runId: '42', waitSeconds: 2 }]) {
      expect(await t.call('hv_ci_status', { project: 'billforge', ...input })).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    }
    expect(read).not.toHaveBeenCalled();
    expect(await t.call('hv_ci_status', progress)).toMatchObject({ ok: false, error: { message: expect.stringMatching(/job/i) } });
    await t.close();
  });

  it('returns project-scoped setup for every CI command when GitHub is missing', async () => {
    seedProject();
    const connections = new ConnectionRepository();
    for (const connection of connections.findAllByProvider('github')) connections.delete(connection.id);
    const t = await makeClient();

    const results = await Promise.all([
      t.call('hv_ci_status', { project: 'billforge' }),
      t.call('hv_ci_trigger', { project: 'billforge', workflow: 'deploy.yml' }),
    ]);
    for (const result of results) {
      expect(result.error.code).toBe('MISSING_CONNECTION');
      expectActionableConnectionSetup(result.error.details.connectionSetup, {
        provider: 'github',
        project: 'billforge',
        scope: 'davejohnson/billforge',
      });
      // GitHub is a sign-in to run, not a page to open.
      expect(result.agentInstruction.message).toContain('browser sign-in');
      expect(result.agentInstruction.message).not.toContain('offer to open');
    }
    await t.close();
  });

  it.each(['legacy', 'canonical'])('warns about a missing cross-repository checkout secret in %s CI status and clears it on the next read', async mode => {
    const project = seedProject();
    if (mode === 'canonical') {
      new SpecStore().replace(project, {
        version: 1, project: project.name,
        devops: {
          code: { provider: 'github', scope: 'davejohnson/billforge', repository: {
            state: 'present', management: 'external', visibility: 'private', defaultBranch: 'main',
          } },
          ci: { provider: 'github-actions', runner: { mode: 'provider-hosted' } },
          canonicalEnvironment: 'production',
        },
        environments: { production: { hosting: { provider: 'railway' }, services: { web: {} } } },
      });
    }
    const file = '.github/workflows/contracts.yml';
    let workflow = [
      'on: { schedule: [{ cron: "17 13 * * *" }] }',
      'jobs:', '  compare:', '    runs-on: ubuntu-latest', '    steps:',
      '      - uses: actions/checkout@v6',
      '      - uses: actions/checkout@v6', '        with:',
      '          repository: example/client', '          token: ${{ secrets.CLIENT_READ || github.token }}',
    ].join('\n');
    const requests: string[] = [];
    let workflows: { path: unknown }[] = [{ path: file }];
    let inventory = Response.json({ total_count: 0, secrets: [] });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      requests.push(init?.method + ' ' + url.pathname);
      if (url.pathname === '/repos/davejohnson/billforge') return Response.json({ id: 123, full_name: 'davejohnson/billforge', default_branch: 'main' });
      if (url.pathname.endsWith('/actions/workflows')) return Response.json({
        total_count: 1, workflows: workflows.map(item => ({ id: 7, name: 'Contracts', path: item.path, state: 'active' })),
      });
      if (url.pathname.endsWith('/contents/' + file)) return Response.json({ sha: 'a'.repeat(40), content: Buffer.from(workflow).toString('base64') });
      if (url.pathname.endsWith('/actions/secrets')) return inventory.clone();
      return Response.json({}, { status: 404 });
    });
    const t = await makeClient();
    try {
      const status = () => t.call('hv_ci_status', { project: project.name });
      const result = await status();
      expect(result.ok).toBe(true);
      expect(result.warnings).toEqual([expect.stringMatching(/contracts\.yml.*example\/client.*CLIENT_READ.*repository secrets.*read-only/i)]);
      expect(result.agentInstruction?.message).toContain('Never use browser automation');
      expect(result.data.workflowAccess).toEqual([{ workflow: file, target: 'example/client', secretName: 'CLIENT_READ' }]);
      expect(JSON.stringify(result)).not.toMatch(/settings\/tokens|personal-access-tokens|workflow-access\?/);
      workflow = workflow.replace('example/client', 'davejohnson/client');
      const eligible = await status();
      const review = 'https://hypervibe.dev/app/workflow-access?source=davejohnson%2Fbillforge&target=davejohnson%2Fclient&workflow=contracts.yml';
      expect(eligible.data.workflowAccess).toEqual([{
        workflow: file, target: 'davejohnson/client', secretName: 'CLIENT_READ', recommendedSetupUrl: review,
      }]);
      expect(eligible.warnings[0]).toContain(review);
      expect(eligible.agentInstruction.message).toContain('recommendedSetupUrl');
      expect(eligible.agentInstruction.message).toContain('both repositories are private');
      expect(eligible.agentInstruction.message).toContain('Never use browser automation');
      inventory = Response.json({ message: 'private-provider-error' }, { status: 403 });
      const unknown = await status();
      expect(unknown.data.workflowAccess).toBeUndefined();
      expect(unknown.warnings).toEqual([expect.stringMatching(/could not verify.*CLIENT_READ/i)]);
      expect(JSON.stringify(unknown)).not.toContain('private-provider-error');
      const date = '2026-01-01T00:00:00Z';
      inventory = Response.json({ total_count: 1, secrets: [{ name: 'client_read', created_at: date, updated_at: date }] });
      const resolved = await status();
      expect(resolved.warnings).toBeUndefined();
      expect(resolved.data.workflowAccess).toBeUndefined();
      expect(resolved.agentInstruction).toBeUndefined();
      expect(requests.every(request => request.startsWith('GET /repos/davejohnson/billforge'))).toBe(true);
      expect(requests.filter(request => request.endsWith('/actions/secrets'))).toHaveLength(4);
      workflows = [];
      expect((await status()).warnings).toEqual([expect.stringMatching(/incomplete/i)]);
      workflows = [{ path: 123 }];
      const partial = await status();
      expect(partial.data[mode === 'canonical' ? 'definitions' : 'workflows']).toMatchObject([{ name: 'Contracts' }]);
      expect(partial.warnings).toEqual([expect.stringMatching(/paths could not be checked/)]);
    } finally {
      await t.close();
    }
  });

  it('returns the requested sections', async () => {
    seedProject();
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue('jobs: {}');
    vi.spyOn(GitHubAdapter.prototype, 'listWorkflows').mockResolvedValue({
      total_count: 1,
      workflows: [{ id: 7, name: 'Tests', path: '.github/workflows/test.yml', state: 'active', created_at: '2026-01-01' } as any],
    });
    vi.spyOn(GitHubAdapter.prototype, 'getBranchProtection').mockResolvedValue(null);
    const t = await makeClient();

    const res = await t.call('hv_ci_status', { project: 'billforge', include: ['workflows', 'branch-protection'] });
    expect(res.ok).toBe(true);
    expect(res.data.workflows).toEqual([{ id: 7, name: 'Tests', path: '.github/workflows/test.yml', state: 'active' }]);
    expect(res.data.branchProtection).toEqual({ branch: 'main', protected: false });
    await t.close();
  });

  it('warns when harmless selectors do not apply to the requested status sections', async () => {
    seedProject();
    vi.spyOn(GitHubAdapter.prototype, 'listWorkflows').mockResolvedValue({ total_count: 0, workflows: [] });
    const t = await makeClient();

    const res = await t.call('hv_ci_status', {
      project: 'billforge',
      include: ['workflows'],
      runId: '123',
      logLines: 25,
    });

    expect(res.ok).toBe(true);
    expect(res.warnings).toEqual([
      'Ignored options for hv_ci_status include=["workflows"]: runId, logLines. The requested read still completed.',
    ]);
    await t.close();
  });

  it('rejects conflicting definition aliases before reading CI', async () => {
    seedProject();
    const t = await makeClient();
    const res = await t.call('hv_ci_status', {
      project: 'billforge',
      include: ['runs'],
      definition: 'deploy.yml',
      workflow: 'other.yml',
    });

    expect(res.ok).toBe(false);
    expect(res.error.code).toBe('VALIDATION');
    expect(res.error.message).toContain('different CI definitions');
    await t.close();
  });

  it('reports release artifact provenance without downloading contents', async () => {
    seedProject();
    vi.spyOn(GitHubAdapter.prototype, 'listArtifacts').mockResolvedValue({
      total_count: 1,
      artifacts: [{
        id: 9,
        name: `hypervibe-ios-release-production-${'a'.repeat(40)}`,
        expired: false,
        created_at: '2026-07-01T00:00:00Z',
        updated_at: '2026-07-01T00:00:00Z',
        workflow_run: {
          id: 7,
          repository_id: 1,
          head_repository_id: 1,
          head_branch: 'main',
          head_sha: 'b'.repeat(40),
        },
      }],
    });
    const t = await makeClient();

    const res = await t.call('hv_ci_status', { project: 'billforge', include: ['artifacts'] });

    expect(res.ok).toBe(true);
    expect(res.data.artifacts).toEqual([{
      id: 9,
      name: `hypervibe-ios-release-production-${'a'.repeat(40)}`,
      expired: false,
      createdAt: '2026-07-01T00:00:00Z',
      workflowRun: { id: 7, headSha: 'b'.repeat(40), headBranch: 'main' },
    }]);
    await t.close();
  });

  it('honors runId when filtering legacy GitHub artifacts', async () => {
    seedProject();
    const listArtifacts = vi.spyOn(GitHubAdapter.prototype, 'listArtifacts');
    const listWorkflowRunArtifacts = vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRunArtifacts').mockResolvedValue({
      total_count: 1,
      artifacts: [{
        id: 8,
        name: 'artifact-8',
        expired: false,
        created_at: '2026-07-01T00:00:00Z',
        updated_at: '2026-07-01T00:00:00Z',
        workflow_run: {
          id: 8,
          repository_id: 1,
          head_repository_id: 1,
          head_branch: 'main',
          head_sha: 'b'.repeat(40),
        },
      }],
    });
    const t = await makeClient();

    const res = await t.call('hv_ci_status', {
      project: 'billforge',
      include: ['artifacts'],
      runId: '8',
    });

    expect(res.ok).toBe(true);
    expect(res.data.artifacts).toHaveLength(1);
    expect(res.data.artifacts[0].id).toBe(8);
    expect(listWorkflowRunArtifacts).toHaveBeenCalledWith('davejohnson', 'billforge', '8');
    expect(listArtifacts).not.toHaveBeenCalled();
    await t.close();
  });

  it('does not replace an unknown explicit jobId with another job', async () => {
    seedProject();
    vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRunJobs').mockResolvedValue({
      total_count: 1,
      jobs: [{
        id: 99,
        run_id: 123,
        name: 'deploy',
        status: 'completed',
        conclusion: 'failure',
        started_at: '2026-06-26T20:16:30Z',
        completed_at: '2026-06-26T20:17:00Z',
        html_url: 'https://github.com/davejohnson/billforge/actions/runs/123/job/99',
        steps: [],
      }],
    });
    const getLogs = vi.spyOn(GitHubAdapter.prototype, 'getWorkflowJobLogs');
    const t = await makeClient();

    const res = await t.call('hv_ci_status', {
      project: 'billforge',
      include: ['logs'],
      runId: '123',
      jobId: '404',
    });

    expect(res.ok).toBe(false);
    expect(res.error).toMatchObject({
      code: 'NOT_FOUND',
      details: { available: ['99'] },
    });
    expect(getLogs).not.toHaveBeenCalled();
    await t.close();
  });

  it('uses a verified fallback GitHub connection when an exact scoped connection is unverified', async () => {
    seedProject();
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue('jobs: {}');
    const connectionRepo = new ConnectionRepository();
    connectionRepo.create({
      provider: 'github',
      scope: 'davejohnson/billforge',
      credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'bad-scoped-token' }),
    });
    vi.spyOn(GitHubAdapter.prototype, 'listWorkflows').mockResolvedValue({
      total_count: 1,
      workflows: [{ id: 7, name: 'Tests', path: '.github/workflows/test.yml', state: 'active', created_at: '2026-01-01' } as any],
    });
    const t = await makeClient();

    const res = await t.call('hv_ci_status', { project: 'billforge', include: ['workflows'] });

    expect(res.ok).toBe(true);
    expect(res.data.workflows).toEqual([{ id: 7, name: 'Tests', path: '.github/workflows/test.yml', state: 'active' }]);
    await t.close();
  });

  it('requires workflow when runs are requested', async () => {
    seedProject();
    const t = await makeClient();
    const res = await t.call('hv_ci_status', { project: 'billforge', include: ['runs'] });
    expect(res.ok).toBe(false);
    expect(res.error.code).toBe('VALIDATION');
    await t.close();
  });

  it('returns GitHub Actions jobs and steps for a workflow run', async () => {
    seedProject();
    const listJobs = vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRunJobs').mockResolvedValue({
      total_count: 1,
      jobs: [{
        id: 99,
        run_id: 123,
        name: 'deploy',
        status: 'completed',
        conclusion: 'failure',
        started_at: '2026-06-26T20:16:10Z',
        completed_at: '2026-06-26T20:17:10Z',
        html_url: 'https://github.com/davejohnson/billforge/actions/runs/123/job/99',
        steps: [{
          number: 4,
          name: 'Deploy image',
          status: 'completed',
          conclusion: 'failure',
          started_at: '2026-06-26T20:16:40Z',
          completed_at: '2026-06-26T20:17:00Z',
        }],
      }],
    });
    const t = await makeClient();

    const res = await t.call('hv_ci_status', { project: 'billforge', include: ['jobs'], runId: '123' });

    expect(res.ok).toBe(true);
    expect(listJobs).toHaveBeenCalledWith('davejohnson', 'billforge', 123, { per_page: 100 });
    expect(res.data.jobs).toEqual([{
      id: 99,
      name: 'deploy',
      status: 'completed',
      conclusion: 'failure',
      startedAt: '2026-06-26T20:16:10Z',
      completedAt: '2026-06-26T20:17:10Z',
      url: 'https://github.com/davejohnson/billforge/actions/runs/123/job/99',
      steps: [{
        number: 4,
        name: 'Deploy image',
        status: 'completed',
        conclusion: 'failure',
        startedAt: '2026-06-26T20:16:40Z',
        completedAt: '2026-06-26T20:17:00Z',
      }],
    }]);
    await t.close();
  });

  it('returns bounded log tails for failed GitHub Actions jobs', async () => {
    seedProject();
    vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRunJobs').mockResolvedValue({
      total_count: 2,
      jobs: [
        {
          id: 98,
          run_id: 123,
          name: 'test',
          status: 'completed',
          conclusion: 'success',
          started_at: '2026-06-26T20:16:00Z',
          completed_at: '2026-06-26T20:16:30Z',
          html_url: 'https://github.com/davejohnson/billforge/actions/runs/123/job/98',
          steps: [],
        },
        {
          id: 99,
          run_id: 123,
          name: 'deploy',
          status: 'completed',
          conclusion: 'failure',
          started_at: '2026-06-26T20:16:30Z',
          completed_at: '2026-06-26T20:17:00Z',
          html_url: 'https://github.com/davejohnson/billforge/actions/runs/123/job/99',
          steps: [],
        },
      ],
    });
    const logs = vi.spyOn(GitHubAdapter.prototype, 'getWorkflowJobLogs').mockResolvedValue('line one\nline two\nline three');
    const t = await makeClient();

    const res = await t.call('hv_ci_status', { project: 'billforge', include: ['logs'], runId: 123, logLines: 2 });

    expect(res.ok).toBe(true);
    expect(logs).toHaveBeenCalledTimes(1);
    expect(logs).toHaveBeenCalledWith('davejohnson', 'billforge', 99);
    expect(res.data.logs).toEqual([{
      jobId: 99,
      name: 'deploy',
      status: 'completed',
      conclusion: 'failure',
      text: 'line two\nline three',
      lineCount: 3,
      returnedLines: 2,
      truncated: true,
    }]);
    await t.close();
  });

  it('diagnoses GHCR image pull permission failures from GitHub Actions logs', async () => {
    const project = seedProject();
    vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRunJobs').mockResolvedValue({
      total_count: 1,
      jobs: [{
        id: 99,
        run_id: 123,
        name: 'deploy',
        status: 'completed',
        conclusion: 'failure',
        started_at: '2026-06-26T20:16:30Z',
        completed_at: '2026-06-26T20:17:00Z',
        html_url: 'https://github.com/davejohnson/billforge/actions/runs/123/job/99',
        steps: [],
      }],
    });
    vi.spyOn(GitHubAdapter.prototype, 'getWorkflowJobLogs').mockResolvedValue([
      'Run docker buildx imagetools inspect "ghcr.io/***/apreskeys.com:dde84d02" >/dev/null',
      'ERROR: unexpected status from HEAD request to https://ghcr.io/v2/***/apreskeys.com/manifests/dde84d02: 403 Forbidden',
      'Error: Process completed with exit code 1.',
    ].join('\n'));
    const t = await makeClient();

    // A log line alone must not make the agent ask for a key the project cannot use.
    const unconfigured = await t.call('hv_ci_status', { project: 'billforge', include: ['logs'], runId: 123 });
    expect(unconfigured.data.diagnostics[0].code).toBe('GHCR_IMAGE_PULL_FORBIDDEN');
    expect(JSON.stringify(unconfigured)).not.toMatch(/settings\/tokens|packageReadToken/);
    new SpecStore().replace(project, {
      version: 1, project: project.name, gitRemoteUrl: project.gitRemoteUrl,
      environments: { site: { hosting: { provider: 'railway' }, services: { web: {} },
        deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' } } },
    });
    const res = await t.call('hv_ci_status', { project: 'billforge', include: ['logs'], runId: 123 });

    expect(res.ok).toBe(true);
    expect(res.data.diagnostics).toContainEqual(expect.objectContaining({
      code: 'GHCR_IMAGE_PULL_FORBIDDEN',
      jobId: 99,
      jobName: 'deploy',
    }));
    expect(res.data.diagnostics[0].summary).toContain('Railway will show no new deploy attempt');
    expect(res.data.diagnostics[0].next).toContainEqual(expect.stringContaining(res.data.diagnostics[0].connectionSetup.recommendedSetupUrl));
    expect(res.data.diagnostics[0].next).toContainEqual(expect.stringContaining('action="connect" role="packageReadToken"'));
    expect(res.data.diagnostics[0].connectionSetup?.recommendedSetupUrl).toContain('https://github.com/settings/tokens/new?');
    const link = new URL(res.data.diagnostics[0].connectionSetup.recommendedSetupUrl);
    expect(link.searchParams.get('scopes')).toBe('read:packages');
    expect(link.searchParams.get('description')).toBe('billforge: HYPERVIBE_GITHUB_PACKAGES_TOKEN (read:packages)');
    expect(res.agentInstruction?.message).toContain('Never use browser automation');
    const other = await t.call('hv_ci_status', { project: 'billforge', repo: 'example/other', include: ['logs'], runId: 123 });
    expect(other.data.diagnostics[0].code).toBe('GHCR_IMAGE_PULL_FORBIDDEN');
    expect(JSON.stringify(other)).not.toMatch(/settings\/tokens|packageReadToken/);
    new ConnectionRepository().upsertVerifiedBatch([{ provider: 'github', scope: 'davejohnson/*',
      credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'verified-owner' }) }]);
    const scoped = await t.call('hv_ci_status', { project: 'billforge', include: ['logs'], runId: 123 });
    expect(scoped.data.diagnostics[0].connectionSetup.credentialExample)
      .toBe('hv_connections project="billforge" provider="github" scope="davejohnson/*" action="connect" role="packageReadToken"');
    await t.close();
  });

  it('diagnoses old Railway deploy workflow GraphQL polling failures', async () => {
    seedProject();
    vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRunJobs').mockResolvedValue({
      total_count: 1,
      jobs: [{
        id: 99,
        run_id: 123,
        name: 'deploy',
        status: 'completed',
        conclusion: 'failure',
        started_at: '2026-07-04T18:16:30Z',
        completed_at: '2026-07-04T18:17:00Z',
        html_url: 'https://github.com/davejohnson/billforge/actions/runs/123/job/99',
        steps: [],
      }],
    });
    vi.spyOn(GitHubAdapter.prototype, 'getWorkflowJobLogs').mockResolvedValue([
      'Node 20 is being deprecated. This workflow is running with Node 24 by default.',
      'Run actions/github-script@v7',
      'Error: Railway API 400: {"errors":[{"message":"Problem processing request","traceId":"7784396596033792361"}]}',
      'at async waitForDeployment (eval at callAsyncFunction, <anonymous>:83:18)',
    ].join('\n'));
    const t = await makeClient();

    const res = await t.call('hv_ci_status', { project: 'billforge', include: ['logs'], runId: 123 });

    expect(res.ok).toBe(true);
    expect(res.data.diagnostics).toContainEqual(expect.objectContaining({
      code: 'GITHUB_SCRIPT_NODE20_DEPRECATED',
      jobId: 99,
      jobName: 'deploy',
    }));
    expect(res.data.diagnostics).toContainEqual(expect.objectContaining({
      code: 'RAILWAY_DEPLOY_POLLING_GRAPHQL_400',
      jobId: 99,
      jobName: 'deploy',
    }));
    const railwayDiagnostic = res.data.diagnostics.find((entry: { code: string }) => entry.code === 'RAILWAY_DEPLOY_POLLING_GRAPHQL_400');
    expect(railwayDiagnostic.summary).toContain('serviceInstanceDeployV2');
    expect(railwayDiagnostic.next).toContainEqual(expect.stringContaining('hv_plan + hv_apply'));
    await t.close();
  });

  it('diagnoses Railway missing service instances from deploy workflow logs', async () => {
    seedProject();
    vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRunJobs').mockResolvedValue({
      total_count: 1,
      jobs: [{
        id: 101,
        run_id: 456,
        name: 'deploy',
        status: 'completed',
        conclusion: 'failure',
        started_at: '2026-07-04T18:16:30Z',
        completed_at: '2026-07-04T18:17:00Z',
        html_url: 'https://github.com/davejohnson/billforge/actions/runs/456/job/101',
        steps: [],
      }],
    });
    vi.spyOn(GitHubAdapter.prototype, 'getWorkflowJobLogs').mockResolvedValue([
      '##[error]Unhandled error: Error: Railway GraphQL error during DeployServiceImage variables={"serviceId":"svc-web","environmentId":"env-staging"}: Service Instance not found',
      '##[error]Railway service svc-web has no service instance in environment env-staging. Re-run Hypervibe hv_plan/hv_apply.',
    ].join('\n'));
    const t = await makeClient();

    const res = await t.call('hv_ci_status', { project: 'billforge', include: ['logs'], runId: 456 });

    expect(res.ok).toBe(true);
    expect(res.data.diagnostics).toContainEqual(expect.objectContaining({
      code: 'RAILWAY_SERVICE_INSTANCE_MISSING',
      jobId: 101,
      jobName: 'deploy',
    }));
    const diagnostic = res.data.diagnostics.find((entry: { code: string }) => entry.code === 'RAILWAY_SERVICE_INSTANCE_MISSING');
    expect(diagnostic.summary).toContain('no service instance');
    expect(diagnostic.next).toContainEqual(expect.stringContaining('hv_plan'));
    await t.close();
  });

  it('does not mistake generated script text for a missing service instance', async () => {
    seedProject();
    vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRunJobs').mockResolvedValue({
      total_count: 1,
      jobs: [{
        id: 102,
        run_id: 457,
        name: 'deploy',
        status: 'completed',
        conclusion: 'failure',
        started_at: '2026-07-04T18:16:30Z',
        completed_at: '2026-07-04T18:17:00Z',
        html_url: 'https://github.com/davejohnson/billforge/actions/runs/457/job/102',
        steps: [],
      }],
    });
    vi.spyOn(GitHubAdapter.prototype, 'getWorkflowJobLogs').mockResolvedValue([
      'script: |',
      "  throw new Error('Railway service ' + serviceId",
      "    + ' has no service instance in environment ' + environmentId);",
      '##[error]Unhandled error: Error: Railway API 503 during DeploymentStatus: upstream connection termination',
    ].join('\n'));
    const t = await makeClient();

    const res = await t.call('hv_ci_status', { project: 'billforge', include: ['logs'], runId: 457 });

    expect(res.ok).toBe(true);
    expect(res.data.diagnostics).not.toContainEqual(expect.objectContaining({
      code: 'RAILWAY_SERVICE_INSTANCE_MISSING',
    }));
    expect(res.data.diagnostics).toContainEqual(expect.objectContaining({
      code: 'RAILWAY_API_TRANSIENT_FAILURE',
      jobId: 102,
      jobName: 'deploy',
    }));
    await t.close();
  });
});

describe('hv_ci_trigger', () => {
  it('uses the shared credential preparation and evidence hooks for legacy GitHub commands', async () => {
    const project = seedProject();
    new SpecStore().replace(project, { version: 1, project: project.name, environments: { production: { hosting: { provider: 'railway' }, services: { web: {} } } } });
    const prepared = { credential_operations: JSON.stringify({ web: { operationId: 'op', serviceId: 'service' } }) };
    const prepare = vi.spyOn(credentialActivation, 'prepareGitHubCredentialRollout').mockResolvedValue(prepared);
    const observe = vi.spyOn(credentialActivation, 'observeGitHubCredentialRollout').mockResolvedValue([{ service: 'web', operationId: 'op', deploymentIds: ['new'] }]);
    const trigger = vi.spyOn(GitHubAdapter.prototype, 'triggerWorkflow').mockResolvedValue();
    vi.spyOn(GitHubAdapter.prototype, 'listWorkflowRunArtifacts').mockResolvedValue({ total_count: 0, artifacts: [] });
    const t = await makeClient();
    const dispatched = await t.call('hv_ci_trigger', { project: project.name, definition: 'deploy.yml', ref: 'main' });
    expect(dispatched.ok).toBe(true); expect(prepare).toHaveBeenCalled();
    expect(trigger).toHaveBeenCalledWith('davejohnson', 'billforge', 'deploy.yml', 'main', prepared);
    const status = await t.call('hv_ci_status', { project: project.name, include: ['artifacts'], runId: '20' });
    expect(observe).toHaveBeenCalled(); expect(status.data.credentialActivation).toEqual([{ service: 'web', operationId: 'op', deploymentIds: ['new'] }]);
    await t.close();
  });

  it('dispatches a workflow run on the observed repository default branch', async () => {
    seedProject();
    vi.spyOn(GitHubAdapter.prototype, 'getRepository').mockResolvedValue({ default_branch: 'trunk' });
    const trigger = vi.spyOn(GitHubAdapter.prototype, 'triggerWorkflow').mockResolvedValue();
    const t = await makeClient();

    const res = await t.call('hv_ci_trigger', { project: 'billforge', workflow: 'deploy.yml', inputs: { version: '1.2.3' } });
    expect(res.ok).toBe(true);
    expect(res.data).toMatchObject({ repository: 'davejohnson/billforge', workflow: 'deploy.yml', ref: 'trunk' });
    expect(res.next).toContain('hv_ci_status');
    expect(trigger).toHaveBeenCalledWith('davejohnson', 'billforge', 'deploy.yml', 'trunk', { version: '1.2.3' });
    await t.close();
  });

  it('does not silently ignore an exact SHA on a legacy GitHub dispatch', async () => {
    seedProject();
    const trigger = vi.spyOn(GitHubAdapter.prototype, 'triggerWorkflow').mockResolvedValue();
    const t = await makeClient();

    const res = await t.call('hv_ci_trigger', {
      project: 'billforge',
      definition: 'deploy.yml',
      sha: 'a'.repeat(40),
    });

    expect(res.ok).toBe(false);
    expect(res.error.code).toBe('UNSUPPORTED');
    expect(trigger).not.toHaveBeenCalled();
    await t.close();
  });

  it('fails with VALIDATION when no GitHub repo can be derived', async () => {
    new ProjectRepository().create({ name: 'no-remote-app' });
    const t = await makeClient();
    const res = await t.call('hv_ci_trigger', { project: 'no-remote-app', workflow: 'deploy.yml' });
    expect(res.ok).toBe(false);
    expect(res.error.code).toBe('VALIDATION');
    await t.close();
  });

  it('blocks hv_ci_trigger before dispatch when HYPERVIBE_APPLIED_SPEC_HASH does not match the target ref spec', async () => {
    const project = seedProject();
    const specDoc = {
      version: 1 as const,
      project: project.name,
      gitRemoteUrl: project.gitRemoteUrl!,
      environments: {
        production: {
          hosting: { provider: 'railway' },
          services: { web: { startCommand: 'npm start' } },
          deploy: { strategy: 'branch' as const, trigger: 'ci' as const, branch: 'main' },
        },
      },
    };
    new SpecStore().replace(project, specDoc);
    const desiredHash = environmentDeploymentContractHash(specDoc, 'production');
    const staleHash = 'a'.repeat(64);
    vi.spyOn(GitHubAdapter.prototype, 'getEnvironmentVariable').mockResolvedValue({
      name: 'HYPERVIBE_APPLIED_SPEC_HASH',
      value: staleHash,
    });
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockImplementation(async (_owner, _repo, filePath) => {
      if (filePath === '.hypervibe/spec.json') return JSON.stringify(specDoc);
      return 'env:\n  HYPERVIBE_APPLIED_SPEC_HASH: ${{ vars.HYPERVIBE_APPLIED_SPEC_HASH }}\n';
    });
    const trigger = vi.spyOn(GitHubAdapter.prototype, 'triggerWorkflow').mockResolvedValue();

    const t = await makeClient();
    const res = await t.call('hv_ci_trigger', {
      project: project.name,
      definition: '.github/workflows/deploy-railway-production.yml',
      ref: 'main',
    });

    expect(res.ok).toBe(false);
    expect(res.error.code).toBe('VALIDATION');
    expect(res.error.message).toContain('production');
    expect(res.error.details).toMatchObject({
      environment: 'production',
      appliedHash: staleHash,
      desiredHash,
    });
    expect(res.hint).toContain('hv_plan');
    expect(res.hint).toContain('hv_apply');
    expect(res.next).toEqual(['hv_plan', 'hv_apply', 'hv_ci_trigger']);
    expect(res.resolutions).toMatchObject({
      kind: 'policy',
      options: [
        expect.objectContaining({ command: `hv_plan project=${JSON.stringify(project.name)} env="production"` }),
        expect.objectContaining({ command: `hv_rollback project=${JSON.stringify(project.name)} env="production"` }),
      ],
    });
    expect(trigger).not.toHaveBeenCalled();
    await t.close();
  });

  it('does not block a pre-gate workflow without HYPERVIBE_APPLIED_SPEC_HASH, blocks missing hash on gated workflows, and honors commit_sha', async () => {
    const project = seedProject();
    const specDoc = {
      version: 1 as const,
      project: project.name,
      gitRemoteUrl: project.gitRemoteUrl!,
      environments: {
        production: {
          hosting: { provider: 'railway' },
          services: { web: { startCommand: 'npm start' } },
          deploy: { strategy: 'branch' as const, trigger: 'ci' as const, branch: 'main' },
        },
      },
    };
    new SpecStore().replace(project, specDoc);
    const getVar = vi.spyOn(GitHubAdapter.prototype, 'getEnvironmentVariable').mockResolvedValue({
      name: 'HYPERVIBE_APPLIED_SPEC_HASH',
      value: 'a'.repeat(64),
    });
    const getFile = vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockImplementation(async (_owner, _repo, filePath) => {
      if (filePath === '.hypervibe/spec.json') return JSON.stringify(specDoc);
      return 'name: Legacy Deploy\non: workflow_dispatch\n';
    });
    const trigger = vi.spyOn(GitHubAdapter.prototype, 'triggerWorkflow').mockResolvedValue();

    const t = await makeClient();
    // 1. Pre-gate workflow without HYPERVIBE_APPLIED_SPEC_HASH must not be falsely refused even when a hash variable exists.
    const legacyRes = await t.call('hv_ci_trigger', {
      project: project.name,
      definition: '.github/workflows/deploy-railway-production.yml',
      ref: 'release/v1',
    });
    expect(legacyRes.ok).toBe(true);
    expect(trigger).toHaveBeenCalledTimes(1);

    // 2. Missing HYPERVIBE_APPLIED_SPEC_HASH on a gated workflow blocks and reads .hypervibe/spec.json from inputs.commit_sha.
    const commitSha = 'f'.repeat(40);
    getVar.mockResolvedValue(null);
    getFile.mockImplementation(async (_owner, _repo, filePath) => {
      if (filePath === '.hypervibe/spec.json') return JSON.stringify(specDoc);
      return 'env:\n  HYPERVIBE_APPLIED_SPEC_HASH: ${{ vars.HYPERVIBE_APPLIED_SPEC_HASH }}\n';
    });
    const missingRes = await t.call('hv_ci_trigger', {
      project: project.name,
      definition: '.github/workflows/deploy-railway-production.yml',
      ref: 'main',
      inputs: { commit_sha: commitSha },
    });
    expect(missingRes.ok).toBe(false);
    expect(missingRes.error.code).toBe('VALIDATION');
    expect(missingRes.error.details).toMatchObject({
      environment: 'production',
      targetRef: commitSha,
      appliedHash: null,
    });
    expect(getFile).toHaveBeenCalledWith('davejohnson', 'billforge', '.hypervibe/spec.json', commitSha);
    expect(trigger).toHaveBeenCalledTimes(1);
    await t.close();
  });

  it('allows hv_ci_trigger when rollback=true even if HYPERVIBE_APPLIED_SPEC_HASH differs, and when hashes match', async () => {
    const project = seedProject();
    const specDoc = {
      version: 1 as const,
      project: project.name,
      gitRemoteUrl: project.gitRemoteUrl!,
      environments: {
        production: {
          hosting: { provider: 'railway' },
          services: { web: { startCommand: 'npm start' } },
          deploy: { strategy: 'branch' as const, trigger: 'ci' as const, branch: 'main' },
        },
      },
    };
    new SpecStore().replace(project, specDoc);
    const desiredHash = environmentDeploymentContractHash(specDoc, 'production');
    const getVar = vi.spyOn(GitHubAdapter.prototype, 'getEnvironmentVariable').mockResolvedValue({
      name: 'HYPERVIBE_APPLIED_SPEC_HASH',
      value: 'a'.repeat(64),
    });
    vi.spyOn(GitHubAdapter.prototype, 'getFileContent').mockResolvedValue(JSON.stringify(specDoc));
    const trigger = vi.spyOn(GitHubAdapter.prototype, 'triggerWorkflow').mockResolvedValue();

    const t = await makeClient();
    const rollbackRes = await t.call('hv_ci_trigger', {
      project: project.name,
      definition: '.github/workflows/deploy-railway-production.yml',
      ref: 'main',
      inputs: { rollback: 'true', commit_sha: 'b'.repeat(40) },
    });
    expect(rollbackRes.ok).toBe(true);
    expect(trigger).toHaveBeenCalledTimes(1);

    getVar.mockResolvedValue({ name: 'HYPERVIBE_APPLIED_SPEC_HASH', value: desiredHash });
    const matchRes = await t.call('hv_ci_trigger', {
      project: project.name,
      definition: '.github/workflows/deploy-railway-production.yml',
      ref: 'main',
    });
    expect(matchRes.ok).toBe(true);
    expect(trigger).toHaveBeenCalledTimes(2);

    getVar.mockRejectedValue(new Error('GitHub variable read rate limited'));
    const failOpenRes = await t.call('hv_ci_trigger', {
      project: project.name,
      definition: '.github/workflows/deploy-railway-production.yml',
      ref: 'main',
    });
    expect(failOpenRes.ok).toBe(true);
    expect(trigger).toHaveBeenCalledTimes(3);
    await t.close();
  });
});

