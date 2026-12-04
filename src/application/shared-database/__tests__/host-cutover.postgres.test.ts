import { expect, it, vi } from 'vitest';
import type { MigrationTargetLease } from '../../../adapters/db/migration-target-lease.js';
import { applySwitchToShared } from '../move.js';
import { sharedDatabase, type SharedDatabasePlanRequest } from '../index.js';
import { connectionUrl, databaseCopySecretId } from '../../infrastructure-engine-database.js';
import { ensureTenant, setTenantLoginPassword } from '../../../adapters/providers/database/tenant-database.js';
import { tenantFor } from '../tenancy.js';
import { ADMIN, close, connect, copy, major, ownDatabase, PASSWORD, scalar, servers, tenants, type Database } from '../../__tests__/database-move-copy.fixture.js';
import { POSTGRES_DATABASE_IDENTITY_SQL } from '../../../domain/services/postgres-database-identity.js';
import type { SharedDatabaseCloud } from '../ports.js';
import type { GcpDatabaseBinding } from '../../gcp-database-location.js';

it('restores a dedicated database into its isolated hosted tenant and withholds cleanup until the destination is verified', async () => {
  const region = 'us-central1', project = 'staging-project', ownerProject = 'owner-project', sourceName = 'source-stage', hostName = 'target-prod';
  const child = { id: 'staging', name: 'staging' }, host = { id: 'prod', name: 'production', region, instanceName: hostName, createdAt: '2026-01-01T00:00:00Z', gcpProjectId: ownerProject };
  const sourceSocket = [project, region, sourceName].join(':'), targetSocket = [ownerProject, region, hostName].join(':');
  const source = await ownDatabase();
  await scalar(source, 'CREATE TABLE invoices (id integer primary key, amount numeric)');
  await scalar(source, 'INSERT INTO invoices VALUES (1,43.21)');
  const copyRole = 'move_copy_login';
  await servers.own.boot.query(`CREATE ROLE ${copyRole} LOGIN PASSWORD '${PASSWORD}' IN ROLE ${source.owner}`);
  await servers.own.boot.query(`ALTER ROLE ${copyRole} SET role=${source.owner}`);
  const copySource = { ...source, login: copyRole, url: source.url.replace(source.login + ':', copyRole + ':') };
  const worker = 'worker@staging-project.iam';
  for (const server of [servers.own, servers.shared]) await server.boot.query('CREATE ROLE "' + worker + '" LOGIN');
  await scalar(source, 'REVOKE USAGE ON SCHEMA public FROM PUBLIC');
  await scalar(source, 'GRANT USAGE ON SCHEMA public TO "' + worker + '"');
  await scalar(source, 'GRANT SELECT ON ALL TABLES IN SCHEMA public TO "' + worker + '"');
  await scalar(source, 'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO "' + worker + '"');
  const identity = tenantFor(child, undefined);
  await ensureTenant(tenants, { ...identity, connectionLimit: 5, allocate: true });
  const names = identity.names;
  await setTenantLoginPassword(tenants, { ...identity, login: names.logins[0], password: PASSWORD });
  const database = names.database, targetLogin = names.logins[0];
  const targetApp = await connect('shared', targetLogin, PASSWORD, database);
  const targetIdentity = (await targetApp.query(POSTGRES_DATABASE_IDENTITY_SQL)).rows[0].identity;
  await close(targetApp);
  const target: Database = { side: 'shared', login: targetLogin, owner: names.owner, name: database, identity: targetIdentity,
    url: `postgresql://${targetLogin}:${PASSWORD}@${encodeURIComponent(servers.shared.socket)}:5432/${database}` };
  const secret = { id: 'hv-staging-database-url', labels: { 'managed-by': 'hypervibe', 'hv-environment': 'staging' } };
  const copyId = databaseCopySecretId(secret.id);
  const moveSource = { worker, project, instance: sourceName, connection: sourceSocket, createdAt: '2026-02-01T00:00:00Z', major, databaseIdentity: source.identity, secret: secret.id, version: '1' };
  const staged = { placement: 'app' as const, instanceName: hostName, databaseName: database, activeLogin: targetLogin, tenantId: child.id, hostEnvironment: host };
  const binding: GcpDatabaseBinding = { database: { instanceName: sourceName, moveTo: staged } };
  const scope = { workerLogin: worker, administrator: ADMIN, projectId: 'p', projectName: 'demo', gcpProjectId: ownerProject, region, host, moveSource };
  let journal: ReturnType<MigrationTargetLease['pending']>;
  let loseArrival = true, losePause = true;
  let sourceCheckpoint: string | null = null;
  const changed = vi.fn<MigrationTargetLease['record']>(entry => { journal = entry ?? undefined; });
  let underCopy = false, failedCopy = true, workersPaused = false, result: GcpDatabaseBinding['database'];
  let wrongTenant = false;
  const cloud: Partial<SharedDatabaseCloud> = {
    listServers: async id => ({ state: 'listed', servers: [{ instanceName: id === project ? sourceName : hostName, region, majorVersion: major,
      labels: { 'managed-by': 'hypervibe', 'hv-environment': id === project ? child.id : host.id }, deletionProtection: true,
      createdAt: host.createdAt, nativeConnectionName: id === project ? sourceSocket : targetSocket, runnable: true }] }),
    observeConnectionSecret: async (id, key) => {
      expect(id).toBe(project);
      return { state: 'present', value: key === copyId ? { labels: secret.labels, hasEnabledVersion: underCopy, ...(underCopy && { latestVersion: '1' }) }
        : { labels: { ...secret.labels, 'hv-db-instance': hostName, 'hv-db-login': targetLogin, 'hv-db-database': database }, latestVersion: '2', hasEnabledVersion: true } };
    },
    readSecretVersion: async (id, key, version) => {
      expect(id).toBe(project);
      if (key === secret.id && version === '1') return { state: 'present', value: connectionUrl(source.login, PASSWORD, source.name, sourceSocket) };
      if (key === copyId && version === '1') return { state: 'present', value: connectionUrl(copyRole, PASSWORD, source.name, sourceSocket) };
      if (key === secret.id && version === '2') return { state: 'present', value: connectionUrl(targetLogin, PASSWORD, wrongTenant ? 'postgres' : database, targetSocket) };
      throw Error('unreviewed secret');
    },
    setServerLogin: async (id, instance, role, password) => {
      expect([id, instance, role]).toEqual([ownerProject, hostName, ADMIN]);
      const command = (await servers.shared.boot.query("SELECT format('ALTER ROLE %I PASSWORD %L',$1::text,$2::text) AS sql", [role, password])).rows[0].sql;
      await servers.shared.boot.query(command);
      return undefined;
    },
    withSession: async (at, work) => {
      const side = at.connectionName === sourceSocket ? 'own' : 'shared';
      expect(at.connectionName).toBe(side === 'own' ? sourceSocket : targetSocket);
      const session = await connect(side, at.user, at.password, at.database);
      try { return await work(session); } finally { await close(session); }
    },
    recoverCopyJob: async () => true,
    earlierCopyJobs: async () => [],
    runCopyJob: async (id, job, checkpoint) => {
      expect(id).toBe(project);
      expect(underCopy).toBe(true);
      expect(job.sourceCloudSqlConnectionName).toBe(sourceSocket);
      expect(job.cloudSqlConnectionName).toBe(targetSocket);
      expect(job.env.MOVE_HOST_TARGET_MAJOR).toBe(String(major));
      expect(workersPaused).toBe(true);
      if (failedCopy) {
        failedCopy = false; checkpoint(null);
        return { ok: false, stage: 'restore', targetChanged: true, error: 'Fixture restore rejection.' };
      }
      checkpoint({ gcpProjectId: project, region, jobId: 'copy', secretIds: [] });
      const { result } = await copy(copySource, target, job.env, undefined, '', job.script);
      checkpoint(null);
      return result;
    },
  };
  const request = { environment: child, gcpProjectId: project, project: { id: 'p', name: 'demo' }, region, secret,
    cloud: cloud as SharedDatabaseCloud, binding, desired: { engine: 'postgres', provider: 'cloudsql', hostEnvironment: host.name },
    host: { identity: host, administrator: ADMIN, workerLogin: worker, moveSource }, engine: {}, runningSecretVersions: async () => ({ versions: ['1'] }) } as unknown as SharedDatabasePlanRequest;
  const withMigration = (migration: Record<string, unknown>) =>
    sharedDatabase.plan({ ...request, binding: { ...binding, migration } } as SharedDatabasePlanRequest);
  const historical = { from: 'previous-provider', copiedAt: '2026-11-08T23:03:29.226Z' };
  for (const interrupted of [{}, { ...historical, copyAttempt: { status: 'incomplete' } }, { ...historical, release: { status: 'pending' } }]) {
    expect(await withMigration(interrupted)).toMatchObject({ blocked: expect.stringContaining('migration') });
  }
  const planned = await withMigration(historical);
  expect(planned).toMatchObject({ move: { stage: 'switch', workloads: { secretVersion: '2' }, before: [{ id: 'shared-database:switch', requiresConfirm: true }] } });
  if (!planned || 'blocked' in planned || !planned.move) throw Error('expected planned switch');
  const meta = planned.move.before[0]!.metadata!;
  const context = { ...request, scope, metadata: meta, copyLease: { pending: () => journal, record: changed, sourcePause: () => sourceCheckpoint, recordSourcePause: (id: string | null) => { sourceCheckpoint = id; } },
    record: (db: GcpDatabaseBinding['database']) => {
      if (loseArrival) { loseArrival = false; throw Error('connection lost before recording arrival'); }
      result = db;
    },
    hostWakers: async (operation: 'pause' | 'resume', db: { projectId: string }) => {
      if (operation === 'pause') expect(db.projectId).toBe(project);
      workersPaused = operation === 'pause'; return { success: true, message: 'fixture' };
    },
    ownPause: async (_db: unknown, undo: boolean) => { underCopy = !undo;
      await servers.own.boot.query(`ALTER ROLE ${source.login} PASSWORD '${undo ? PASSWORD : 'scrambled'}'`);
      if (!undo && losePause) { losePause = false; underCopy = false; throw Error('lost before publishing the copy login'); }
      return { success: true, message: 'fixture', data: { copySecretId: copyId, copySecretVersion: '1' } }; } };
  wrongTenant = true;
  await expect(applySwitchToShared(context as unknown as Parameters<typeof applySwitchToShared>[0])).rejects.toThrow('reviewed tenant');
  expect([workersPaused, underCopy, failedCopy]).toEqual([false,false,true]);
  wrongTenant = false;
  await servers.own.boot.query('CREATE DATABASE other_app');
  await expect(applySwitchToShared(context as unknown as Parameters<typeof applySwitchToShared>[0])).rejects.toThrow('another database');
  expect([workersPaused, underCopy, failedCopy]).toEqual([false,false,true]);
  await servers.own.boot.query('DROP DATABASE other_app');
  await expect(applySwitchToShared(context as unknown as Parameters<typeof applySwitchToShared>[0])).rejects.toThrow('lost before publishing');
  expect(sourceCheckpoint).toBeTruthy();
  const rejected = await applySwitchToShared(context as unknown as Parameters<typeof applySwitchToShared>[0]);
  expect(rejected, rejected.message).toMatchObject({ success: false, message: expect.stringContaining('original staging login was restored') });
  expect([workersPaused, underCopy, result]).toEqual([false,false,undefined]);
  expect(await scalar(source, 'SELECT amount FROM invoices')).toBe('43.21');
  await expect(applySwitchToShared(context as unknown as Parameters<typeof applySwitchToShared>[0])).rejects.toThrow('connection lost');
  expect(journal?.confirmedCopy).toBeDefined();
  workersPaused = false;
  const moved = await applySwitchToShared(context as unknown as Parameters<typeof applySwitchToShared>[0]);
  expect(moved, moved.message).toMatchObject({ success: true });
  expect(workersPaused).toBe(true);
  expect(result).toMatchObject({ instanceName: hostName, movedFrom: { instanceName: sourceName }, hostEnvironment: host });
  expect(await scalar(target, "SELECT NOT EXISTS (SELECT FROM pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) a WHERE n.nspname='public' AND a.grantee=0 AND a.privilege_type='USAGE')")).toBe(true);
  expect(await scalar(target, 'SELECT amount FROM invoices')).toBe('43.21');
  expect(await scalar(target, `SELECT has_table_privilege('${worker}','invoices','SELECT') AND NOT has_table_privilege('${worker}','invoices','UPDATE')`)).toBe(true);
  expect(await scalar(copySource, 'SELECT amount FROM invoices')).toBe('43.21');
  expect(changed).toHaveBeenCalledWith(null);
  const stillOld = await sharedDatabase.plan({ ...request, binding: { database: result } });
  expect(stillOld).toMatchObject({ move: { stage: 'cleanup', ownServer: 'keep' } });
  const targetReady = await sharedDatabase.plan({ ...request, binding: { database: result }, runningSecretVersions: async expectSocket => {
    expect(expectSocket).toEqual({ secretId: secret.id, connectionName: targetSocket });
    return { versions: ['2'] };
  } });
  expect(targetReady).toMatchObject({ move: { stage: 'cleanup', ownServer: 'unprotect' } });
  if (!targetReady || 'blocked' in targetReady || !targetReady.move) throw Error('missing cleanup check');
  const checked = await sharedDatabase.apply({ ...request, binding: { database: result }, hostWakers: context.hostWakers,
    runningSecretVersions: async () => ({ versions: ['2'] }), action: targetReady.move.before[0]!, reviewed: targetReady.move.reviewed, record: () => {} });
  expect(checked, checked.message).toMatchObject({ success: true });
  expect(workersPaused).toBe(false);
  await scalar(copySource, 'UPDATE invoices SET amount=99');
  expect(await sharedDatabase.plan({ ...request, binding: { database: result } })).toMatchObject({ blocked: expect.stringContaining('retained source') });
}, 90000);
