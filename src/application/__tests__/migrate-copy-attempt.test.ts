import * as repoSource from '../repository-source.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  registerCloudflarePluginForTest,
  unregisterCloudflarePluginForTest,
} from '../../test/cloudflare-plugin-fixture.js';
import {
  registerImperativeFixtureProvider,
  unregisterImperativeFixtureProvider,
} from '../../test/imperative-fixture-provider.js';
import { acquireMigrationTargetLease } from '../../adapters/db/migration-target-lease.js';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { PlanService } from '../../domain/plan/plan.service.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import { adapterFactory } from '../../domain/services/adapter.factory.js';
import * as access from '../../domain/services/database-access.service.js';
import { parseEnvironmentMaintenanceBinding } from '../../domain/services/environment-maintenance.service.js';
import { canonicalJsonSha256 } from '../../lib/canonical-json.js';
import { createCommandContext } from '../context.js';
import { parseCliInvocation } from '../../interfaces/cli/parser.js';
import * as launch from '../launch.js';
import * as engine from '../infrastructure-engine.js';
import * as transfer from '../migration-transfer-gcp.js';
import { migrateEnvironment } from '../migrate.js';
import * as commands from '../commands.js';

const oldCopiedAt = '2026-11-01T00:00:00.000Z';
const manifest = { tables: { 'public.invoices': '1:42' }, totalRows: '1', version: '160000' };
const successfulDatabase = { ok: true, source: manifest, target: manifest, restoreWarnings: 0 };
const successfulStorage = { ok: true, comparison: 'download', source: { count: 2, bytes: 40 }, target: { count: 2, bytes: 40 }, differences: 0 };

let directory: string;
beforeEach(async () => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-copy-attempt-'));
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'state.db')).migrate();
  registerImperativeFixtureProvider('fixture-imperative');
  await registerCloudflarePluginForTest();
  vi.spyOn(pg, 'Client').mockImplementation(function () {
    return {
      connect: async () => {}, end: async () => {},
      query: async (sql: string) => ({ rows: sql.includes('server_version_num') ? [{ v: '160000' }] : [{ tables: '1', rows: '1' }] }),
    };
  } as any);
  vi.spyOn(access, 'acquireManagedDatabaseAccess').mockResolvedValue({ ok: true, lease: {
    withConnection: async (operation: (url: string) => unknown) => operation('postgresql://fixture.invalid/source'),
    release: async () => ({ status: 'no_op' }),
  } } as any);
  vi.spyOn(adapterFactory, 'getStorageAdapter').mockResolvedValue({ success: true, adapter: {
    getCredentials: async () => ({ endpoint: 'https://fixture.invalid', accessKeyId: 'fixture-key', secretAccessKey: 'fixture-secret', region: 'us-east-1', urlStyle: 'path', bucket: 'source-files' }),
  } } as any);
  vi.spyOn(engine, 'observeSecret').mockResolvedValue({ state: 'present', value: { latestVersion: '1' } } as any);
  vi.spyOn(launch, 'launchEnvironment').mockImplementation(async (_ctx, params) => params.stopAfter
    ? { status: 'ready', stage: params.stopAfter } as any
    : { status: 'live', urls: { web: 'https://target.invalid' } } as any);
  vi.spyOn(transfer, 'runTransferJob').mockImplementation(async (_context, job) => (job.purpose === 'database' ? successfulDatabase : successfulStorage) as any);
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected external request'));
});
afterEach(() => {
  unregisterImperativeFixtureProvider('fixture-imperative');
  unregisterCloudflarePluginForTest();
  vi.useRealTimers();
  vi.restoreAllMocks();
  SqliteAdapter.resetInstance();
  rmSync(directory, { recursive: true, force: true });
});

function fixture(kind: 'database' | 'files' | 'both') {
  vi.spyOn(repoSource, 'repositorySourceArchive').mockResolvedValue({ commitSha: 'a'.repeat(40), archive: Buffer.alloc(0), sourceDirectory: 'app' });
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'copy-attempt', defaultPlatform: 'cloudrun' });
  const hasDatabase = kind !== 'files';
  const hasFiles = kind !== 'database';
  const database = { tables: 1, rows: '1', match: true, differences: [], restoreWarnings: 0 };
  const storage = hasFiles ? [{ name: 'files', files: 2, bytes: 40, match: true }] : [];
  ctx.repos.environments.create({ projectId: project.id, name: 'source', platformBindings: {
    ...(hasFiles ? { storage: { files: { provider: 'fixture-imperative', externalId: 'source-files', instanceScope: { projectId: 'fixture', environmentId: 'source' } } } } : {}),
  } });
  const target = ctx.repos.environments.create({ projectId: project.id, name: 'target', platformBindings: { engine: {
    kind: 'opentofu', importedSecrets: [], database: { instanceName: 'target-db' }, storage: hasFiles ? ['files'] : [],
    migration: { from: 'source', sourceMajor: 16, copiedAt: oldCopiedAt, release: { status: 'pending', commit: 'a'.repeat(40), specRevision: 1 }, ...(hasDatabase ? { database } : {}), storage },
  } } });
  new SpecStore().replace(project, { version: 1, project: project.name, environments: {
    source: { hosting: { provider: 'fixture-imperative' }, domain: 'source.example.com', services: {},
      ...(hasDatabase ? { database: { provider: 'fixture-imperative', version: 16 } } : {}),
      ...(hasFiles ? { storage: { files: { provider: 'fixture-imperative', type: 'bucket', region: 'us-east-1', injectInto: [] } } } : {}),
    },
    target: { hosting: { provider: 'cloudrun', engine: 'opentofu' }, services: {},
      ...(hasDatabase ? { database: { provider: 'cloudsql', version: 16 } } : {}),
      ...(hasFiles ? { storage: { files: { provider: 'gcs', type: 'bucket', region: 'us-central1', injectInto: [] } } } : {}),
    },
  } });
  vi.spyOn(engine, 'resolveEngineContext').mockImplementation(async () => ({
    environment: ctx.repos.environments.findById(target.id)!, gcpProjectId: 'fixture-project', region: 'us-central1',
    runtimeServiceAccountEmail: 'fixture@fixture.invalid', adapter: { engineAccessToken: async () => 'fixture-token' },
  } as any));
  const current = () => (ctx.repos.environments.findById(target.id)!.platformBindings.engine as engine.EngineBinding).migration!;
  const migrate = (options: Partial<Parameters<typeof migrateEnvironment>[1]> = {}) => migrateEnvironment(ctx, { project, from: 'source', to: 'target', ...options });
  const releaseCalls = () => vi.mocked(launch.launchEnvironment).mock.calls.filter(([, params]) => !params.stopAfter);
  return { ctx, project, target, current, migrate, releaseCalls };
}

