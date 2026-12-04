/**
 * The copy-and-verify job for moving a database between an environment's own
 * server and the app's shared server, run as the real generated script against
 * two disposable local PostgreSQL servers: one set up the way Hypervibe sets
 * up a dedicated database (two logins acting as `app_owner`, which owns the
 * database), one the way it sets up the shared server (an administrator who is
 * no superuser, and a tenant made by the tenant module). Only the temporary
 * directory and the PATH to the PostgreSQL tools differ from the job.
 */
import { describe, expect, it, vi } from 'vitest';
import { observeTenant } from '../../adapters/providers/database/tenant-database.js';
import { databaseMoveCopyJob, databaseMoveCopyScript, databaseMoveCopyVerified, type DatabaseMoveCopyResult } from '../database-move-copy.js';
import { parseTransferResult, runTransferJob } from '../migration-transfer-gcp.js';
import { createdJobBody } from './transfer-job-body.js';
import { major, PASSWORD, servers, connect, close, ownDatabase, tenants, sharedDatabase, fill, scalar, copy, publicRelations, A, B, jobSide } from './database-move-copy.fixture.js';

it.runIf(major === 18 && process.env.HYPERVIBE_TEST_MOVE_TARGET_BIN)('copies portable data only between explicitly reviewed PostgreSQL 18 and 16 servers', async () => {
  const source = await ownDatabase();
  const target = await sharedDatabase();
  await scalar(source, "CREATE TABLE invoices (id integer PRIMARY KEY, body text)");
  await scalar(source, "INSERT INTO invoices VALUES (1, 'SET transaction_timeout = 0;')");
  expect((await copy(source, target)).result).toMatchObject({ ok: false, targetChanged: false });
  const options = { MOVE_HOST_SOURCE_MAJOR: '18', MOVE_HOST_TARGET_MAJOR: '16', MOVE_RESET_TARGET: '1' };
  expect((await copy(source, target, options)).result).toMatchObject({ ok: true, match: true, different: [] });
  expect(await scalar(target, 'SELECT body FROM invoices')).toBe('SET transaction_timeout = 0;');
  await scalar(source, 'CREATE TABLE incompatible (n integer GENERATED ALWAYS AS (42) VIRTUAL)');
  const retry = await sharedDatabase();
  expect((await copy(source, retry, options)).result).toMatchObject({ ok: false, stage: 'restore' });
  expect(await scalar(retry, "SELECT to_regclass('invoices')")).toBeNull();
  expect(await scalar(source, 'SELECT count(*) FROM invoices')).toBe('1');
}, 120000);

