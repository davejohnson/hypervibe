import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { databaseMoveCopyJob } from '../database-move-copy.js';
import { hostRestoreJob } from '../gcp-host-restore-rehearsal.js';
import { parseTransferResult } from '../migration-transfer-gcp.js';
import { POSTGRES_DATABASE_IDENTITY_SQL } from '../../domain/services/postgres-database-identity.js';

it('runs the packaged staging job against a synthetic PostgreSQL 18 source, including a rejected PostgreSQL 16 restore', async () => {
  const instance = 'hv-restore-' + randomUUID();
  const docker = (args: string[], input?: string) => execFileSync('docker', args, {
    input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 240000, maxBuffer: 2 ** 20,
  }).trim();
  const source = docker(['run', '-d', '--rm', '--name', instance, '-e', 'POSTGRES_PASSWORD=synthetic-pass', 'postgres:18-bookworm']);
  try {
    const sql = (statement: string) => docker(['exec', '-e', 'PGPASSWORD=synthetic-pass', source, 'psql', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres', '-XAtq', '-v', 'ON_ERROR_STOP=1', '-c', statement]);
    await expect.poll(() => {
      try { return sql('SELECT 1'); } catch { return ''; }
    }, { timeout: 45000 }).toBe('1');
    sql("CREATE ROLE app_owner LOGIN PASSWORD 'synthetic-app'");
    sql('CREATE DATABASE staging OWNER app_owner');
    const app = (query: string) => docker(['exec', '-e', 'PGPASSWORD=synthetic-app', source, 'psql', '-h', '127.0.0.1', '-U', 'app_owner', '-d', 'staging', '-XAtq', '-v', 'ON_ERROR_STOP=1', '-c', query]);
    app("CREATE TABLE invoices(id integer primary key, body text); INSERT INTO invoices VALUES (1,'synthetic row')");
    const job = hostRestoreJob({ source: { project: 'stage-project', instance, createdAt: 'source', connection: 'stage-project:us-central1:' + instance,
      major: 18, databaseIdentity: app(POSTGRES_DATABASE_IDENTITY_SQL), secret: 'stage-connection', version: '3' },
      host: { project: 'owner-project', environment: 'live', instance: 'pg16', createdAt: 'target', major: 16 }, runtime: 'staging-runtime' });
    const run = () => parseTransferResult(docker(['run', '--rm', '--network', 'container:' + source,
      ...Object.entries(job.env).flatMap(([key, value]) => ['-e', key + '=' + value]),
      '-e', 'SOURCE_DATABASE_URL=postgresql://app_owner:synthetic-app@localhost/staging', '--entrypoint', '/bin/sh', '-i', job.image], job.script));
    expect(run()).toEqual({ ok: true, stage: 'restored' });
    app('CREATE TABLE incompatible (n integer GENERATED ALWAYS AS (1) VIRTUAL)');
    expect(run()).toEqual({ ok: false, stage: 'restore' });
    expect(app("INSERT INTO invoices VALUES (2, 'still writable') RETURNING id")).toBe('2');
  } finally { docker(['stop', source]); }
}, 720000);


it('runs the reviewed hosted copy image between synthetic PostgreSQL 18 and 16 and rolls back an incompatible restore', async () => {
  const name = 'hv-host-move-' + randomUUID();
  const docker = (args: string[], input?: string) => execFileSync('docker', args, {
    input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 240000, maxBuffer: 2 ** 20,
  }).trim();
  const net = docker(['network', 'create', name]);
  const servers: string[] = [];
  try {
    for (const [side, version] of [['staging', '18'], ['host', '16']]) {
      const id = docker(['run', '-d', '--rm', '--network', net, '--network-alias', side!, '-e', 'POSTGRES_PASSWORD=fixture-admin',
        '-e', 'POSTGRES_INITDB_ARGS=--locale=C --encoding=UTF8', 'postgres:' + version + '-bookworm']);
      servers.push(id);
      const admin = (statement: string) => docker(['exec', '-e', 'PGPASSWORD=fixture-admin', id, 'psql', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres', '-XAtq', '-v', 'ON_ERROR_STOP=1', '-c', statement]);
      await expect.poll(() => { try { return admin('SELECT 1'); } catch { return ''; } }, { timeout: 45000 }).toBe('1');
      admin("CREATE ROLE app_owner LOGIN PASSWORD 'fixture-app'");
      admin('CREATE DATABASE app OWNER app_owner');
    }
    const app = (index: number, statement: string) => docker(['exec', servers[index]!, 'psql', '-U', 'app_owner', '-d', 'app',
      '-XAtq', '-v', 'ON_ERROR_STOP=1', '-c', statement]);
    app(0, "CREATE UNLOGGED TABLE invoices (id integer PRIMARY KEY, body text CONSTRAINT historical_required NOT NULL); INSERT INTO invoices VALUES (1,'portable')");
    const side = (index: number, project: string) => ({ identity: app(index, POSTGRES_DATABASE_IDENTITY_SQL), secret: { secretId: project, version: '1' },
      connectionName: project + ':us-central1:instance' });
    const sides = { majorVersion: 18, reviewedHostTargetMajor: 16, source: side(0, 'staging-project'), target: side(1, 'host-project') };
    let job = databaseMoveCopyJob(sides);
    const run = () => parseTransferResult(docker(['run', '--rm', '--network', net,
      ...Object.entries(job.env).flatMap(([key, value]) => ['-e', key + '=' + value]),
      '-e', 'SOURCE_DATABASE_URL=postgresql://app_owner:fixture-app@staging/app',
      '-e', 'DATABASE_URL=postgresql://app_owner:fixture-app@host/app', '--entrypoint', '/bin/sh', '-i', job.image], job.script));
    expect(run()).toMatchObject({ ok: true, match: false, different: ['definitions'] });
    job = databaseMoveCopyJob({ ...sides, reviewedNotNullLabels: ['public.invoices|body|other_name'] });
    expect(run()).toMatchObject({ ok: false, stage: 'dump', targetChanged: false });
    job = databaseMoveCopyJob({ ...sides, reviewedNotNullLabels: ['public.invoices|body|historical_required'] });
    expect(run()).toMatchObject({ ok: true, match: true, different: [], source: { rows: '1' }, target: { rows: '1' } });
    expect(() => app(1, 'INSERT INTO invoices VALUES (2,NULL)')).toThrow();
    expect(app(1, 'SELECT body FROM invoices')).toBe('portable');
    app(0, 'CREATE TABLE incompatible (n integer GENERATED ALWAYS AS (42) VIRTUAL)');
    app(1, 'DROP TABLE invoices');
    expect(run()).toMatchObject({ ok: false, stage: 'restore' });
    expect(app(1, "SELECT count(*) FROM pg_tables WHERE schemaname='public'")).toBe('0');
    expect(app(0, 'SELECT count(*) FROM invoices')).toBe('1');
  } finally {
    if (servers.length) docker(['stop', ...servers]);
    docker(['network', 'rm', net]);
  }
}, 720000);