it('stops a replacement copy before anything is paused while the target runs a fixed worker', async () => {
  const f = fixture('database');
  const worker = (workerPaused?: boolean) => new SpecStore().merge(f.project, { environments: { target: { services: {
    worker: { workloadKind: 'worker', public: false, ...(workerPaused === undefined ? {} : { workerPaused }) } } } } });
  worker();
  for (const options of [{ copyData: true, refreshData: true }, { cutover: true }]) {
    expect(await f.migrate(options)).toMatchObject({ status: 'blocked', message: expect.stringMatching(/target's worker \(worker\).*workerPaused to true.*Nothing was paused or copied/) });
  }
  expect(transfer.runTransferJob).not.toHaveBeenCalled();
  worker(true);
  expect(await f.migrate({ copyData: true, refreshData: true })).toMatchObject({ status: 'migrated' });
});

describe('cutover under a verified pause', () => {
  function cutover(kind: 'database' | 'both' = 'database') {
    const f = fixture(kind);
    const store = new SpecStore();
    const hostname = 'source.example.com';
    const services = { web: { workloadKind: 'web', public: true } };
    store.merge(f.project, { environments: { source: { services }, target: { services, database: { automatedBackups: true } } } });
    const source = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'source')!;
    const sourceSpec = () => store.get(f.project)!.spec.environments.source!;
    const enableDaily = () => store.merge(f.project, { environments: { source: { backups: { mode: 'daily' } } } });
    const command = commands.createCommandRegistry(f.ctx);
    const run = (options = {}) => command.execute('hv_migrate', { project: f.project.id, from: 'source', to: 'target', cutover: true, ...options });
    const route = { pending: false, forwarded: false };
    let paused = false;
    const action = (id: string, operation: string, name: string, metadata: Record<string, string> = {}) => ({
      id: `maintenance:source:${id}`, type: 'noop', verified: true, resource: { kind: 'maintenance', name, provider: 'fixture-imperative' },
      metadata: { operation, ...metadata },
    });
    vi.spyOn(PlanService.prototype, 'plan').mockImplementation(async () => ({ blocked: [], actions: [
      { id: 'domain:source', type: 'noop', verified: true, resource: { kind: 'domain', name: hostname, provider: 'fixture-imperative' } },
      ...(paused ? [action('edge', 'maintenanceEdgeEnable', hostname, { hostname }),
        action('workload:web', 'maintenanceWorkloadSuspend', 'web', { serviceId: 'web-id', workloadKind: 'web' })] : []),
      ...(sourceSpec().domainTarget ? [{ ...action('traffic', 'maintenanceEdgeRoute', hostname, { targetEnvironment: 'target', targetService: 'web' }),
        type: route.forwarded ? 'noop' : 'update' }] : []),
    ] } as never));
    const plan = vi.fn(async () => ({ ok: true, data: { planId: 'source-plan', actions: !paused
      ? [{ id: 'maintenance:source:edge', type: 'update' }]
      : sourceSpec().domainTarget && !route.forwarded ? [{ id: 'maintenance:source:traffic', type: 'update' }] : [] } }));
    const apply = vi.fn(async () => {
      if (sourceSpec().domainTarget) route.forwarded = !route.pending;
      else {
        paused = true;
        f.ctx.repos.environments.updatePlatformBindings(source.id, { maintenance: { state: 'active', mode: 'application',
          updatedAt: '2026-11-01T00:01:00Z', workloads: { web: { serviceId: 'web-id', workloadKind: 'web' } },
          edge: { hostname, accountId: 'account', zoneId: 'zone', routeId: 'route', scriptName: 'maintenance-page', contentHash: 'page-hash' } } });
      }
      return { ok: true, data: { applied: true } };
    });
    vi.spyOn(commands, 'createCommandRegistry').mockReturnValue({ get: (name: string) => ({ execute: name === 'hv_apply' ? apply : plan }) } as never);
    return { ...f, run, sourceSpec, enableDaily, route, plan, apply };
  }

  it('moves traffic after the verified final copy when daily backups are enabled before the pause', async () => {
    const f = cutover('both');
    new SpecStore().merge(f.project, { environments: { target: { storage: { files: { automatedBackups: true } } } } });
    expect(await f.migrate({ refreshData: true, copyData: true })).toMatchObject({ status: 'migrated' });
    vi.mocked(transfer.runTransferJob).mockClear();
    expect(await f.run()).toMatchObject({ ok: true, data: { status: 'needs_cutover_approval' } });
    expect(f.apply).not.toHaveBeenCalled();
    f.enableDaily();
    expect(await f.run({ confirmCutover: true })).toMatchObject({ ok: true, data: { status: 'cut_over' } });
    expect(f.current()).toMatchObject({ copyAttempt: { status: 'complete' }, database: { match: true },
      storage: [{ name: 'files', files: 2, match: true, downloadVerifiedFor: expect.any(String) }] });
    expect(f.current().finalCopy).toMatchObject({ copyAttemptId: f.current().copyAttempt!.id });
    expect(vi.mocked(transfer.runTransferJob).mock.calls.map(([, job]) => job.purpose)).toEqual(['database', 'storage']);
    expect(f.route.forwarded).toBe(true);
  });

  it('does not use an older approval that promised backup coverage to start a cutover under the new terms', async () => {
    const f = cutover();
    const result = await f.run({ confirmCutover: true, backupReviewId: 'earlier-review' });
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringMatching(/review.*cutover/i) } });
    expect(f.sourceSpec().maintenance).toBeUndefined();
    expect(f.apply).not.toHaveBeenCalled();
    expect(transfer.runTransferJob).not.toHaveBeenCalled();
  });

  it('finishes the verified copy and forwards traffic if the source gains daily backups during transfer', async () => {
    const f = cutover();
    vi.mocked(transfer.runTransferJob).mockImplementationOnce(async () => {
      expect(f.sourceSpec().maintenance?.page).toBe('active');
      expect(f.route.forwarded).toBe(false);
      f.enableDaily();
      return successfulDatabase as never;
    });
    expect(await f.run({ confirmCutover: true })).toMatchObject({ ok: true, data: { status: 'cut_over' } });
    expect(f.current().finalCopy).toMatchObject({ copyAttemptId: f.current().copyAttempt!.id });
    expect(transfer.runTransferJob).toHaveBeenCalledTimes(1);
    expect(f.route.forwarded).toBe(true);
  });

  it('resumes the approved cutover after target infrastructure becomes ready', async () => {
    const f = cutover();
    f.enableDaily();
    let waiting = true;
    vi.mocked(launch.launchEnvironment).mockImplementation(async (_ctx, params) => {
      if (params.stopAfter === 'infrastructure' && waiting) {
        waiting = false;
        return { status: 'pending', receipts: [], message: 'Target infrastructure is still settling.' };
      }
      return params.stopAfter ? { status: 'ready', stage: params.stopAfter } as never : { status: 'live', urls: {} } as never;
    });
    const approved = { confirmCutover: true };
    expect(await f.run(approved)).toMatchObject({ ok: true, data: { status: 'pending' } });
    expect(transfer.runTransferJob).not.toHaveBeenCalled();
    expect(await f.run(approved)).toMatchObject({ ok: true, data: { status: 'cut_over' } });
    expect(transfer.runTransferJob).toHaveBeenCalledTimes(1);
  });

  it('stops before releasing if the source pause changes during the final transfer', async () => {
    const f = cutover();
    vi.mocked(transfer.runTransferJob).mockImplementationOnce(async () => {
      const source = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'source')!;
      f.ctx.repos.environments.updatePlatformBindings(source.id, { maintenance: {
        ...parseEnvironmentMaintenanceBinding(source), updatedAt: '2026-11-02T00:01:00Z',
      } });
      return successfulDatabase as never;
    });
    expect(await f.run({ confirmCutover: true })).toMatchObject({ ok: false });
    expect(f.releaseCalls()).toHaveLength(0);
    expect(f.route.forwarded).toBe(false);
  });

  it('waits for a previous cutover command that can still write the destination database', async () => {
    const f = cutover();
    const target = f.ctx.repos.environments.findById(f.target.id)!;
    f.ctx.repos.environments.updatePlatformBindings(target.id, { engine: { ...target.platformBindings.engine as engine.EngineBinding,
      releaseRun: { cutoverReleaseId: 'earlier-copy', image: 'prior-image', startedAt: oldCopiedAt },
    } });
    vi.spyOn(engine, 'reconcileCutoverReleaseCommand').mockResolvedValueOnce({ pending: 'The earlier command is still running.' }).mockResolvedValue({ done: true });
    const approved = { confirmCutover: true };
    expect(await f.run(approved)).toMatchObject({ ok: true, data: { status: 'pending' } });
    expect(transfer.runTransferJob).not.toHaveBeenCalled();
    expect(await f.run(approved)).toMatchObject({ ok: true, data: { status: 'cut_over' } });
    expect(transfer.runTransferJob).toHaveBeenCalledTimes(1);
  });

  it('keeps the verified final transfer when target launch is pending and the cutover is resumed twice', async () => {
    const f = cutover();
    const approved = { confirmCutover: true };
    const releaseAttempts: string[] = [];
    vi.mocked(launch.launchEnvironment).mockImplementation(async (_ctx, params) => {
      if (params.stopAfter) return { status: 'ready', phase: params.stopAfter, infrastructureRounds: 0 };
      releaseAttempts.push(f.current().copyAttempt!.id);
      expect(params.cutoverReleaseId).toBe(f.current().copyAttempt!.id);
      return releaseAttempts.length === 1
        ? { status: 'pending', receipts: [], message: 'Target launch is still settling.' }
        : { status: 'live', urls: {}, releases: [], infrastructureRounds: 0 };
    });
    expect(await f.run(approved)).toMatchObject({ ok: true, data: { status: 'pending' } });
    const verified = f.current().copyAttempt!;
    expect(verified.status).toBe('complete');
    expect(f.sourceSpec().domainTarget).toBeUndefined();
    expect(f.route.forwarded).toBe(false);
    expect(await f.migrate()).toMatchObject({ status: 'blocked', message: expect.stringContaining('cutover=true') });
    new SpecStore().merge(f.project, { environments: { other: { hosting: { provider: 'railway' }, services: {} } } });
    f.ctx.repos.environments.create({ projectId: f.project.id, name: 'other', platformBindings: {} });
    expect(await f.migrate({ from: 'other' })).toMatchObject({ status: 'blocked' });
    expect(f.current().finalCopy?.copyAttemptId).toBe(verified.id);
    expect(await f.run(approved)).toMatchObject({ ok: true, data: { status: 'cut_over' } });
    expect(await f.run(approved)).toMatchObject({ ok: true, data: { status: 'cut_over' } });
    expect(transfer.runTransferJob).toHaveBeenCalledTimes(1);
    expect(releaseAttempts).toEqual([verified.id, verified.id]);
    expect(f.current().finalCopy?.copyAttemptId).toBe(verified.id);
    expect(f.route.forwarded).toBe(true);
    expect(f.apply).toHaveBeenCalledTimes(2); // One pause and one route switch.
  });

  it.each(['source pause', 'destination database', 'selected buckets'] as const)(
    'cannot resume a pending release with the previous verified copy after the %s changes', async change => {
      const f = cutover();
      const approved = { confirmCutover: true };
      vi.mocked(launch.launchEnvironment).mockImplementation(async (_ctx, params) => params.stopAfter
        ? { status: 'ready', phase: params.stopAfter, infrastructureRounds: 0 }
        : { status: 'pending', receipts: [], message: 'Target launch is still settling.' });
      expect(await f.run(approved)).toMatchObject({ ok: true, data: { status: 'pending' } });
      if (change === 'source pause') {
        const source = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'source')!;
        f.ctx.repos.environments.updatePlatformBindings(source.id, { maintenance: {
          ...parseEnvironmentMaintenanceBinding(source), updatedAt: '2026-11-02T00:01:00Z',
        } });
      } else if (change === 'destination database') {
        const target = f.ctx.repos.environments.findById(f.target.id)!;
        const binding = target.platformBindings.engine as engine.EngineBinding;
        f.ctx.repos.environments.updatePlatformBindings(target.id, { engine: {
          ...binding, database: { instanceName: 'replacement-db' },
        } });
      } else {
        new SpecStore().merge(f.project, { environments: {
          source: { storage: { uploads: { provider: 'fixture-imperative', type: 'bucket', region: 'us-east-1', injectInto: [] } } },
          target: { storage: { uploads: { provider: 'gcs', type: 'bucket', region: 'us-central1', injectInto: [] } } },
        } });
        const source = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'source')!;
        f.ctx.repos.environments.updatePlatformBindings(source.id, { storage: { uploads: {
          provider: 'fixture-imperative', externalId: 'source-files', instanceScope: { projectId: 'fixture', environmentId: 'source' },
        } } });
        const target = f.ctx.repos.environments.findById(f.target.id)!;
        f.ctx.repos.environments.updatePlatformBindings(target.id, { engine: { ...target.platformBindings.engine as engine.EngineBinding, storage: ['uploads'] } });
      }
      vi.mocked(launch.launchEnvironment).mockImplementation(async (_ctx, params) => params.stopAfter
        ? { status: 'ready', phase: params.stopAfter, infrastructureRounds: 0 }
        : { status: 'live', urls: {}, releases: [], infrastructureRounds: 0 });
      expect(await f.run(approved)).toMatchObject({ ok: false, error: { message: expect.stringContaining('refreshData=true') } });
      expect(transfer.runTransferJob).toHaveBeenCalledTimes(1);
      expect(f.releaseCalls()).toHaveLength(1);
      expect(f.sourceSpec().domainTarget).toBeUndefined();
      expect(f.route.forwarded).toBe(false);
      expect(f.apply).toHaveBeenCalledTimes(1);
      expect(await f.run()).toMatchObject({ ok: true, data: { status: 'needs_cutover_approval', steps: expect.arrayContaining([expect.stringContaining('refreshData=true')]) } });
      expect(await f.run({ ...approved, refreshData: true })).toMatchObject({ ok: true, data: { status: 'cut_over' } });
      expect(transfer.runTransferJob).toHaveBeenCalledTimes(change === 'selected buckets' ? 3 : 2);
    });

  it.each([
    { legacy: false, routeRequested: true }, { legacy: true, routeRequested: true }, { legacy: true, routeRequested: false },
  ])('reviews and reuses the final copy (legacy $legacy, route requested $routeRequested)', async ({ legacy, routeRequested }) => {
    const f = cutover(legacy ? 'both' : 'database');
    if (legacy) {
      new SpecStore().merge(f.project, { environments: { target: { storage: { files: { automatedBackups: true } } } } });
      expect(await f.migrate({ refreshData: true, copyData: true })).toMatchObject({ status: 'migrated' });
      vi.mocked(transfer.runTransferJob).mockClear();
    }
    f.route.pending = true;
    expect(await f.run({ confirmCutover: true })).toMatchObject({ ok: true, data: { status: 'pending' } });
    const attempts = f.apply.mock.calls.length;
    if (!routeRequested) {
      // Older cutovers could wait after recording the final copy but before requesting the route.
      const store = new SpecStore();
      const spec = store.get(f.project)!.spec;
      delete spec.environments.source!.domainTarget;
      spec.environments.source!.maintenance!.page = 'active';
      store.replace(f.project, spec);
    }
    if (legacy) {
      const destination = f.ctx.repos.environments.findById(f.target.id)!;
      const binding = destination.platformBindings.engine as engine.EngineBinding;
      const migration = binding.migration!;
      const storage = migration.storage!.map(bucket => ({ ...bucket, firstVerifiedAt: oldCopiedAt }));
      const { continuation: _newFormat, ...oldReceipt } = migration.finalCopy!;
      const finalCopy = { ...oldReceipt, backupReviewId: 'earlier-review',
        dataFingerprint: canonicalJsonSha256({ database: migration.database, storage }) };
      f.ctx.repos.environments.updatePlatformBindings(f.target.id, { engine: { ...binding, migration: { ...migration, storage, finalCopy } } });
    }
    const receipt = f.current().finalCopy;
    f.enableDaily();
    f.route.pending = false;
    const legacyInput = legacy ? { backupReviewId: 'earlier-review' } : {};
    expect(await f.run(legacyInput)).toMatchObject({ ok: true, data: { status: 'needs_cutover_approval' } });
    expect(f.apply).toHaveBeenCalledTimes(attempts);
    expect(f.route.forwarded).toBe(false);
    expect(await f.run({ confirmCutover: true })).toMatchObject({ ok: true, data: { status: 'cut_over' } });
    expect(f.current().finalCopy).toEqual(receipt);
    expect(transfer.runTransferJob).toHaveBeenCalledTimes(legacy ? 2 : 1);
    expect(f.route.forwarded).toBe(true);
  });

  it('keeps a pending route paused when a new application bucket is missing from the saved final copy', async () => {
    const f = cutover();
    f.route.pending = true;
    expect(await f.run({ confirmCutover: true })).toMatchObject({ ok: true, data: { status: 'pending' } });
    const receipt = f.current().finalCopy;
    const applies = f.apply.mock.calls.length;
    new SpecStore().merge(f.project, { environments: {
      source: { storage: { uploads: { provider: 'fixture-imperative', type: 'bucket', region: 'us-east-1', injectInto: [] } } },
      target: { storage: { uploads: { provider: 'gcs', type: 'bucket', region: 'us-central1', injectInto: [] } } },
    } });
    const source = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'source')!;
    f.ctx.repos.environments.updatePlatformBindings(source.id, { storage: { uploads: {
      provider: 'fixture-imperative', externalId: 'app-uploads', instanceScope: { projectId: 'fixture', environmentId: 'source' },
    } } });
    const destination = f.ctx.repos.environments.findById(f.target.id)!;
    const binding = destination.platformBindings.engine as engine.EngineBinding;
    f.ctx.repos.environments.updatePlatformBindings(f.target.id, { engine: { ...binding, storage: ['uploads'] } });
    f.route.pending = false;
    const incompleteCopy = { ok: false, error: { message: expect.stringMatching(/copy|evidence/i) } };
    expect(await f.run({ confirmCutover: true })).toMatchObject(incompleteCopy);
    const preview = await f.run();
    expect(preview).toMatchObject(incompleteCopy);
    expect(f.route.forwarded).toBe(false);
    expect(f.apply).toHaveBeenCalledTimes(applies);
    expect(f.current().finalCopy).toEqual(receipt);
    expect(transfer.runTransferJob).toHaveBeenCalledTimes(1);
  });

  it('requires a fresh plan if the source spec changes while planning the route', async () => {
    const f = cutover();
    f.route.pending = true;
    expect(await f.run({ confirmCutover: true })).toMatchObject({ ok: true, data: { status: 'pending' } });
    const attempts = f.apply.mock.calls.length;
    f.route.pending = false;
    f.plan.mockImplementationOnce(async () => {
      f.enableDaily();
      return { ok: true, data: { planId: 'new-source-plan', actions: [{ id: 'maintenance:source:traffic', type: 'update' }] } };
    });
    expect(await f.run({ confirmCutover: true })).toMatchObject({ ok: false, error: { message: expect.stringMatching(/configuration changed.*traffic/i) } });
    expect(await f.run()).toMatchObject({ ok: true, data: { status: 'needs_cutover_approval' } });
    expect(f.apply).toHaveBeenCalledTimes(attempts);
    expect(f.route.forwarded).toBe(false);
  });

  it('observes a live route after a backup setting changes without copying or applying again', async () => {
    const f = cutover();
    expect(await f.run({ confirmCutover: true })).toMatchObject({ ok: true, data: { status: 'cut_over' } });
    const attempts = f.apply.mock.calls.length;
    const launches = vi.mocked(launch.launchEnvironment).mock.calls.length;
    const copy = f.current().finalCopy;
    f.enableDaily();
    expect(await f.run()).toMatchObject({ ok: true, data: { status: 'cut_over', message: expect.stringMatching(/already forwards/i) } });
    expect(f.apply).toHaveBeenCalledTimes(attempts);
    expect(launch.launchEnvironment).toHaveBeenCalledTimes(launches);
    expect(transfer.runTransferJob).toHaveBeenCalledTimes(1);
    expect(f.current().finalCopy).toEqual(copy);
  });
});