describe('the generated job', () => {
  it('holds no connection string', () => {
    expect(databaseMoveCopyScript()).not.toMatch(/postgres(ql)?:\/\//);
  });

  it('mounts both servers, takes both URLs as pinned secret versions and is told which two databases to expect', async () => {
    const job = databaseMoveCopyJob({ majorVersion: 16, source: { ...jobSide(A, 'hv-production-database-url', 'hv-demo-shared-a1b2c3'), secret: { secretId: 'hv-production-database-url', version: '4' } },
      target: jobSide(B, 'hv-production-database-move', 'hv-production-db-d4e5f6'), blockExtensions: true, ignoredGrantees: ['hv-runtime@demo-project.iam'] });
    expect(job.sourceSecrets).toEqual({});
    const body = await createdJobBody(job) as { template: { template: { containers: Array<{ image: string; env: unknown[]; args: string[]; volumeMounts: unknown }>; volumes: unknown } } };
    const container = body.template.template.containers[0]!;
    expect(container.image).toBe('postgres:16-alpine');
    expect(container.args).toEqual(['-c', databaseMoveCopyScript()]);
    expect(container.env).toEqual([{ name: 'PGTZ', value: 'UTC' }, { name: 'MOVE_SOURCE_IDENTITY', value: A }, { name: 'MOVE_TARGET_IDENTITY', value: B },
      { name: 'MOVE_RESET_TARGET', value: '1' }, { name: 'MOVE_BLOCK_EXTENSIONS', value: '1' }, { name: 'MOVE_IGNORED_GRANTEES', value: 'hv-runtime@demo-project.iam' },
      { name: 'SOURCE_DATABASE_URL', valueSource: { secretKeyRef: { secret: 'hv-production-database-url', version: '4' } } },
      { name: 'DATABASE_URL', valueSource: { secretKeyRef: { secret: 'hv-production-database-move', version: '1' } } }]);
    expect(container.volumeMounts).toEqual([{ name: 'cloudsql', mountPath: '/cloudsql' }]);
    expect(body.template.template.volumes).toEqual([{ name: 'cloudsql', cloudSqlInstance: { instances: ['demo-project:us-central1:hv-production-db-d4e5f6', 'demo-project:us-central1:hv-demo-shared-a1b2c3'] } }]);
  });

  it('refuses a job that is not two pinned, different, named databases', () => {
    const one = jobSide(A, 'one', 'hv-demo-shared-a1b2c3'), two = jobSide(B, 'two', 'hv-demo-db-a1b2c3');
    expect(() => databaseMoveCopyJob({ majorVersion: 16, source: one, target: { ...two, secret: one.secret } })).toThrow(/cannot share one connection secret/);
    expect(() => databaseMoveCopyJob({ majorVersion: 16, source: one, target: { ...two, secret: { secretId: 'two', version: 'latest' } } })).toThrow(/one pinned secret version/);
    expect(() => databaseMoveCopyJob({ majorVersion: 16, source: one, target: { ...two, identity: A } })).toThrow(/must be different databases/);
    expect(() => databaseMoveCopyJob({ majorVersion: 16, source: one, target: { ...two, identity: 'app' } })).toThrow(/identity of each database/);
    expect(() => databaseMoveCopyJob({ majorVersion: 14, source: one, target: two })).toThrow(/PostgreSQL 15 to 18/);
    expect(() => databaseMoveCopyJob({ majorVersion: 16, source: one, target: two, ignoredGrantees: ['a,b'] })).toThrow(/plain role name/);
  });

  it('counts a result as verified only when every part matched and every count is there on both sides', () => {
    const side = { tables: 0, rows: '0', version: '160004', sequences: 0, largeObjects: 0 };
    const good: DatabaseMoveCopyResult = { ok: true, match: true, different: [], source: side, target: side };
    expect(databaseMoveCopyVerified(good)).toBe(true);
    for (const field of ['source', 'target']) {
      for (const invalid of [null, false, 0, '', []]) {
        const fromLog = parseTransferResult('HV_TRANSFER_RESULT ' + JSON.stringify({ ...good, [field]: invalid }));
        expect(databaseMoveCopyVerified(fromLog)).toBe(false);
      }
    }
    for (const bad of [undefined, { ...good, ok: false }, { ...good, match: false }, { ...good, different: ['sequences'] }, { ...good, different: undefined },
      { ...good, source: undefined }, { ...good, source: {}, target: {} }, { ...good, target: { ...side, rows: '1' } }, { ...good, target: { ...side, sequences: 1 } }, { ...good, target: { ...side, largeObjects: 1 } },
      { ...good, source: { ...side, sequences: undefined }, target: { ...side, sequences: undefined } }, { ...good, source: { ...side, rows: undefined }, target: { ...side, rows: undefined } },
      { ...good, source: { ...side, tables: '0' }, target: { ...side, tables: '0' } }]) {
      expect(databaseMoveCopyVerified(bad)).toBe(false);
    }
  });
});

describe('a refusal reaches the caller through the job runner', () => {
  const parent = 'projects/demo-project/locations/us-central1';
  const refusal = { ok: false, stage: 'dump', targetChanged: false, error: 'The database has 1 privilege(s) granted or taken away that the copy cannot carry over; nothing was changed.' };
  /** Google's interfaces for one job run: created, run to the given end, its output read, deleted. */
  function cloud(end: 'exits 0' | 'exits non-zero') {
    let jobId = '';
    let labels = {};
    let present = false;
    vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit = {}) => {
      const url = new URL(input);
      const path = url.pathname.replace(/^\/v2\//, '');
      const method = init.method ?? 'GET';
      const name = `${parent}/jobs/${jobId}`;
      const native = { name, uid: 'uid-1', etag: 'tag', labels };
      if (url.hostname === 'logging.googleapis.com') return Response.json({ entries: String(init.body).includes('HV_RESTORE_ERROR') ? [] : [{ textPayload: `HV_TRANSFER_RESULT ${JSON.stringify(refusal)}` }] });
      if (path === `${parent}/jobs` && method === 'POST') { jobId = url.searchParams.get('jobId')!; labels = JSON.parse(String(init.body)).labels; present = true; return Response.json({ name: `${parent}/operations/create`, done: true, response: { ...native, name: `${parent}/jobs/${jobId}` } }); }
      if (method === 'GET' && path.startsWith(`${parent}/jobs/`)) return present ? Response.json(native) : Response.json({}, { status: 404 });
      if (method === 'POST' && path === `${name}:run`) {
        return end === 'exits 0' ? Response.json({ name: `${parent}/operations/run`, done: true, response: { name: `${name}/executions/e1`, succeededCount: 1, completionTime: '2026-11-24T12:00:00Z' } })
          : Response.json({ name: `${parent}/operations/run`, done: true, error: { code: 13, message: 'Execution failed' }, metadata: { name: `${name}/executions/e1` } });
      }
      if (method === 'DELETE' && path === name) return Response.json({ name: `${parent}/operations/delete` });
      if (path === `${parent}/operations/delete`) { present = false; return Response.json({ name: path, done: true, response: native }); }
      throw new Error(`Unexpected request ${method} ${url.pathname}`);
    }));
  }
  const run = async () => {
    vi.useFakeTimers();
    try {
      const pending = runTransferJob({ token: async () => 'synthetic', gcpProjectId: 'demo-project', region: 'us-central1', runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com', environmentLabel: 'env-1' },
        databaseMoveCopyJob({ majorVersion: 16, source: jobSide(A, 'one', 'hv-demo-shared-a1b2c3'), target: jobSide(B, 'two', 'hv-demo-db-a1b2c3') })).catch((error: Error) => ({ thrown: error.message }));
      await vi.runAllTimersAsync();
      return await pending;
    } finally { vi.useRealTimers(); }
  };

  it('with its stage and whether the target was written to, because the job exits 0', async () => {
    cloud('exits 0');
    expect(await run()).toEqual(refusal);
  });

  it('which a job that exited non-zero would have lost: the runner reports only that it failed', async () => {
    cloud('exits non-zero');
    expect(await run()).toEqual({ thrown: 'The transfer execution failed.' });
  });
});

