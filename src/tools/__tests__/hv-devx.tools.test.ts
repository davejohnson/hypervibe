import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseToolEnvelope } from './tool-result.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createMcpCommandRegistrar } from '../../interfaces/mcp/adapter.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { getDb, SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import * as legacyApply from '../../adapters/db/legacy-apply-owner.js';
import { runPlanReportPath } from '../../adapters/storage/plan-report-files.js';
import { engineStatePaths } from '../../adapters/engine/opentofu/workspace.js';
import { ProjectRepository } from '../../adapters/db/repositories/project.repository.js';
import { EnvironmentRepository } from '../../adapters/db/repositories/environment.repository.js';
import { RunRepository } from '../../adapters/db/repositories/run.repository.js';
import { AuditRepository } from '../../adapters/db/repositories/audit.repository.js';
import { createToolContext } from '../../application/context.js';
import { registerHvDevxTools } from '../hv-devx.tools.js';
import { CommandRegistry } from '../../application/commands.js';
import { runCli } from '../../interfaces/cli/run.js';
import { formatCommandResult } from '../../application/presentation.js';

let tempDir: string;

beforeEach(() => {
  SqliteAdapter.resetInstance();
  tempDir = mkdtempSync(path.join(tmpdir(), 'hypervibe-hv-devx-'));
  SqliteAdapter.getInstance(path.join(tempDir, 'test.db')).migrate();
});

afterEach(() => {
  vi.restoreAllMocks();
  SqliteAdapter.resetInstance();
  rmSync(tempDir, { recursive: true, force: true });
});

async function makeClient() {
  const server = new McpServer({ name: 'hv-devx-test', version: '1.0.0' });
  registerHvDevxTools(createMcpCommandRegistrar(server), createToolContext());
  const client = new Client({ name: 'hv-devx-test-client', version: '1.0.0' });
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

async function seedRuns() {
  const project = new ProjectRepository().create({ name: 'devx-app' });
  const environment = new EnvironmentRepository().create({ projectId: project.id, name: 'staging' });
  const runRepo = new RunRepository();
  const older = runRepo.create({ projectId: project.id, environmentId: environment.id, type: 'deploy', plan: { step: 'one' } });
  runRepo.updateStatus(older.id, 'succeeded');
  // created_at has millisecond precision; ensure a strict ordering between the two runs.
  await new Promise((resolve) => setTimeout(resolve, 5));
  const newer = runRepo.create({ projectId: project.id, environmentId: environment.id, type: 'deploy', plan: { step: 'two' } });
  runRepo.updateStatus(newer.id, 'failed', 'boom');
  return { project, environment, older, newer };
}

describe('hv_runs', () => {
  it('reports a successful apply only for the exact resources of each saved action', async () => {
    const { project, environment } = await seedRuns();
    const runs = new RunRepository();
    const scope = { projectId: project.id, environmentId: environment.id };
    const engineSegment = 'opentofu:fixture';
    const action = (id: string, addresses: string[]) => ({
      id, type: 'update', metadata: { engineSegment: { id: engineSegment, engine: 'opentofu', planDigest: 'fixture', addresses } },
    });
    const plan = runs.create({ ...scope, type: 'plan', plan: { actions: [action('web', ['a', 'b']), action('worker', ['c'])] } });
    runs.updateStatus(plan.id, 'succeeded');
    const reserved = runs.reserveApply({ ...scope, planRunId: plan.id, environmentName: environment.name, specRevision: 1 });
    if (!reserved.reserved) throw new Error('Expected an apply');
    const runId = reserved.run.id;
    const receipt = (step: string, outcomes: Record<string, string>) => ({
      step, status: 'success', timestamp: new Date().toISOString(), result: { engineSegment, outcomes },
    });
    const web = receipt('web', { b: 'succeeded', a: 'succeeded' });
    const worker = receipt('worker', { c: 'succeeded' });
    const bare = { step: 'web', status: 'skipped', timestamp: web.timestamp };
    runs.updateStatus(runId, 'succeeded');
    const save = (records: unknown[]) => getDb().prepare('UPDATE runs SET receipts = ? WHERE id = ?').run(JSON.stringify(records), runId);
    const client = await makeClient();
    try {
      const reads = [{ action: 'get', runId }, { action: 'progress', runId }, { action: 'progress', planId: plan.id }];
      const list = () => client.call('hv_runs', { action: 'list', project: project.name });
      save([worker, web]);
      for (const input of reads) expect(await client.call('hv_runs', input)).toMatchObject({ ok: true });
      getDb().prepare('INSERT INTO restored_owner_plans(project_id, plan_id) VALUES (?, ?)').run(project.id, plan.id);
      getDb().exec('DELETE FROM schema_migrations WHERE version = 17');
      SqliteAdapter.getInstance().migrate();
      expect(runs.findById(plan.id)?.status).toBe('cancelled');
      expect(await list()).toMatchObject({ ok: true, data: { runs: expect.arrayContaining([
        expect.objectContaining({ id: runId, status: 'succeeded' }),
      ]) } });
      expect(await client.call('hv_runs', { action: 'progress', runId })).toMatchObject({ ok: true, data: { status: 'succeeded' } });
      save([worker]);
      expect(await list()).toMatchObject({ ok: true, data: { runs: expect.arrayContaining([
        expect.objectContaining({ id: runId, status: 'unknown' }),
        expect.objectContaining({ id: plan.id, status: 'cancelled' }),
      ]) } });
      for (const records of [
        [receipt('web', { a: 'succeeded' }), worker],
        [receipt('web', { a: 'succeeded', 'private-marker': 'succeeded' }), worker],
        [receipt('web', { a: 'succeeded', b: 'unknown' }), worker],
        [receipt('web', { a: 'succeeded', b: 'succeeded', c: 'succeeded' }), worker],
        [web], [], [web, worker, web], [web, { ...worker, status: 'skipped' }],
        [bare, web, worker], [web, worker, bare], [web, worker, { ...bare, status: 'failure' }],
        [web, { ...worker, result: { ...worker.result, engineSegment: 'other' } }],
      ]) {
        save(records);
        for (const input of reads) {
          const result = await client.call('hv_runs', input);
          expect(result).toMatchObject({ ok: false, error: { code: 'UNSUPPORTED' }, agentInstruction: { action: 'stop_and_report' } });
          expect(JSON.stringify(result)).not.toContain('private-marker');
        }
      }
      save([web, worker]);
      const foreign = new EnvironmentRepository().create({ projectId: project.id, name: 'another' });
      getDb().prepare('UPDATE runs SET environment_id = ? WHERE id = ?').run(foreign.id, plan.id);
      expect(await client.call('hv_runs', { action: 'progress', runId })).toMatchObject({ ok: false, error: { code: 'UNSUPPORTED' } });
      getDb().prepare('UPDATE runs SET environment_id = ? WHERE id = ?').run(environment.id, plan.id);
      runs.updatePlan(plan.id, { actions: [{ id: 'unchanged', type: 'noop' }] });
      expect(await client.call('hv_runs', { action: 'get', runId })).toMatchObject({ ok: false, error: { code: 'UNSUPPORTED' } });
      save([]);
      expect(await client.call('hv_runs', { action: 'progress', runId })).toMatchObject({ ok: true, data: { status: 'succeeded' } });
    } finally { await client.close(); }
  });

  it('waits for recorded changes, returns promptly for missed steps and stops on a pending outcome', async () => {
    const { project, environment } = await seedRuns();
    const ctx = createToolContext();
    const registry = new CommandRegistry(ctx);
    registerHvDevxTools(registry, ctx);
    const runs = ctx.repos.runs;
    const scope = { projectId: project.id, environmentId: environment.id };
    const run = runs.create({ ...scope, type: 'deploy' });
    runs.updateStatus(run.id, 'running');
    const follow = (afterReceipt: number) => registry.execute('hv_runs', {
      action: 'progress', runId: run.id, afterReceipt, waitSeconds: 25,
    });
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      const watching = follow(0);
      await vi.advanceTimersByTimeAsync(1000);
      runs.create({ ...scope, type: 'deploy' });
      runs.addReceipt(run.id, { step: 'deploy', status: 'success', timestamp: new Date().toISOString() });
      await vi.advanceTimersByTimeAsync(1000);
      const changed = await watching;
      expect(changed).toMatchObject({ data: { runId: run.id, receiptCount: 1 } });
      expect(formatCommandResult('hv_runs', changed)).toContain('DEPLOY · RUNNING');
      expect(formatCommandResult('hv_runs', changed)).toContain(`--run-id ${run.id} --after-receipt 1 --wait-seconds 25`);
      expect(await follow(0)).toEqual(changed);
      const quiet = follow(1);
      await vi.advanceTimersByTimeAsync(25000);
      expect(await quiet).toEqual(changed);
      const finishing = follow(1);
      await vi.advanceTimersByTimeAsync(1000);
      runs.updateStatus(run.id, 'pending');
      await vi.advanceTimersByTimeAsync(1000);
      const stopped = await finishing;
      expect(stopped).toMatchObject({ data: { status: 'pending' }, agentInstruction: { action: 'stop_and_report' } });
      expect(formatCommandResult('hv_runs', stopped)).toContain('STOPPED WITH WORK PENDING');
      expect(formatCommandResult('hv_runs', stopped)).toContain(`--action get --run-id ${run.id}`);
      expect(await follow(1)).toEqual(stopped);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('keeps a concurrent retry separate from the attempt being watched', async () => {
    const { project, environment } = await seedRuns();
    const ctx = createToolContext();
    const registry = new CommandRegistry(ctx);
    registerHvDevxTools(registry, ctx);
    const runs = ctx.repos.runs;
    const scope = { projectId: project.id, environmentId: environment.id };
    const plan = runs.create({ ...scope, type: 'plan' });
    runs.updateStatus(plan.id, 'succeeded');
    const start = () => {
      const result = runs.reserveApply({ ...scope, planRunId: plan.id, specRevision: 1, environmentName: environment.name });
      if (!result.reserved) throw new Error('Expected an apply');
      return result.run.id;
    };
    const progress = { action: 'progress', planId: plan.id, waitSeconds: 10 };
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      const waiting = registry.execute('hv_runs', progress);
      await vi.advanceTimersByTimeAsync(1000);
      const first = start();
      await vi.advanceTimersByTimeAsync(1000);
      expect(await waiting).toMatchObject({ data: { runId: first, status: 'running' } });
      const watching = registry.execute('hv_runs', progress);
      await vi.advanceTimersByTimeAsync(1000);
      runs.updateStatus(first, 'failed');
      const next = start();
      await vi.advanceTimersByTimeAsync(1000);
      expect(await watching).toMatchObject({ data: { runId: first, status: 'failed' } });
      runs.updateStatus(next, 'succeeded');
      const ended = await registry.execute('hv_runs', progress);
      expect(ended).toMatchObject({ data: { runId: next, status: 'succeeded' } });
      expect(ended.data).not.toHaveProperty('suggestedCall');
    } finally { vi.useRealTimers(); }
  });

  it('follows the exact apply from its saved plan and gives MCP and CLI a compact, read-only snapshot', async () => {
    const { project, environment } = await seedRuns();
    const runs = new RunRepository();
    const scope = { projectId: project.id, environmentId: environment.id };
    const plan = runs.create({ ...scope, type: 'plan' });
    runs.updateStatus(plan.id, 'succeeded');
    const client = await makeClient();
    try {
      const input = { action: 'progress', project: project.name, env: environment.name, planId: plan.id };
      expect(await client.call('hv_runs', input)).toMatchObject({ ok: true, data: { status: 'no_apply_recorded' } });
      const reservation = runs.reserveApply({ ...scope, planRunId: plan.id, environmentName: environment.name, specRevision: 1 });
      if (!reservation.reserved) throw new Error('Expected the first apply to start');
      const runId = reservation.run.id;
      const step = { step: 'service:web', status: 'success' as const, timestamp: '2026-01-01T00:00:00Z' };
      runs.addReceipt(runId, { ...step, result: { log: 'private-provider-detail'.repeat(1000) } });
      const before = runs.findById(runId);
      const progress = await client.call('hv_runs', input);
      expect(progress).toMatchObject({ ok: true, data: {
        runId, project: project.name, environment: environment.name, type: 'apply', status: 'running',
        receiptCount: 1, lastStep: step,
        suggestedCall: { command: 'hv_runs', input: { action: 'progress', runId, afterReceipt: 1, waitSeconds: 25 } },
      } });
      expect(JSON.stringify(progress)).not.toMatch(/private-provider-detail|planRunId|reviewUrl|\bowner\b/);
      expect(runs.findById(runId)).toEqual(before);
      const output: string[] = [];
      const registry = new CommandRegistry();
      registerHvDevxTools(registry, createToolContext());
      const exit = await runCli(['runs', '--action', 'progress', '--run-id', runId, '--wait-seconds', '0', '--json'], {
        registry, initialize: false, io: { writeOut: line => { output.push(line); }, writeErr: vi.fn(),
          readStdin: async () => '', confirm: async () => false, stdinIsTTY: false },
      });
      expect(exit).toBe(0);
      expect(JSON.parse(output.join('')).data).toEqual(progress.data);
      runs.updateStatus(runId, 'failed', 'private failure detail');
      const failed = await client.call('hv_runs', progress.data.suggestedCall.input);
      expect(failed).toMatchObject({ data: { status: 'failed' }, agentInstruction: { action: 'stop_and_report' } });
      expect(JSON.stringify(failed)).not.toMatch(/private failure|suggestedCall/);
    } finally { await client.close(); }
  });

  it('rejects mismatched scopes and invalid wait selectors without switching runs', async () => {
    const { older } = await seedRuns();
    const other = new ProjectRepository().create({ name: 'other-progress-app' });
    const client = await makeClient();
    try {
      const valid = { action: 'progress', runId: older.id };
      for (const args of [{ project: other.name }, { env: 'production' }, { runId: 'missing' }]) {
        expect(await client.call('hv_runs', { ...valid, ...args })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
      }
      for (const args of [{ action: 'progress' }, { ...valid, planId: older.id }, { ...valid, limit: 1 },
        { ...valid, action: 'get', waitSeconds: 1 }, { ...valid, resourceType: 'project' },
        { action: 'progress', planId: older.id }, { action: 'list', afterReceipt: 1 }]) {
        expect(await client.call('hv_runs', args)).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
      }
      const registry = new CommandRegistry();
      registerHvDevxTools(registry, createToolContext());
      expect(await registry.execute('hv_runs', { ...valid, waitSeconds: 46 })).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    } finally { await client.close(); }
  });

  it('exports an earlier saved plan by its exact ID even when it predates HTML reports', async () => {
    const { project, environment, older } = await seedRuns();
    const oldId = '2aa09059-899d-4bab-b8f0-e5b2aba13316';
    const document = { kind: 'hv_plan', scope: 'full', specRevision: 1, observedFingerprint: null,
      environmentName: environment.name, actions: [{ id: 'service:original', type: 'create', verified: true,
        resource: { kind: 'service', name: 'original', provider: 'railway' }, reason: 'Create the original service.' }] };
    // Insert a pre-report row directly, as an older installed version would have saved it.
    getDb().prepare(`INSERT INTO runs (id, project_id, environment_id, type, status, plan, receipts, created_at)
      VALUES (?, ?, ?, 'plan', 'succeeded', ?, '[]', '2024-01-01T00:00:00.000Z')`)
      .run(oldId, project.id, environment.id, JSON.stringify(document));
    const newer = new RunRepository().create({ projectId: project.id, environmentId: environment.id, type: 'plan',
      plan: { ...document, actions: [], specRevision: 2 } });
    expect(existsSync(runPlanReportPath(oldId))).toBe(false);
    expect(existsSync(runPlanReportPath(newer.id))).toBe(true);
    const t = await makeClient();
    try {
      const mismatched = await t.call('hv_runs', { action: 'report', runId: oldId, env: 'production' });
      expect(mismatched).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
      expect(existsSync(runPlanReportPath(oldId))).toBe(false);
      const result = await t.call('hv_runs', { action: 'report', runId: oldId });
      expect(result.data).toEqual({ planId: oldId, htmlPath: runPlanReportPath(oldId) });
      const html = readFileSync(result.data.htmlPath, 'utf8');
      expect(html).toContain('service:original');
      expect(html).toContain(oldId);
      expect(html).not.toContain(newer.id);
      expect(getDb().prepare('SELECT plan FROM runs WHERE id = ?').pluck().get(oldId)).toBe(JSON.stringify(document));
      const registry = new CommandRegistry();
      registerHvDevxTools(registry, createToolContext());
      let stdout = '';
      const exitCode = await runCli(['runs', '--action', 'report', '--run-id', oldId, '--json'], {
        registry, initialize: false,
        io: { writeOut: text => { stdout += text; }, writeErr: vi.fn(), readStdin: async () => '',
          confirm: async () => false, stdinIsTTY: false },
      });
      expect(exitCode).toBe(0);
      expect(JSON.parse(stdout).data).toEqual(result.data);
      const nonPlan = await t.call('hv_runs', { action: 'report', runId: older.id });
      expect(nonPlan).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
      const missingScope = await t.call('hv_runs', { action: 'report', runId: 'setup-abc' });
      expect(missingScope).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    } finally { await t.close(); }
  });

  it('explains the next steps and cost when reopening a saved Google Cloud setup plan', async () => {
    const { project, environment } = await seedRuns();
    // Redacted messages recorded in a 0.1.52 Google Cloud infrastructure report.
    const warnings = [
      'Infrastructure is planned by OpenTofu. Releasing application code is a separate step: run hv_deploy after this apply.',
      'Database: 1 vCPU, 3.75 GB, about US$50 a month plus storage. New databases start with 14 daily backups and 7 days of point-in-time recovery; existing backup and recovery settings are preserved. Deletion protection is on.',
      'Services are connected to the database in the next infrastructure plan, once Hypervibe has created its login. Run hv_plan scope="infrastructure" again after this apply.',
    ];
    const plan = { kind: 'hv_plan', scope: 'infrastructure-engine', environmentName: environment.name, warnings,
      actions: [
        { id: 'database:postgres', type: 'create', verified: true, resource: { kind: 'database', name: 'postgres', provider: 'gcp' } },
        { id: 'database-credential:postgres', type: 'create', verified: true, resource: { kind: 'secret', name: 'database login', provider: 'gcp' } },
        { id: 'service:web', type: 'create', verified: true, resource: { kind: 'service', name: 'web', provider: 'gcp' } },
      ] };
    const repo = new RunRepository();
    const saved = repo.create({ projectId: project.id, environmentId: environment.id, type: 'plan', plan });
    const t = await makeClient();
    try {
      const result = await t.call('hv_runs', { action: 'report', runId: saved.id });
      const html = readFileSync(result.data.htmlPath, 'utf8');
      for (const amount of ['US$50', '14', '7']) expect(html).toContain(amount);
      expect(html).toContain('class="notice info"');
      expect(html).not.toContain('class="notice warning"');
      expect(html).not.toMatch(/\bhv_(plan|deploy)\b/);
      expect(repo.findById(saved.id)?.plan).toEqual(plan);
    } finally { await t.close(); }
  });

  it('refreshes the report when saved actions change and rolls back a failed report write', async () => {
    const { project, environment } = await seedRuns();
    const repo = new RunRepository();
    const plan = { kind: 'hv_plan', scope: 'full', environmentName: environment.name, actions: [] };
    const input = { projectId: project.id, environmentId: environment.id, type: 'plan', plan };
    const run = repo.create(input);
    const htmlPath = runPlanReportPath(run.id);
    expect(readFileSync(htmlPath, 'utf8')).toContain(run.id);
    const revised = { ...plan, actions: [{ id: 'service:revised', type: 'update',
      resource: { kind: 'service', name: 'revised', provider: 'railway' }, verified: true, reason: 'Adjust the service.' }] };
    repo.updatePlan(run.id, revised);
    expect(readFileSync(htmlPath, 'utf8')).toContain('service:revised');
    // A regular file in place of the report directory is unwritable as a directory even under privileged CI.
    const directory = path.dirname(htmlPath);
    rmSync(directory, { recursive: true });
    writeFileSync(directory, '');
    expect(() => repo.updatePlan(run.id, plan)).toThrow();
    expect(repo.findById(run.id)?.plan).toEqual(revised);
    expect(() => repo.create(input)).toThrow();
    expect(repo.findByProjectId(project.id).filter(saved => saved.type === 'plan')).toHaveLength(1);
  });

  it('exports a saved setup plan only for its exact local project, cloud project, and plan ID', async () => {
    const { project } = await seedRuns();
    const other = new ProjectRepository().create({ name: 'other-app' });
    const gcpProjectId = 'fixture-cloud-project';
    const planId = 'setup-090357e3-40de-40dc-8072-f9715031bf02';
    const intent = '1'.repeat(64);
    const { plans } = engineStatePaths({ provider: 'gcp', projectId: project.id, environmentId: gcpProjectId,
      partition: 'project-shared' }, tempDir);
    mkdirSync(plans, { recursive: true });
    writeFileSync(path.join(plans, `setup-${intent}.json`), JSON.stringify({ intent, planId,
      configuration: { files: {} }, planned: { actions: [], blockers: [] } }));
    const t = await makeClient();
    vi.stubEnv('HYPERVIBE_DATA_DIR', tempDir);
    try {
      const input = { action: 'report', runId: planId, gcpProjectId, project: project.name };
      for (const wrong of [{ project: other.name }, { gcpProjectId: 'other-project' },
        { runId: 'setup-ea55653f-5c30-4f8e-a106-9070947c6a25' }]) {
        expect(await t.call('hv_runs', { ...input, ...wrong })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
      }
      const result = await t.call('hv_runs', input);
      expect(result.data).toEqual({ planId, htmlPath: path.join(plans, `${planId}.html`) });
      expect(readFileSync(result.data.htmlPath, 'utf8')).toContain(gcpProjectId);
    } finally {
      vi.unstubAllEnvs();
      await t.close();
    }
  });

  it('lists seeded runs with the latest run surfaced first', async () => {
    const { newer } = await seedRuns();
    const t = await makeClient();

    const list = await t.call('hv_runs', { project: 'devx-app' });
    expect(list.ok).toBe(true);
    expect(list.data.count).toBe(2);
    expect(list.data.latest.id).toBe(newer.id);
    expect(list.data.latest.status).toBe('failed');
    expect(list.data.runs[0]).toMatchObject({
      id: newer.id,
      type: 'deploy',
      status: 'failed',
      project: 'devx-app',
      environment: 'staging',
      error: 'boom',
    });
    expect(list.hint).toContain(newer.id);
    await t.close();
  });

  it('hard-bounds run and audit output when a repository over-returns', async () => {
    const { project, newer, older } = await seedRuns();
    const findByProjectId = vi.spyOn(RunRepository.prototype, 'findByProjectId')
      .mockReturnValue([newer, older]);
    const eventOne = new AuditRepository().create({
      action: 'one',
      resourceType: 'run',
      resourceId: newer.id,
    });
    const eventTwo = new AuditRepository().create({
      action: 'two',
      resourceType: 'run',
      resourceId: older.id,
    });
    const findRecent = vi.spyOn(AuditRepository.prototype, 'findRecent')
      .mockReturnValue([eventOne, eventTwo]);
    const t = await makeClient();

    const runs = await t.call('hv_runs', { project: project.name, limit: 1 });
    const audit = await t.call('hv_runs', { action: 'audit', limit: 1 });

    expect(runs.data.runs).toHaveLength(1);
    expect(runs.data.count).toBe(1);
    expect(audit.data.events).toHaveLength(1);
    expect(audit.data.count).toBe(1);
    expect(findByProjectId).toHaveBeenCalledWith(project.id, 1);
    expect(findRecent).toHaveBeenCalledWith(1);
    await t.close();
  });

  it('gets a single run with plan and receipts', async () => {
    const { older } = await seedRuns();
    const t = await makeClient();

    const get = await t.call('hv_runs', { action: 'get', runId: older.id });
    expect(get.ok).toBe(true);
    expect(get.data.run.id).toBe(older.id);
    expect(get.data.run.status).toBe('succeeded');
    expect(get.data.run.plan).toEqual({ step: 'one' });
    expect(get.data.run.receipts).toEqual([]);

    const missing = await t.call('hv_runs', { action: 'get', runId: '00000000-0000-0000-0000-000000000000' });
    expect(missing.ok).toBe(false);
    expect(missing.error.code).toBe('NOT_FOUND');

    const noId = await t.call('hv_runs', { action: 'get' });
    expect(noId.ok).toBe(false);
    expect(noId.error.code).toBe('VALIDATION');
    await t.close();
  });

  it('can close one confirmed interrupted legacy apply without replaying it or erasing its results', async () => {
    const { project, environment } = await seedRuns();
    const completedStep = { step: 'first', status: 'success', timestamp: '2020-01-01T00:00:00.000Z' };
    const old = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000001';
    getDb().prepare(`INSERT INTO runs (id,project_id,environment_id,type,status,plan,receipts,started_at,created_at)
      VALUES (?, ?, ?, 'apply', 'running', ?, ?, ?, ?)`).run(old, project.id, environment.id, JSON.stringify({ planRunId: 'previous-plan' }),
      JSON.stringify([completedStep]), completedStep.timestamp, completedStep.timestamp);
    const client = await makeClient();
    try {
      const args = { action: 'mark-interrupted', runId: old, project: project.name, env: environment.name, confirmStopped: true };
      for (const change of [{ confirmStopped: false }, { env: 'other' }, { project: undefined }]) {
        expect((await client.call('hv_runs', { ...args, ...change })).ok).toBe(false);
      }
      const repository = new RunRepository();
      expect(repository.findById(old)?.status).toBe('running');
      // A process holding this same database now predates a newly started ownerless run.
      getDb().prepare('UPDATE runs SET started_at = ? WHERE id = ?').run(new Date().toISOString(), old);
      expect((await client.call('hv_runs', args)).ok).toBe(false);
      expect(repository.findById(old)?.status).toBe('running');
      getDb().prepare('UPDATE runs SET started_at = ? WHERE id = ?').run(completedStep.timestamp, old);
      if (process.platform !== 'darwin') {
        expect((await client.call('hv_runs', args)).ok).toBe(false);
        vi.spyOn(legacyApply, 'legacyApplyOwnerIsGone').mockReturnValue(true);
      }
      const result = await client.call('hv_runs', args);
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, data: { run: { id: old, status: 'failed' } } });
      const stopped = repository.findById(old)!;
      expect(stopped.error).toContain('outcome is unknown');
      expect(stopped.receipts).toEqual([completedStep]);
      expect((await client.call('hv_runs', args)).ok).toBe(true);
      expect(repository.findById(old)).toEqual(stopped);
      const next = repository.reserveApply({ projectId: project.id, environmentId: environment.id, environmentName: environment.name,
        planRunId: 'fresh-plan', specRevision: 2 });
      expect(next.reserved).toBe(true);
      if (!next.reserved) throw new Error('The legacy reservation was not released');
      expect((await client.call('hv_runs', { ...args, runId: next.run.id })).ok).toBe(false);
      expect(repository.findById(next.run.id)?.status).toBe('running');
    } finally { await client.close(); }
  });

  it('warns instead of rejecting a harmless limit on one run lookup', async () => {
    const { older } = await seedRuns();
    const t = await makeClient();

    const get = await t.call('hv_runs', { action: 'get', runId: older.id, limit: 1 });

    expect(get.ok).toBe(true);
    expect(get.data.run.id).toBe(older.id);
    expect(get.warnings).toEqual([
      'Ignored option for hv_runs action="get": limit. The requested read still completed.',
    ]);
    await t.close();
  });

  it('constrains run detail to the requested project and environment', async () => {
    const { older } = await seedRuns();
    const otherProject = new ProjectRepository().create({ name: 'other-devx-app' });
    new EnvironmentRepository().create({ projectId: otherProject.id, name: 'production' });
    const t = await makeClient();

    const wrongProject = await t.call('hv_runs', {
      action: 'get',
      runId: older.id,
      project: otherProject.name,
    });
    expect(wrongProject.ok).toBe(false);
    expect(wrongProject.error.code).toBe('NOT_FOUND');

    const wrongEnvironment = await t.call('hv_runs', {
      action: 'get',
      runId: older.id,
      project: 'devx-app',
      env: 'production',
    });
    expect(wrongEnvironment.ok).toBe(false);
    expect(wrongEnvironment.error.code).toBe('NOT_FOUND');

    const constrained = await t.call('hv_runs', {
      action: 'get',
      runId: older.id,
      project: 'devx-app',
      env: 'staging',
    });
    expect(constrained.ok).toBe(true);
    expect(constrained.data.run.id).toBe(older.id);
    await t.close();
  });

  it('redacts secret-bearing run plan fields', async () => {
    const project = new ProjectRepository().create({ name: 'redacted-runs-app' });
    const environment = new EnvironmentRepository().create({ projectId: project.id, name: 'production' });
    const run = new RunRepository().create({
      projectId: project.id,
      environmentId: environment.id,
      type: 'plan',
      plan: {
        kind: 'hv_plan',
        overrides: {
          envVarKeys: ['DEBUG'],
          envVarsEncrypted: 'encrypted-debug-value',
          envFileKeys: ['SESSION_SECRET'],
          envFileVarsEncrypted: 'encrypted-env-file-value',
          delegatedSecretKeys: ['AI_API_KEY'],
          delegatedSecretVarsEncrypted: 'encrypted-delegated-value',
          futureCustomEncrypted: 'encrypted-future-value',
          safeMetadata: 'preserved',
        },
        steps: [
          { id: 'legacy', params: { vars: { SECRET_TOKEN: 'plaintext' }, keep: true } },
        ],
      },
    });
    const t = await makeClient();

    const get = await t.call('hv_runs', { action: 'get', runId: run.id });
    expect(get.ok).toBe(true);
    expect(get.data.run.plan.overrides).toEqual({
      envVarKeys: ['DEBUG'],
      envFileKeys: ['SESSION_SECRET'],
      delegatedSecretKeys: ['AI_API_KEY'],
      safeMetadata: 'preserved',
    });
    expect(get.data.run.plan.steps[0].params.vars).toEqual({ SECRET_TOKEN: '***' });
    expect(JSON.stringify(get.data.run.plan)).not.toContain('encrypted-debug-value');
    expect(JSON.stringify(get.data.run.plan)).not.toContain('encrypted-env-file-value');
    expect(JSON.stringify(get.data.run.plan)).not.toContain('encrypted-delegated-value');
    expect(JSON.stringify(get.data.run.plan)).not.toContain('encrypted-future-value');
    expect(JSON.stringify(get.data.run.plan)).not.toContain('plaintext');
    await t.close();
  });

  it('lists audit events via action="audit"', async () => {
    new AuditRepository().create({
      action: 'deploy.started',
      resourceType: 'run',
      resourceId: 'run-1',
      details: { foo: 'bar' },
    });
    const t = await makeClient();

    const audit = await t.call('hv_runs', { action: 'audit', auditAction: 'deploy.started' });
    expect(audit.ok).toBe(true);
    expect(audit.data.count).toBe(1);
    expect(audit.data.events[0]).toMatchObject({
      action: 'deploy.started',
      resourceType: 'run',
      resourceId: 'run-1',
      details: { foo: 'bar' },
    });

    const projectSelector = await t.call('hv_runs', {
      action: 'audit',
      project: 'devx-app',
    });
    expect(projectSelector.ok).toBe(false);
    expect(projectSelector.error.code).toBe('VALIDATION');

    const incompleteResource = await t.call('hv_runs', {
      action: 'audit',
      resourceType: 'run',
    });
    expect(incompleteResource.ok).toBe(false);
    expect(incompleteResource.error.code).toBe('VALIDATION');

    const conflictingFilters = await t.call('hv_runs', {
      action: 'audit',
      resourceType: 'run',
      resourceId: 'run-1',
      auditAction: 'deploy.started',
    });
    expect(conflictingFilters.ok).toBe(false);
    expect(conflictingFilters.error.code).toBe('VALIDATION');
    await t.close();
  });

  it('rejects action-specific selectors and unbounded limits', async () => {
    const t = await makeClient();

    const runIdOnList = await t.call('hv_runs', { action: 'list', runId: 'run-1' });
    expect(runIdOnList.ok).toBe(false);
    expect(runIdOnList.error.code).toBe('VALIDATION');

    const environmentWithoutProject = await t.call('hv_runs', { action: 'list', env: 'staging' });
    expect(environmentWithoutProject.ok).toBe(false);
    expect(environmentWithoutProject.error.code).toBe('VALIDATION');

    const auditFilterOnGet = await t.call('hv_runs', {
      action: 'get',
      runId: 'run-1',
      auditAction: 'deploy.started',
    });
    expect(auditFilterOnGet.ok).toBe(false);
    expect(auditFilterOnGet.error.code).toBe('VALIDATION');

    const registry = new CommandRegistry();
    registerHvDevxTools(registry, createToolContext());
    const excessiveLimit = await registry.execute('hv_runs', { limit: 101 });
    expect(excessiveLimit.ok).toBe(false);
    expect(excessiveLimit.error?.code).toBe('VALIDATION');
    await t.close();
  });
});