describe.each(['database', 'files', 'both'] as const)('%s refresh attempts', (kind) => {
  it.each(['failure', 'interruption'] as const)('blocks reuse and cutover after a partial %s and permits a fresh copy', async (outcome) => {
    const f = fixture(kind);
    let beforeDestruction: unknown;
    vi.mocked(transfer.runTransferJob).mockImplementation(async (_context, job) => {
      if (kind === 'both' && job.purpose === 'database') return successfulDatabase as any;
      beforeDestruction = structuredClone(f.current());
      if (outcome === 'interruption') throw new Error('Transfer interrupted after replacing target data');
      return { ok: false, error: 'Transfer failed after replacing target data' } as any;
    });
    const refresh = f.migrate({ copyData: true, refreshData: true });
    if (outcome === 'interruption') await expect(refresh).rejects.toThrow('Transfer interrupted');
    else await expect(refresh).resolves.toMatchObject({ status: 'blocked' });
    expect(f.releaseCalls()).toHaveLength(0);
    const transfersAfterFailure = vi.mocked(transfer.runTransferJob).mock.calls.length;
    await expect(f.migrate()).resolves.toMatchObject({ status: 'blocked', message: expect.stringContaining('refreshData=true') });
    await expect(f.migrate({ cutover: true })).resolves.toMatchObject({ status: 'blocked' });
    await expect(f.migrate({ verifyOnly: true })).resolves.toMatchObject({ status: 'blocked' });
    expect(f.releaseCalls()).toHaveLength(0);
    expect(transfer.runTransferJob).toHaveBeenCalledTimes(transfersAfterFailure);
    expect(beforeDestruction).toMatchObject({ copyAttempt: { id: expect.any(String), status: 'incomplete' }, previousCopy: { copiedAt: oldCopiedAt } });
    expect(f.current()).not.toHaveProperty('copiedAt');
    expect(f.current()).not.toHaveProperty('database');
    expect(f.current()).not.toHaveProperty('storage');

    vi.mocked(transfer.runTransferJob).mockImplementation(async (_context, job) => (job.purpose === 'database' ? successfulDatabase : successfulStorage) as any);
    await expect(f.migrate({ copyData: true, refreshData: true })).resolves.toMatchObject({ status: 'migrated' });
    expect(f.current()).toMatchObject({ copyAttempt: { status: 'complete' }, previousCopy: { copiedAt: oldCopiedAt } });
    expect(f.current().copiedAt).not.toBe(oldCopiedAt);
    const transfersAfterRecovery = vi.mocked(transfer.runTransferJob).mock.calls.length;
    await expect(f.migrate()).resolves.toMatchObject({ status: 'migrated', dataCopiedAt: f.current().copiedAt });
    expect(transfer.runTransferJob).toHaveBeenCalledTimes(transfersAfterRecovery);
  });
});

