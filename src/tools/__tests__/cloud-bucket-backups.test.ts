import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { createCommandContext } from '../../application/context.js';
import { createCommandRegistry } from '../../application/commands.js';
import { gcpEngine } from '../../application/cloud-engines.js';
import { recordEnginePlan } from '../../application/engine-shared.js';
import { readCloudBucketBackup } from '../../application/cloud-bucket-backups.js';
import { ConvergeExecutor, planRunDocumentSchema } from '../../domain/plan/converge.executor.js';
import type { PlanAction } from '../../domain/plan/plan.types.js';
import { SpecStore } from '../../domain/spec/spec.store.js';

import { runDailyBucketBackup } from '../../domain/services/daily-bucket-backup.service.js';
import { openGcsDailyBucketBackup } from '../../adapters/providers/gcp/gcp-daily-bucket-backup.js';
import { config, google, original, userKey } from '../../test/gcs-daily-bucket-fixture.js';

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'hv-bucket-plan-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '1');
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(join(directory, 'test.sqlite')).migrate();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  SqliteAdapter.resetInstance();
  rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'uploaded-files', defaultPlatform: 'cloudrun' });
  const environment = ctx.repos.environments.create({ projectId: project.id, name: 'production' });
  const store = new SpecStore();
  store.replace(project, { version: 1, project: project.name, environments: { production: { hosting: { provider: 'cloudrun' },
    storage: { documents: { provider: 'gcs', type: 'bucket', region: 'us-central1', injectInto: [] } } } } });
  return { ctx, project, environment, store, commands: createCommandRegistry(ctx) };
}

it('routes only explicit bucket backup intent to its own reviewed plan, through the public command', async () => {
  const { ctx, project, environment, store, commands } = fixture();
  const configurationDigest = 'a'.repeat(64), planId = 'selected';
  const state = { provider: 'gcp', projectId: project.id, environmentId: 'separate-archive-state', partition: 'environment' };
  const engine = { bucketBackup: { provider: 'gcp', programs: [{ storageName: 'documents', source: 'gs://files', archive: 'gs://archive',
    configurationDigest, planId, state, scopeFingerprint: 'b'.repeat(64) }] } };
  const action: PlanAction = { id: 'bucket-backup:documents', type: 'create', verified: true, billable: true, requiresConfirm: true,
    resource: { kind: 'storage', provider: 'gcp', name: 'daily copy' }, reason: 'Archive files daily.',
    metadata: { engineSegment: { id: 'opentofu:selected', engine: 'opentofu', planDigest: 'e'.repeat(64), configurationDigest,
      engineVersion: '1', providerVersions: {}, addresses: ['google_storage_bucket.archive'] } } };
  const plan = vi.spyOn(gcpEngine, 'planBucketBackups').mockImplementation(async (_ctx, params) => recordEnginePlan({
    projectId: project.id, environmentId: environment.id, environmentName: environment.name, specRevision: params.specRevision,
    scope: 'bucket-backups', actions: [action], engine, warnings: [],
  }));
  const input = { project: project.name, env: environment.name, scope: 'backups' };
  expect((await commands.execute('hv_plan', input)).ok).toBe(false);
  expect(plan).not.toHaveBeenCalled();
  store.merge(project, { environments: { production: { storage: { documents: { automatedBackups: true } } } } });
  expect((await commands.execute('hv_plan', { ...input, envVars: { UNRELATED: 'deploy' } })).ok).toBe(false);
  expect(plan).not.toHaveBeenCalled();
  const result = await commands.execute('hv_plan', input);
  expect(result).toMatchObject({ ok: true, data: { confirmActions: [action.id], actions: [{ id: action.id }] } });
  const id = (result.data as { planId: string }).planId;
  const loaded = new ConvergeExecutor().loadPlan(id);
  if ('error' in loaded) throw Error(loaded.error);
  expect(loaded.document.scope).toBe('bucket-backups');
  expect(ctx.repos.runs.findById(id)?.environmentId).toBe(environment.id);
  for (const patch of [{ scope: 'infrastructure-engine' }, { overrides: { services: ['web'] } },
    { actions: [{ ...action, requiresConfirm: false }] }, { actions: [{ ...action, type: 'destroy' }] },
    { actions: [{ ...action, id: 'bucket-backup:other' }] }, { actions: [{ ...action, metadata: {} }] }]) {
    expect(planRunDocumentSchema.safeParse({ ...loaded.document, ...patch }).success).toBe(false);
  }
  store.merge(project, { environments: { production: { envVars: { LOG_LEVEL: 'debug' } } } });
  const apply = vi.spyOn(gcpEngine, 'applyBucketBackups');
  const stale = await commands.execute('hv_apply', { project: project.name, planId: id });
  expect(stale).toMatchObject({ ok: false, next: ['hv_plan'], agentInstruction: { action: 'continue' } });
  expect(apply).not.toHaveBeenCalled();
});