describe.runIf(major >= 15)('copying between an own server and the shared server (two real PostgreSQL servers)', () => {
  const make = (side: 'own' | 'shared') => (side === 'own' ? ownDatabase() : sharedDatabase());

  it.each([['shared', 'own'], ['own', 'shared']] as const)('copies everything from %s to %s and proves it, as each side\'s plain owner role', async (from, to) => {
    const source = await make(from);
    const target = await make(to);
    await fill(source);
    const { result, output } = await copy(source, target, to === 'shared' ? { MOVE_BLOCK_EXTENSIONS: '1' } : {});
    const side = { tables: 8, rows: '305', sequences: 5, largeObjects: 1 };
    expect(result, output).toMatchObject({ ok: true, match: true, different: [], source: side, target: side });
    expect(databaseMoveCopyVerified(result)).toBe(true);
    // Everything belongs to the target's own owner role, and the app's login can carry on exactly where the source stopped.
    expect(await scalar(target, `SELECT string_agg(DISTINCT pg_catalog.pg_get_userbyid(c.relowner), ',') FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('public', 'audit')`)).toBe(target.owner);
    expect(await scalar(target, `INSERT INTO customers (name) VALUES ('  new  ') RETURNING id::text || ':' || name`)).toBe('201:new');
    expect(await scalar(target, `SELECT nextval('audit.ticket')::text || ',' || nextval('audit.unused')::text`)).toBe('505,42');
    expect(await scalar(target, `SELECT md5(lo_get(oid)) FROM pg_largeobject_metadata`)).toBe(await scalar(source, `SELECT md5(lo_get(oid)) FROM pg_largeobject_metadata`));
    expect(await scalar(target, `SELECT obj_description('shadowed'::regclass)`)).toBe('columns named like aliases');
    // The source was only read.
    expect(await scalar(source, 'SELECT count(*)::text FROM customers')).toBe('200');
  }, 120_000);

  it('accepts a database with no tables at all', async () => {
    const source = await sharedDatabase();
    const target = await ownDatabase();
    const { result, output } = await copy(source, target);
    const side = { tables: 0, rows: '0', sequences: 0, largeObjects: 0 };
    expect(result, output).toMatchObject({ ok: true, match: true, different: [], source: side, target: side });
    expect(databaseMoveCopyVerified(result)).toBe(true);
  }, 60_000);

  it('refuses swapped connections before reading or clearing anything, even when clearing is allowed', async () => {
    const source = await ownDatabase();
    const target = await sharedDatabase();
    await fill(source);
    // The secrets are the wrong way round: what the job calls its target is the live source.
    const swapped = await copy({ ...target, identity: source.identity }, { ...source, identity: target.identity }, { MOVE_RESET_TARGET: '1' });
    expect(swapped.result).toEqual({ ok: false, stage: 'check', targetChanged: false, error: 'The two connections do not reach the two databases this move is for, in that order; nothing was changed.' });
    expect(await scalar(source, 'SELECT count(*)::text FROM customers')).toBe('200');
    expect(await publicRelations(source)).not.toBe('0');
    // The same for one connection used twice, and for a job told nothing.
    expect((await copy(source, { ...source, identity: target.identity }, { MOVE_RESET_TARGET: '1' })).result).toMatchObject({ ok: false, stage: 'check', targetChanged: false });
    expect((await copy(source, target, { MOVE_RESET_TARGET: '1', MOVE_SOURCE_IDENTITY: '', MOVE_TARGET_IDENTITY: '' })).result).toMatchObject({ ok: false, stage: 'check', targetChanged: false, error: expect.stringMatching(/not told which two different databases/) });
    expect((await copy(source, target, { MOVE_RESET_TARGET: '1', MOVE_TARGET_IDENTITY: source.identity })).result).toMatchObject({ ok: false, stage: 'check', targetChanged: false });
    expect(await scalar(source, 'SELECT count(*)::text FROM customers')).toBe('200');
  }, 60_000);

  it('leaves a target that already holds something alone, and clears it only when told to and only once the source is safely dumped', async () => {
    const source = await ownDatabase();
    const target = await sharedDatabase();
    await fill(source);
    await fill(target, [`CREATE TABLE left_behind (id int)`, `INSERT INTO left_behind VALUES (1)`, `CREATE SCHEMA old`, `CREATE TABLE old.things (id int)`, `SELECT lo_from_bytea(0, '\\x01')`]);
    const refused = await copy(source, target);
    expect(refused.result).toEqual({ ok: false, stage: 'check', targetChanged: false, error: 'The new database is not empty; nothing was changed.' });
    expect(await scalar(target, 'SELECT count(*)::text FROM left_behind')).toBe('1');

    // Clearing is allowed, but the source turns out not to be movable: the target must still be as it was, and the message true.
    const boot = await connect('own', 'boot', undefined, source.name);
    await boot.query(`ALTER DATABASE ${source.name} SET work_mem = '8MB'`);
    const early = await copy(source, target, { MOVE_RESET_TARGET: '1' });
    expect(early.result).toMatchObject({ ok: false, stage: 'dump', targetChanged: false, error: expect.stringMatching(/setting\(s\) made on the database or the app's role.*nothing was changed/) });
    expect(await scalar(target, 'SELECT count(*)::text FROM left_behind')).toBe('1');
    expect(await scalar(target, 'SELECT count(*)::text FROM old.things')).toBe('0');
    await boot.query(`ALTER DATABASE ${source.name} RESET work_mem`);
    await close(boot);

    const cleared = await copy(source, target, { MOVE_RESET_TARGET: '1' });
    expect(cleared.result, cleared.output).toMatchObject({ ok: true, match: true, different: [], target: { tables: 8, rows: '305', largeObjects: 1 } });
    expect(await scalar(target, `SELECT (to_regclass('public.left_behind') IS NULL AND to_regnamespace('old') IS NULL)::text`)).toBe('true');
    expect((await observeTenant(tenants, target.tenant)).state).toBe('ready');
    // A second run over the first copy (a retry after a lost result) is the same reset and the same proof.
    expect((await copy(source, target, { MOVE_RESET_TARGET: '1' })).result).toMatchObject({ ok: true, match: true });
    expect((await observeTenant(tenants, target.tenant)).state).toBe('ready');
  }, 120_000);

  it.each([
    ['a collation', [`CREATE COLLATION left_over (locale = 'C')`]],
    ['a default privilege for another role', [`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO reporting`]],
    ['a text search dictionary', [`CREATE TEXT SEARCH DICTIONARY plain_words (TEMPLATE = pg_catalog.simple)`]],
    ['an empty extra schema', [`CREATE SCHEMA waiting`]],
    ['a privilege on its public schema', [`GRANT CREATE ON SCHEMA public TO PUBLIC`]],
  ])('counts a target holding only %s as not empty', async (_what, statements) => {
    const source = await ownDatabase();
    const target = await sharedDatabase();
    await servers.shared.boot.query(`DO $$ BEGIN CREATE ROLE reporting NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
    await fill(source, ['CREATE TABLE one (id int)']);
    await fill(target, statements);
    expect((await copy(source, target)).result).toEqual({ ok: false, stage: 'check', targetChanged: false, error: 'The new database is not empty; nothing was changed.' });
  }, 60_000);

  it.each([
    ['an extension, when moving onto the shared server', 'boot', [`CREATE EXTENSION pgcrypto`], { MOVE_BLOCK_EXTENSIONS: '1' }, /uses 1 extension\(s\) that cannot be installed on the new server yet/],
    ['an extension that keeps data of its own, wherever it moves', 'boot', [`CREATE EXTENSION citext`, `CREATE TABLE citext_settings (k text)`, `UPDATE pg_extension SET extconfig = ARRAY['citext_settings'::regclass::oid] WHERE extname = 'citext'`], {}, /1 extension\(s\) that keep data of their own/],
    ['a setting made on the database itself', 'boot', [`DO $$ BEGIN EXECUTE format('ALTER DATABASE %I SET statement_timeout = 5000', current_database()); END $$`], {}, /1 setting\(s\) made on the database or the app's role/],
    ['execute taken away from everyone on a function', 'app', [`CREATE FUNCTION secret() RETURNS int LANGUAGE sql AS 'SELECT 1'`, `REVOKE EXECUTE ON FUNCTION secret() FROM PUBLIC`], {}, /privilege\(s\) granted or taken away that the copy cannot carry over/],
    ['a table readable by another role', 'app', [`CREATE TABLE shared_out (id int)`, `GRANT SELECT ON shared_out TO reporting`], {}, /1 privilege\(s\) granted or taken away/],
    ['a column readable by another role', 'app', [`CREATE TABLE shared_out (id int, secret text)`, `GRANT SELECT (id) ON shared_out TO reporting`], {}, /privilege\(s\) granted or taken away/],
    ['a default privilege for another role', 'app', [`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO reporting`], {}, /1 privilege\(s\) granted or taken away/],
    ['a default privilege taken away from everyone', 'app', [`ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC`], {}, /privilege\(s\) granted or taken away/],
    ['use of the public schema taken away from everyone', 'app', [`REVOKE USAGE ON SCHEMA public FROM PUBLIC`], {}, /privilege\(s\) granted or taken away/],
    ['everyone allowed to create in the public schema', 'app', [`GRANT CREATE ON SCHEMA public TO PUBLIC`], {}, /privilege\(s\) granted or taken away/],
    ['a composite type usable only by some', 'app', [`CREATE TYPE pair AS (a int, b int)`, `REVOKE USAGE ON TYPE pair FROM PUBLIC`], {}, /privilege\(s\) granted or taken away/],
    ['a large object readable by another role', 'app', [`SELECT lo_from_bytea(77001, '\\x01')`, `GRANT SELECT ON LARGE OBJECT 77001 TO reporting`], {}, /owned by a role other than the app's own, or large objects with privileges of their own/],
    ['a table owned by another role', 'boot', [`CREATE TABLE not_ours (id int)`], {}, /1 object\(s\) owned by a role other than the app's own/],
    ['a publication', 'app', [`CREATE TABLE feed (id int)`, `CREATE PUBLICATION feed_out FOR TABLE feed`], {}, /publication\(s\), subscription\(s\), event trigger\(s\) or foreign data object\(s\)/],
  ])('refuses %s before touching the new database', async (_what, as, statements, env, message) => {
    const source = await ownDatabase();
    const target = await sharedDatabase();
    await servers.own.boot.query(`DO $$ BEGIN CREATE ROLE reporting NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
    const client = as === 'boot' ? await connect('own', 'boot', undefined, source.name) : await connect('own', source.login, PASSWORD, source.name);
    for (const statement of statements) await client.query(statement);
    await close(client);
    const { result, output } = await copy(source, target, env);
    expect(result, output).toMatchObject({ ok: false, stage: 'dump', targetChanged: false, error: expect.stringMatching(message) });
    expect(result.error).toMatch(/nothing was changed/);
    expect(await publicRelations(target)).toBe('0');
  }, 60_000);

  it.each([
    ['a changed row in a table whose name contains the old separator', `UPDATE "a|b" SET note = 'tampered' WHERE id = 1`, ['tables']],
    ['a changed value beside columns named like the row alias', `UPDATE shadowed SET payload = 'changed' WHERE payload = 'two'`, ['tables']],
    ['a row missing from an oddly named table', `DELETE FROM "we""ird name"`, ['tables']],
    ['a sequence at the same value but marked unused', `SELECT setval('audit.ticket', 500, false)`, ['sequences']],
    ['a sequence one step behind', `SELECT setval('public.customers_id_seq', 199)`, ['sequences']],
    ['different bytes in a large object', `SELECT lo_put(oid, 3, '\\xff') FROM pg_largeobject_metadata`, ['largeobjects']],
    ['a function with a different body', `CREATE OR REPLACE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$`, ['definitions']],
    ['a function body that differs only in a line that looks like a comment', `CREATE OR REPLACE FUNCTION banner() RETURNS text LANGUAGE sql AS $$ SELECT 'first
-- changed

last' $$`, ['definitions']],
    ['a function body that differs only in blank lines', `CREATE OR REPLACE FUNCTION banner() RETURNS text LANGUAGE sql AS $$ SELECT 'first
-- kept as written


last' $$`, ['definitions']],
    ['a missing index', `DROP INDEX customers_by_name`, ['definitions']],
    ['a dropped column default', `ALTER TABLE customers ALTER COLUMN mood DROP DEFAULT`, ['definitions']],
    ['a disabled trigger', `ALTER TABLE customers DISABLE TRIGGER tidy`, ['definitions']],
    ['a changed replica identity', `ALTER TABLE customers REPLICA IDENTITY FULL`, ['definitions']],
    ['a changed comment', `COMMENT ON TABLE shadowed IS 'different'`, ['definitions']],
    ['an added collation, a kind of object no list here names', `CREATE COLLATION extra (locale = 'C')`, ['definitions']],
    ['an extra table', `CREATE TABLE smuggled (id int)`, ['tables', 'definitions']],
  ] as Array<[string, string, string[], Record<string, string>?]>)('does not certify a copy with %s', async (_what, change, different, env) => {
    const source = await ownDatabase();
    const target = await sharedDatabase();
    await fill(source);
    const { result, output } = await copy(source, target, env ?? {}, change);
    expect(result, output).toMatchObject({ ok: true, match: false, different });
    expect(databaseMoveCopyVerified(result)).toBe(false);
  }, 60_000);
});