describe('data-only rehearsals', () => {
  function rehearsal() {
    const f = fixture('both');
    f.ctx.repos.environments.updatePlatformBindings(f.target.id, { engine: {
      kind: 'opentofu', database: { instanceName: 'target-db' }, storage: ['files'],
    } });
    vi.spyOn(engine, 'planInfrastructureEngine').mockResolvedValue({
      environmentName: 'target', planRunId: 'fixture', specRevision: 1, actions: [], confirmActions: [], warnings: [],
    });
    const command = commands.createCommandRegistry(f.ctx);
    const run = (copyOnly: string, options = {}) => command.execute('hv_migrate', {
      project: f.project.id, from: 'source', to: 'target', copyOnly, ...options,
    });
    const preview = async () => {
      const result = await run('preview');
      const data = result.ok ? result.data : undefined;
      if (!data || typeof data !== 'object' || !('confirmCopyOnly' in data) || typeof data.confirmCopyOnly !== 'string') {
        throw new Error('Missing data-only review');
      }
      expect(result).toMatchObject({ data: { status: 'needs_copy_approval', storage: ['files'],
        message: expect.stringMatching(/replace.*without releasing/i) },
        agentInstruction: { message: expect.stringContaining(`copyOnly="${data.confirmCopyOnly}"`) } });
      return data.confirmCopyOnly;
    };
    return { ...f, run, preview };
  }

  it('reviews, verifies and records the copy without importing settings or releasing, including on replay', async () => {
    const f = rehearsal();
    const approval = await f.preview();
    expect(transfer.runTransferJob).not.toHaveBeenCalled();
    const result = await f.run(approval);
    expect(result).toMatchObject({ ok: true, data: { status: 'copied', target: 'target',
      database: { tables: 1, rows: '1', match: true }, storage: [{ name: 'files', files: 2, bytes: 40, match: true }] } });
    const completed = f.current();
    expect(completed.copyAttempt?.status).toBe('complete');
    expect(completed.release).toBeUndefined();
    expect(await f.run(approval)).toMatchObject({ ok: false, error: { message: expect.stringMatching(/preview/) } });
    expect(f.current()).toEqual(completed);
    expect(transfer.runTransferJob).toHaveBeenCalledTimes(2);
    const replacement = await f.preview();
    expect(replacement).not.toBe(approval);
    expect(await f.run(replacement)).toMatchObject({ ok: true, data: { status: 'copied' } });
    expect(await f.run(replacement)).toMatchObject({ ok: false });
    expect(f.current().copyAttempt?.id).not.toBe(completed.copyAttempt?.id);
    expect(transfer.runTransferJob).toHaveBeenCalledTimes(4);
    expect(f.ctx.repos.environments.findById(f.target.id)?.platformBindings.engine).not.toHaveProperty('importedSecrets');
    expect(repoSource.repositorySourceArchive).not.toHaveBeenCalled();
    expect(launch.launchEnvironment).not.toHaveBeenCalled();
  });

  it('rejects other approvals and unsettled infrastructure before starting a transfer', async () => {
    const f = rehearsal();
    for (const options of [{ importSecrets: true }, { copyData: true }, { cutover: true }, { confirmRelease: 'abc' }, { verifyOnly: true }]) {
      expect(await f.run('preview', options)).toMatchObject({ ok: false, error: { message: expect.stringMatching(/copyOnly/) } });
    }
    vi.mocked(engine.planInfrastructureEngine).mockResolvedValue({ blocked: ['Storage access unavailable'] });
    expect(await f.run('preview')).toMatchObject({ ok: false, error: { message: 'Storage access unavailable' } });
    expect(transfer.runTransferJob).not.toHaveBeenCalled();
    expect(launch.launchEnvironment).not.toHaveBeenCalled();
  });

  it('requires an approved refresh after a mismatched file and never queues a release', async () => {
    const f = rehearsal();
    const mismatch = { ...successfulStorage, differences: 1 };
    vi.mocked(transfer.runTransferJob).mockResolvedValueOnce(successfulDatabase).mockResolvedValueOnce(mismatch);
    const approval = await f.preview();
    expect(await f.run(approval)).toMatchObject({ ok: false, error: {
      message: expect.stringMatching(/The copied files in files do not match the source.*partial.*copyOnly="preview"/),
    } });
    expect(f.current().copyAttempt?.status).toBe('incomplete');
    expect(f.current().release).toBeUndefined();
    expect(await f.run(approval)).toMatchObject({ ok: false, error: { message: expect.stringContaining('copyOnly="preview"') } });
    expect(await f.preview()).not.toBe(approval);
    expect(transfer.runTransferJob).toHaveBeenCalledTimes(2);
    expect(launch.launchEnvironment).not.toHaveBeenCalled();
  });

  it('rejects a destination database replacement after the preview', async () => {
    const f = rehearsal();
    const approval = await f.preview();
    f.ctx.repos.environments.updatePlatformBindings(f.target.id, { engine: {
      kind: 'opentofu', database: { instanceName: 'other-db' }, storage: ['files'],
    } });
    expect(await f.run(approval)).toMatchObject({ ok: false, error: { message: expect.stringContaining('copyOnly="preview"') } });
    expect(transfer.runTransferJob).not.toHaveBeenCalled();
  });

  it('does not certify a replacement database when a binding changes during the last transfer', async () => {
    const f = rehearsal();
    const approval = await f.preview();
    vi.mocked(transfer.runTransferJob).mockResolvedValueOnce(successfulDatabase).mockImplementationOnce(async () => {
      f.ctx.repos.environments.updatePlatformBindings(f.target.id, { engine: {
        kind: 'opentofu', database: { instanceName: 'other-db' }, storage: ['files'], migration: f.current(),
      } });
      return successfulStorage;
    });
    expect(await f.run(approval)).toMatchObject({ ok: false });
    expect(f.current().copyAttempt?.status).toBe('incomplete');
    expect(f.current().copiedAt).toBeUndefined();
  });

  it('binds the CLI approval to the selected source bucket even when its logical name is unchanged', async () => {
    const f = rehearsal();
    const approval = await f.preview();
    const cli = await parseCliInvocation(commands.createCommandRegistry(f.ctx),
      ['migrate', '--from', 'source', '--to', 'target', '--copy-only', approval], async () => '');
    expect(cli.command?.id).toBe('hv_migrate');
    expect(cli.input).toEqual({ from: 'source', to: 'target', copyOnly: approval });
    const source = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'source');
    if (!source) throw new Error('Missing source fixture');
    f.ctx.repos.environments.updatePlatformBindings(source.id, { storage: {
      files: { provider: 'fixture-imperative', externalId: 'other-files', instanceScope: { projectId: 'fixture', environmentId: 'source' } },
    } });
    expect(await f.run(approval)).toMatchObject({ ok: false, error: { message: expect.stringContaining('copyOnly="preview"') } });
    expect(transfer.runTransferJob).not.toHaveBeenCalled();
  });

  it('keeps a pending release separate from a replacement preview', async () => {
    const f = fixture('database');
    const before = f.current();
    vi.spyOn(engine, 'planInfrastructureEngine').mockResolvedValue({
      environmentName: 'target', planRunId: 'fixture', specRevision: 1, actions: [], confirmActions: [], warnings: [],
    });
    expect(await f.migrate({ copyOnly: 'preview' })).toMatchObject({ status: 'needs_copy_approval' });
    expect(f.current()).toEqual(before);
    expect(launch.launchEnvironment).not.toHaveBeenCalled();
    expect(transfer.runTransferJob).not.toHaveBeenCalled();
  });

  it('refuses the first copy while a fixed worker could write to the destination', async () => {
    const f = rehearsal();
    new SpecStore().merge(f.project, { environments: { target: { services: { worker: { workloadKind: 'worker', public: false } } } } });
    expect(await f.run('preview')).toMatchObject({ ok: false, error: { message: expect.stringContaining('workerPaused') } });
    expect(transfer.runTransferJob).not.toHaveBeenCalled();
  });
});