it('reports a daily backup that finished slightly later as current', async () => {
  const { project, store, environment, commands } = fixture();
  store.merge(project, { environments: { production: { storage: { documents: { automatedBackups: true } } } } });
  const spec = store.get(project)!.spec.environments.production!;
  const read = vi.spyOn(gcpEngine, 'observeBucketBackup');
  const observe = () => readCloudBucketBackup(project, environment, spec, 'documents');
  const point = { source: 'source-id', archive: 'archive-id', latestAt: new Date().toISOString() };
  read.mockResolvedValue(point);
  expect(await observe()).toEqual({ ...point, status: 'current' });
  read.mockResolvedValue({ ...point, latestAt: new Date(Date.now() - 24.25 * 3600000).toISOString() });
  const recent = await commands.execute('hv_status', { project: project.name, env: environment.name });
  expect(recent).toMatchObject({ data: { nativeBackups: { buckets: [{status: 'current'}] } } });
  const lastBackup = new Date(Date.now() - 3 * 86400000).toISOString(), day = lastBackup.slice(0, 10);
  const files = [{ date: day, manifestKey: 'history/day/manifest.json' }];
  read.mockResolvedValue({ ...point, latestAt: lastBackup, archiveLocation: 'gs://archive', recoveryPoints: files });
  const status = await commands.execute('hv_status', { project: project.name, env: environment.name });
  expect(status).toMatchObject({ ok: true, data: { nativeBackups: { scheduledIsolatedRestore: 'unsupported', buckets: [{
    storageName: 'documents', status: 'overdue', lastBackup, archive: 'gs://archive',
  }] } } });
  vi.spyOn(gcpEngine, 'planBucketBackups').mockResolvedValue({ planRunId: 'unchanged', specRevision: 2,
    environmentName: environment.name, actions: [], confirmActions: [], warnings: [] });
  const review = await commands.execute('hv_plan', { project: project.name, env: environment.name, scope: 'backups' });
  expect(review).toMatchObject({ ok: true, data: { confirmActions: [], bucketBackups: [{
    storageName: 'documents', archive: 'gs://archive', status: 'overdue', lastBackup, recoveryPoints: files,
  }] } });
  for (const bad of [{ latestAt: 'unknown' },
    { latestAt: new Date(Date.now() + 3600000).toISOString() }, { archive: point.source }]) {
    read.mockResolvedValue({ ...point, ...bad });
    expect(await observe()).toBeUndefined();
  }
  read.mockRejectedValue(new Error('unavailable'));
  expect(await observe()).toBeUndefined();
});

it('exposes the same backup file command to MCP and the CLI, and refuses downloads without an explicit local path', async () => {
  const { commands, project } = fixture();
  expect(commands.get('hv_backup_file')?.cliPath).toEqual(['backup', 'file']);
  expect(await commands.execute('hv_backup_file', {
    project: project.name, env: 'production', storageName: 'documents', action: 'download',
    date: '2026-11-01', objectKey: 'notes.txt',
  })).toMatchObject({ ok: false, error: { code: 'VALIDATION', message: expect.stringContaining('outputFile') } });
});

it('recovers an exact date and original file through the public command and conditional GCS reads into a private local file', async () => {
  const { commands, project } = fixture();
  const cloud = google();
  const backup = await openGcsDailyBucketBackup(config, { fetch: cloud.request });
  const first = await runDailyBucketBackup({ ...backup, now: new Date('2026-11-01T04:00:00Z') });
  cloud.objects.delete(config.sourceBucket + '/' + userKey);
  await runDailyBucketBackup({ ...backup, now: new Date('2026-11-02T04:00:00Z') });
  vi.spyOn(gcpEngine, 'openBucketArchive').mockResolvedValue(backup);
  cloud.request.mockClear();
  const run = (input = {}) => commands.execute('hv_backup_file', { project: project.name, env: 'production', storageName: 'documents', ...input });
  const date = first.point.date;
  expect(await run()).toMatchObject({ ok: true, data: { dates: [{ date: '2026-11-02', objectCount: 0 }, { date, objectCount: 1 }] } });
  expect(await run({ date })).toMatchObject({ ok: true, data: { files: [{ objectKey: userKey, bytes: original.length }] } });
  const outputFile = join(directory, 'my-restored-file.pdf');
  const request = { action: 'download', date, objectKey: userKey, outputFile };
  expect(await run({ ...request, date: '2026-11-02' })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  expect(existsSync(outputFile)).toBe(false);
  const results = await Promise.all([run(request), run(request)]);
  expect(results.filter(result => result.ok)).toHaveLength(1);
  expect(results.find(result => !result.ok)?.error?.message).toMatch(/already exists/);
  expect(JSON.stringify(results)).not.toContain(original.toString());
  expect(readFileSync(outputFile)).toEqual(original);
  expect(statSync(outputFile).mode & 0o777).toBe(0o600);
  const protectedFile = join(directory, 'protected');
  writeFileSync(protectedFile, 'keep');
  const existingLink = join(directory, 'shortcut');
  symlinkSync(protectedFile, existingLink);
  expect(await run({ ...request, outputFile: existingLink })).toMatchObject({ ok: false });
  expect(readFileSync(protectedFile, 'utf8')).toBe('keep');

  // Simulate a damaged stream of identical length even though the provider reports the original generation.
  const retainedManifest = JSON.parse(cloud.objects.get(config.archiveBucket + '/' + first.point.manifestKey)!.bytes.toString());
  cloud.objects.get(config.archiveBucket + '/' + retainedManifest.entries[0].backupKey)!.bytes.fill(0);
  const damaged = join(directory, 'damaged');
  expect(await run({ ...request, outputFile: damaged })).toMatchObject({ ok: false, error: { message: expect.stringContaining('downloaded bytes') } });
  expect(existsSync(damaged)).toBe(false);
  expect(readdirSync(directory).some(name => name.startsWith('.hypervibe-download-'))).toBe(false);
  expect(cloud.request.mock.calls.every(([, init]) => (init?.method ?? 'GET') === 'GET')).toBe(true);
});