describe('read-only migration comparisons', () => {
  function comparison() {
    const f = fixture('files');
    const command = commands.createCommandRegistry(f.ctx);
    const run = (options = {}) => command.execute('hv_migrate', {
      project: f.project.id, from: 'source', to: 'target', verifyOnly: true, ...options,
    });
    return { ...f, run, store: new SpecStore() };
  }

  it.each(['source route', 'other source route', 'incoming handoff', 'target hostname'] as const)(
    'compares a routed copy without preparing or releasing the app (%s)', async route => {
      const f = comparison();
      const hostname = 'source.example.com';
      if (route === 'source route' || route === 'other source route') {
        const services = { web: { workloadKind: 'web', public: true } };
        const site = route === 'source route' ? 'source' : 'other';
        f.store.merge(f.project, { environments: { [site]: { services, hosting: { provider: 'cloudrun' },
          domain: site + '.example.com', domainTarget: { environment: 'target', service: 'web' },
          maintenance: { enabled: true, mode: 'application', page: 'off' } }, target: { services } } });
      } else {
        const key = route === 'incoming handoff' ? 'domainHandoffIncoming' : 'edgeDomain';
        f.ctx.repos.environments.updatePlatformBindings(f.target.id, { [key]: { hostname, fromEnvironment: 'source', service: 'web' } });
      }
      const saved = f.ctx.repos.environments.findById(f.target.id)!.platformBindings;
      // Releasing the app would require a review of imported settings. The file comparison only needs the bucket bindings.
      const binding = { ...saved.engine as engine.EngineBinding };
      delete binding.importedSecrets;
      f.ctx.repos.environments.updatePlatformBindings(f.target.id, { engine: binding });
      const before = f.ctx.repos.environments.findById(f.target.id)!.platformBindings;
      const spec = f.store.get(f.project);
      expect(await f.run()).toMatchObject({ ok: true, data: { status: 'verified', storage: [{ name: 'files', match: true }] } });
      expect(await f.run({ verifyOnly: false, refreshData: true, copyData: true })).toMatchObject({ ok: false, error: { message: expect.stringMatching(/traffic|hostname/i) } });
      expect(transfer.runTransferJob).toHaveBeenCalledTimes(1);
      expect(vi.mocked(transfer.runTransferJob).mock.calls[0]![1].script).toBe(transfer.storageCheckScript());
      expect(launch.launchEnvironment).not.toHaveBeenCalled();
      expect(f.ctx.repos.environments.findById(f.target.id)!.platformBindings).toEqual(before);
      expect(f.store.get(f.project)).toEqual(spec);
    });

  it.each([{ cutover: true, confirmCutover: true }, { copyData: true, refreshData: true }, { importSecrets: true }])(
    'rejects a comparison combined with write options %j', async options => {
      const f = comparison();
      const before = f.store.get(f.project);
      expect(await f.run(options)).toMatchObject({ ok: false, error: { message: expect.stringMatching(/separately/i) } });
      expect(f.store.get(f.project)).toEqual(before);
      expect(launch.launchEnvironment).not.toHaveBeenCalled();
      expect(transfer.runTransferJob).not.toHaveBeenCalled();
    });

  it('reports changes on a live target without directing another copy', async () => {
    const f = comparison();
    f.ctx.repos.environments.updatePlatformBindings(f.target.id, {
      edgeDomain: { hostname: 'source.example.com', fromEnvironment: 'source', service: 'web' },
    });
    vi.mocked(transfer.runTransferJob).mockResolvedValue({ ...successfulStorage, differences: 1 } as never);
    const result = await f.run();
    expect(result).toMatchObject({ ok: true, data: { status: 'differs', storage: [{ differences: 1 }] } });
    expect(result.hint).not.toContain('refreshData');
  });

  it('leaves a missing target undeclared when asked for a comparison', async () => {
    const f = comparison();
    const before = f.store.get(f.project);
    expect(await f.run({ to: 'future-target' })).toMatchObject({ ok: false, error: { message: expect.stringMatching(/copied|copy/i) } });
    expect(f.store.get(f.project)).toEqual(before);
    expect(f.ctx.repos.environments.findByProjectAndName(f.project.id, 'future-target')).toBeNull();
    expect(launch.launchEnvironment).not.toHaveBeenCalled();
    expect(transfer.runTransferJob).not.toHaveBeenCalled();
  });

  it.each(['aws', 'azure'])('keeps data comparison out of the %s setup workflow', async provider => {
    const f = comparison();
    f.store.merge(f.project, { environments: { target: { hosting: { provider } } } });
    expect(await f.run()).toMatchObject({ ok: false, error: { message: expect.stringMatching(/data comparisons.*Google Cloud/i) } });
    f.store.merge(f.project, { environments: { unprovisioned: { hosting: { provider }, services: { web: {} } } } });
    expect(await f.run({ to: 'unprovisioned' })).toMatchObject({ ok: false, error: { message: expect.stringMatching(/data comparisons.*Google Cloud/i) } });
    expect(launch.launchEnvironment).not.toHaveBeenCalled();
    expect(engine.resolveEngineContext).not.toHaveBeenCalled();
    expect(transfer.runTransferJob).not.toHaveBeenCalled();
  });
});

describe('copy evidence preservation', () => {
  it('raises the dedicated target major to the observed source major while preserving its other settings', async () => {
    const f = fixture('database');
    const store = new SpecStore();
    const settings = { placement: 'dedicated', version: 16, size: 'small', deletionProtection: false };
    store.merge(f.project, { environments: { target: { database: settings } } });
    vi.mocked(access.acquireManagedDatabaseAccess).mockResolvedValue({ ok: true, lease: {
      query: async () => ({ success: true, rows: [{ version: '180001', tables: '1', rows: '1' }] }),
      release: async () => ({ status: 'no_op' }),
    } } as never);
    const before = store.get(f.project)!;
    const review = await f.migrate({ refreshData: true });
    expect(store.get(f.project)).toEqual(before);
    expect(review.status).toBe('needs_setup_approval');
    if (review.status !== 'needs_setup_approval') throw new Error('Expected a setup review');
    vi.mocked(launch.launchEnvironment).mockClear();
    expect(await f.migrate({ refreshData: true, confirmSetup: review.confirmSetup })).toMatchObject({ status: 'setup_saved' });
    expect(launch.launchEnvironment).not.toHaveBeenCalled();
    expect(store.get(f.project)!.spec.environments.target!.database).toMatchObject({ ...settings, version: 18 });
    expect(transfer.runTransferJob).not.toHaveBeenCalled();
  });

  it('never proposes a version for a target whose server exists without a recorded one, even when the source is older', async () => {
    const f = fixture('database');
    const store = new SpecStore();
    // Set up before versions were recorded: the server exists and runs what such servers run.
    store.merge(f.project, { environments: { target: { database: { placement: 'dedicated', size: 'small', deletionProtection: false, version: null } } } } as never);
    expect(store.get(f.project)!.spec.environments.target!.database).not.toHaveProperty('version');
    expect((f.ctx.repos.environments.findById(f.target.id)!.platformBindings.engine as engine.EngineBinding).database).toBeTruthy();
    vi.mocked(access.acquireManagedDatabaseAccess).mockResolvedValue({ ok: true, lease: {
      query: async () => ({ success: true, rows: [{ version: '150004', tables: '1', rows: '1' }] }),
      release: async () => ({ status: 'no_op' }),
    } } as never);
    const before = store.get(f.project)!;
    expect((await f.migrate({ refreshData: true })).status).not.toBe('needs_setup_approval');
    expect(store.get(f.project)).toEqual(before);
  });

  it('reviews a release for an older copy with no recorded release commit', async () => {
    const f = fixture('database');
    const stored = f.ctx.repos.environments.findById(f.target.id)!;
    const original = stored.platformBindings.engine as engine.EngineBinding;
    f.ctx.repos.environments.updatePlatformBindings(f.target.id, { engine: { ...original, migration: { ...f.current(), release: undefined } } });
    const review = await f.migrate();
    if (review.status !== 'needs_release_approval') throw new Error('Expected an exact release review for an older receipt');
    expect(f.releaseCalls()).toHaveLength(0);
    expect(await f.migrate({ confirmRelease: review.confirmRelease })).toMatchObject({ status: 'migrated' });
    expect(f.releaseCalls()[0]?.[1].releaseCommit).toBe('a'.repeat(40));
    expect(transfer.runTransferJob).not.toHaveBeenCalled();
  });

  it('reuses an unchanged completed copy and preserves it while fresh approval is pending', async () => {
    const f = fixture('database');
    await expect(f.migrate()).resolves.toMatchObject({ status: 'migrated', dataCopiedAt: oldCopiedAt });
    await expect(f.migrate({ refreshData: true })).resolves.toMatchObject({ status: 'needs_copy_approval' });
    expect(f.current().copiedAt).toBe(oldCopiedAt);
    expect(transfer.runTransferJob).not.toHaveBeenCalled();
  });

  it('keeps an overlapping refresh out of the destination until its current copy finishes', async () => {
    const f = fixture('database');
    let finish!: (value: typeof successfulDatabase) => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    vi.mocked(transfer.runTransferJob).mockImplementationOnce(async () => {
      entered();
      return await new Promise<any>((resolve) => { finish = resolve; });
    });
    const original = f.migrate({ copyData: true, refreshData: true });
    await started;
    try {
      expect(await f.migrate({ copyData: true, refreshData: true })).toMatchObject({ status: 'blocked' });
      expect(transfer.runTransferJob).toHaveBeenCalledTimes(1);
    } finally {
      finish(successfulDatabase);
      await original;
    }
    expect(f.current().copyAttempt?.status).toBe('complete');
  });

  it('requires native cleanup evidence before retrying an interrupted job in a new invocation', async () => {
    const f = fixture('database');
    const resources = { gcpProjectId: 'fixture-project', region: 'us-central1', jobId: 'hv-migrate-database-abc123', secretIds: [] };
    vi.mocked(transfer.runTransferJob).mockImplementationOnce(async (context) => {
      await context.recordTransferResources!(resources);
      throw new Error('Controller disconnected with a native execution pending');
    });
    await expect(f.migrate({ copyData: true, refreshData: true })).rejects.toThrow('Controller disconnected');
    const observe = vi.spyOn(transfer, 'verifyTransferResourcesAbsent').mockResolvedValue(false);
    const recover = vi.spyOn(transfer, 'recoverTerminalTransferResources').mockResolvedValue(false);
    // Whatever is run next tries to finish the cleanup: it removes only that transfer's own ended leftovers, so a read-only check may do it too.
    for (const options of [{ copyData: true, refreshData: true }, { cutover: true, confirmCutover: true }, { verifyOnly: true }]) {
      await expect(f.migrate(options)).resolves.toMatchObject({ status: 'blocked', message: expect.stringContaining('previous transfer') });
    }
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({ gcpProjectId: 'fixture-project' }), resources);
    expect(transfer.runTransferJob).toHaveBeenCalledTimes(1);
    expect(f.releaseCalls()).toHaveLength(0);
    expect(recover).toHaveBeenCalledTimes(3);
    recover.mockResolvedValue(true);
    await expect(f.migrate({ copyData: true, refreshData: true })).resolves.toMatchObject({ status: 'migrated' });
    expect(transfer.runTransferJob).toHaveBeenCalledTimes(2);
  });

  it('asks to try again in a few minutes, instead of blocking for good, while an interrupted job may still be settling', async () => {
    const f = fixture('database');
    const started = Date.now();
    const resources = { gcpProjectId: 'fixture-project', region: 'us-central1', jobId: 'hv-migrate-database-0123456789abcdef', secretIds: ['hv-migrate-database-0123456789abcdef-dump-url'], ownershipToken: 'token', recordedAt: started };
    vi.mocked(transfer.runTransferJob).mockImplementationOnce(async (context) => {
      await context.recordTransferResources!(resources);
      throw new Error('Controller disconnected');
    });
    await expect(f.migrate({ copyData: true, refreshData: true })).rejects.toThrow('Controller disconnected');
    // The job is not there. Its creation may still be in flight, so that alone does not clear the record.
    const observe = vi.spyOn(transfer, 'verifyTransferResourcesAbsent').mockResolvedValue(true);
    const recover = vi.spyOn(transfer, 'recoverTerminalTransferResources').mockResolvedValue(false);
    await expect(f.migrate({ copyData: true, refreshData: true })).resolves.toEqual({ status: 'blocked', message: expect.stringMatching(/Try again in 10 minutes; what it left is then removed first\. Nothing new was started\.$/) });
    expect(observe).not.toHaveBeenCalled();
    expect(transfer.runTransferJob).toHaveBeenCalledTimes(1);
    vi.useFakeTimers({ now: started + 10 * 60_000, toFake: ['Date'] });
    recover.mockResolvedValue(true);
    await expect(f.migrate({ copyData: true, refreshData: true })).resolves.toMatchObject({ status: 'migrated' });
  });

  it('does not touch target data when the incomplete attempt cannot be persisted', async () => {
    const f = fixture('database');
    vi.spyOn(f.ctx.repos.environments, 'replacePlatformBindingsIfUnchanged').mockReturnValue(false);
    await expect(f.migrate({ copyData: true, refreshData: true })).resolves.toMatchObject({ status: 'blocked' });
    expect(f.current().copiedAt).toBe(oldCopiedAt);
    expect(transfer.runTransferJob).not.toHaveBeenCalled();
    expect(f.releaseCalls()).toHaveLength(0);
  });

  it.each(['infrastructure', 'release'] as const)('prevents refresh from rewriting data during %s of a reused release', async (pauseAt) => {
    const f = fixture('database');
    let resume!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>((resolve) => { entered = resolve; });
    let paused = false;
    vi.mocked(launch.launchEnvironment).mockImplementation(async (_ctx, params) => {
      if (!paused && (pauseAt === 'infrastructure' ? params.stopAfter === 'infrastructure' : !params.stopAfter)) {
        paused = true;
        entered();
        await new Promise<void>((resolve) => { resume = resolve; });
      }
      return params.stopAfter ? { status: 'ready', stage: params.stopAfter } as any : { status: 'live', urls: {} } as any;
    });
    const older = f.migrate();
    await waiting;
    try {
      await expect(f.migrate({ copyData: true, refreshData: true })).resolves.toMatchObject({ status: 'blocked' });
      expect(transfer.runTransferJob).not.toHaveBeenCalled();
    } finally {
      resume();
    }
    await expect(older).resolves.toMatchObject({ status: 'migrated', dataCopiedAt: oldCopiedAt });
    expect(f.current().copiedAt).toBe(oldCopiedAt);
  });

  it('cannot turn a changed completion snapshot into copy authority', async () => {
    const f = fixture('database');
    const find = f.ctx.repos.environments.findById.bind(f.ctx.repos.environments);
    let armed = false;
    let reads = 0;
    vi.spyOn(f.ctx.repos.environments, 'findById').mockImplementation((id) => {
      const snapshot = find(id);
      if (armed && id === f.target.id && ++reads === 2) {
        armed = false;
        const binding = snapshot!.platformBindings.engine as engine.EngineBinding;
        f.ctx.repos.environments.updatePlatformBindings(id, { engine: { ...binding, migration: {
          ...binding.migration, copiedAt: undefined, database: undefined, storage: undefined,
          copyAttempt: { id: 'newer-attempt', startedAt: new Date().toISOString(), status: 'incomplete' },
        } } });
      }
      return snapshot;
    });
    vi.mocked(transfer.runTransferJob).mockImplementation(async () => { armed = true; return successfulDatabase as any; });
    await expect(f.migrate({ copyData: true, refreshData: true })).resolves.toMatchObject({ status: 'blocked' });
    expect(f.current()).toMatchObject({ copyAttempt: { id: 'newer-attempt', status: 'incomplete' } });
    expect(f.current()).not.toHaveProperty('copiedAt');
    expect(f.releaseCalls()).toHaveLength(0);
  });

  it('reuses a newly completed copy after release fails without copying again', async () => {
    const f = fixture('database');
    vi.mocked(launch.launchEnvironment).mockImplementation(async (_ctx, params) => params.stopAfter
      ? { status: 'ready', stage: params.stopAfter } as any : { status: 'blocked', message: 'Release failed' });
    await expect(f.migrate({ copyData: true, refreshData: true })).resolves.toMatchObject({ status: 'blocked' });
    const completed = structuredClone(f.current());
    expect(completed).toMatchObject({ copyAttempt: { status: 'complete' }, copiedAt: expect.any(String) });
    vi.mocked(launch.launchEnvironment).mockImplementation(async (_ctx, params) => params.stopAfter
      ? { status: 'ready', stage: params.stopAfter } as any : { status: 'live', urls: {} } as any);
    await expect(f.migrate()).resolves.toMatchObject({ status: 'migrated', dataCopiedAt: completed.copiedAt });
    expect(transfer.runTransferJob).toHaveBeenCalledTimes(1);
  });
});

describe('all declared application buckets are required', () => {
  it.each(['source binding', 'source scope', 'target declaration', 'target binding', 'source credentials'] as const)('stops before replacing the database when the %s is missing', async (missing) => {
    const f = fixture('both');
    const store = new SpecStore();
    const spec = store.get(f.project)!.spec;
    const source = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'source')!;
    if (missing === 'source binding') f.ctx.repos.environments.updatePlatformBindings(source.id, { storage: {} });
    if (missing === 'source scope') f.ctx.repos.environments.updatePlatformBindings(source.id, {
      storage: { files: { provider: 's3', externalId: 'source-files', instanceScope: {} } },
    });
    if (missing === 'target declaration') {
      delete spec.environments.target!.storage!.files;
      store.replace(f.project, spec);
    }
    if (missing === 'target binding') f.ctx.repos.environments.updatePlatformBindings(f.target.id, {
      engine: { ...f.target.platformBindings.engine as engine.EngineBinding, storage: [] },
    });
    if (missing === 'source credentials') vi.mocked(adapterFactory.getStorageAdapter).mockResolvedValue({ success: false, error: 'unavailable' } as any);

    await expect(f.migrate({ copyData: true, refreshData: true })).resolves.toMatchObject({ status: 'blocked', message: expect.stringContaining('files') });
    expect(transfer.runTransferJob).not.toHaveBeenCalled();
    expect(f.releaseCalls()).toHaveLength(0);
    expect(f.current().copiedAt).toBe(oldCopiedAt);
    await expect(f.migrate({ verifyOnly: true })).resolves.toMatchObject({ status: 'blocked' });
    expect(transfer.runTransferJob).not.toHaveBeenCalled();
  });

  it('stops before copying when the source binding changes during target preparation', async () => {
    const f = fixture('both');
    const source = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'source')!;
    vi.mocked(launch.launchEnvironment).mockImplementation(async (_ctx, params) => {
      if (params.stopAfter === 'infrastructure') f.ctx.repos.environments.updatePlatformBindings(source.id, { storage: {} });
      return params.stopAfter ? { status: 'ready', stage: params.stopAfter } as any : { status: 'live', urls: {} } as any;
    });
    await expect(f.migrate({ copyData: true, refreshData: true })).resolves.toMatchObject({ status: 'blocked' });
    expect(transfer.runTransferJob).not.toHaveBeenCalled();
  });

  it('keeps target-only and backup buckets outside the copy', async () => {
    const f = fixture('files');
    const store = new SpecStore();
    const spec = store.get(f.project)!.spec;
    const files = spec.environments.source!.storage!.files!;
    spec.environments.source!.storage!.backups = { ...files, purpose: 'backup' };
    spec.environments.target!.storage!.independent = { ...spec.environments.target!.storage!.files! };
    store.replace(f.project, spec);
    const source = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'source')!;
    const tracked = source.platformBindings.storage as Record<string, unknown>;
    f.ctx.repos.environments.updatePlatformBindings(source.id, { storage: { ...tracked, independent: tracked.files } });
    await expect(f.migrate({ refreshData: true })).resolves.toMatchObject({ status: 'needs_copy_approval', storage: ['files'] });
    await expect(f.migrate({ copyData: true, refreshData: true })).resolves.toMatchObject({ status: 'migrated', storage: [{ name: 'files' }] });
    expect(transfer.runTransferJob).toHaveBeenCalledTimes(1);
  });

  it('cannot report a verified comparison after another copy starts', async () => {
    const f = fixture('files');
    vi.mocked(transfer.runTransferJob).mockImplementation(async () => {
      const binding = f.ctx.repos.environments.findById(f.target.id)!.platformBindings.engine as engine.EngineBinding;
      f.ctx.repos.environments.updatePlatformBindings(f.target.id, { engine: { ...binding, migration: {
        from: 'source', copyAttempt: { id: 'newer', startedAt: new Date().toISOString(), status: 'incomplete' },
      } } });
      return successfulStorage as any;
    });
    await expect(f.migrate({ verifyOnly: true })).resolves.toMatchObject({ status: 'blocked' });
  });

  it('refuses to release or cut over using an older file count receipt', async () => {
    const f = fixture('files');
    await expect(f.migrate()).resolves.toMatchObject({ status: 'blocked', message: expect.stringContaining('refreshData=true') });
    await expect(f.migrate({ cutover: true })).resolves.toMatchObject({ status: 'blocked', message: expect.stringContaining('refreshData=true') });
    expect(f.releaseCalls()).toHaveLength(0);
  });

  it('checks the exact native bucket when reusing a completed copy', async () => {
    const f = fixture('files');
    await expect(f.migrate({ copyData: true, refreshData: true })).resolves.toMatchObject({ status: 'migrated' });
    const source = f.ctx.repos.environments.findByProjectAndName(f.project.id, 'source')!;
    f.ctx.repos.environments.updatePlatformBindings(source.id, { storage: { files: {
      provider: 'fixture-imperative', externalId: 'different-bucket', instanceScope: { projectId: 'fixture', environmentId: 'source' },
    } } });
    await expect(f.migrate()).resolves.toMatchObject({ status: 'blocked' });
    expect(f.releaseCalls()).toHaveLength(1);
  });

  it.each([
    { ok: true, differences: 0 },
    { ok: true, comparison: 'download', source: { bytes: 40 }, target: { bytes: 40 }, differences: 0 },
    { ok: true, comparison: 'download', source: { count: 2, bytes: 40 }, target: { count: 2, bytes: 41 }, differences: 0 },
  ])('refuses incomplete or conflicting inventories in both copy and verification', async (result) => {
    const f = fixture('files');
    vi.mocked(transfer.runTransferJob).mockResolvedValue(result as any);
    const checked = await f.migrate({ verifyOnly: true });
    expect(['blocked', 'differs']).toContain(checked.status);
    await expect(f.migrate({ copyData: true, refreshData: true })).resolves.toMatchObject({ status: 'blocked' });
    expect(f.releaseCalls()).toHaveLength(0);
  });
});

it('blocks Railway source environments fail-closed before setup, verifyOnly, copyData, or cutover', async () => {
  const f = fixture('database');
  new SpecStore().merge(f.project, { environments: {
    source: { hosting: { provider: 'railway' }, database: { provider: 'railway' } },
  } });
  const dbAccess = vi.spyOn(access, 'acquireManagedDatabaseAccess');
  for (const options of [{}, { verifyOnly: true }, { copyData: true, refreshData: true }, { cutover: true }, { cutover: true, confirmCutover: true }]) {
    const result = await f.migrate(options);
    expect(result).toMatchObject({ status: 'blocked', message: expect.stringMatching(/Railway.*no longer supported/i) });
  }
  expect(transfer.runTransferJob).not.toHaveBeenCalled();
  expect(launch.launchEnvironment).not.toHaveBeenCalled();
  expect(dbAccess).not.toHaveBeenCalled();
});

it('still finishes pending GCP cleanup for an interrupted Railway transfer so the target lease unblocks', async () => {
  const f = fixture('database');
  new SpecStore().merge(f.project, { environments: {
    source: { hosting: { provider: 'railway' }, database: { provider: 'railway' } },
  } });
  const pending = {
    gcpProjectId: 'fixture-project',
    region: 'us-central1',
    jobId: 'hv-migrate-database-interrupted',
    jobUid: 'uid-1',
    ownershipToken: 'owner-1',
    secretIds: ['hv-migrate-database-interrupted-source-database-url'],
    dump: { bucket: 'hv-staging-bucket', object: 'interrupted.dump', generation: '42' },
    recordedAt: Date.now() - 60 * 60 * 1000,
  };
  const lease = acquireMigrationTargetLease(f.project.id, 'target')!;
  lease.record(pending);
  lease.close();
  vi.spyOn(transfer, 'verifyTransferResourcesAbsent').mockResolvedValueOnce(false);
  const recover = vi.spyOn(transfer, 'recoverTerminalTransferResources').mockResolvedValueOnce(true);

  const result = await f.migrate({});
  expect(result).toMatchObject({
    status: 'blocked',
    message: expect.stringMatching(/Cleaned up the interrupted transfer resources.*Railway.*no longer supported/i),
  });
  expect(recover).toHaveBeenCalledWith(expect.objectContaining({ gcpProjectId: 'fixture-project' }), pending);
  const afterLease = acquireMigrationTargetLease(f.project.id, 'target')!;
  expect(afterLease.pending()).toBeUndefined();
  afterLease.close();
  expect(transfer.runTransferJob).not.toHaveBeenCalled();
  expect(launch.launchEnvironment).not.toHaveBeenCalled();
});

it('fails closed before target provisioning for OpenTofu-managed cutover', async () => {
  const cutoverFixture = fixture('database');
  new SpecStore().merge(cutoverFixture.project, { environments: {
    source: { hosting: { provider: 'cloudrun' } },
  } });
  expect(await cutoverFixture.migrate({ cutover: true })).toMatchObject({
    status: 'blocked',
    message: expect.stringMatching(/Guided cutover is not available.*OpenTofu engine/i),
  });
  expect(launch.launchEnvironment).not.toHaveBeenCalled();
});

it('fails closed before target provisioning for unsupported OpenTofu-managed bucket storage', async () => {
  const bucketFixture = fixture('files');
  new SpecStore().merge(bucketFixture.project, { environments: {
    source: { storage: { files: { provider: 's3', type: 'bucket', region: 'us-east-1', injectInto: [] } } },
  } });
  expect(await bucketFixture.migrate({ copyData: true, refreshData: true })).toMatchObject({
    status: 'blocked',
    message: expect.stringMatching(/Guided bucket migration from s3 storage/i),
  });
  expect(launch.launchEnvironment).not.toHaveBeenCalled();
});

it('fails closed before remote transfer for Cloud SQL sources and local Unix socket database URLs', async () => {
  const sqlFixture = fixture('database');
  new SpecStore().merge(sqlFixture.project, { environments: {
    source: { database: { provider: 'cloudsql', version: 16 } },
  } });
  expect(await sqlFixture.migrate({ copyData: true, refreshData: true })).toMatchObject({
    status: 'blocked',
    message: expect.stringMatching(/Cloud SQL.*local Unix socket proxy/i),
  });
  expect(transfer.runTransferJob).not.toHaveBeenCalled();
});

it('rejects a local Unix socket URL before invoking a remote Cloud Run transfer job', async () => {
  const socketFixture = fixture('database');
  vi.spyOn(access, 'acquireManagedDatabaseAccess').mockResolvedValue({ ok: true, lease: {
    withConnection: async (operation: (url: string) => unknown) => operation('postgresql://user:pw@localhost/app?host=%2Ftmp%2Fhv-cloudsql-123'),
    release: async () => ({ status: 'no_op' }),
  } } as any);
  expect(await socketFixture.migrate({ copyData: true, refreshData: true })).toMatchObject({
    status: 'blocked',
    message: expect.stringMatching(/local address or Unix socket/i),
  });
  expect(transfer.runTransferJob).not.toHaveBeenCalled();
});

