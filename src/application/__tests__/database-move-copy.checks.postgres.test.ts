/**
 * The copy-and-verify job for moving a database between an environment's own
 * server and the app's shared server, run as the real generated script against
 * two disposable local PostgreSQL servers: one set up the way Hypervibe sets
 * up a dedicated database (two logins acting as `app_owner`, which owns the
 * database), one the way it sets up the shared server (an administrator who is
 * no superuser, and a tenant made by the tenant module). Only the temporary
 * directory and the PATH to the PostgreSQL tools differ from the job.
 */
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { databaseMoveCopyVerified } from '../database-move-copy.js';
import { major, PASSWORD, root, servers, connect, close, ownDatabase, sharedDatabase, fill, scalar, copy, publicRelations } from './database-move-copy.fixture.js';

describe.runIf(major >= 15)('copying between an own server and the shared server (two real PostgreSQL servers)', () => {

  it('lets through a privilege both databases have word for word, as a provider puts on every database, and names any other', async () => {
    // Seen on Cloud SQL (2026-11-25, PostgreSQL 16.15), on the shared server's database and on the new server's alike.
    const provider = 'GRANT ALL ON SCHEMA public TO cloudsqlsuperuser';
    for (const side of ['own', 'shared'] as const) await servers[side].boot.query(`DO $$ BEGIN CREATE ROLE cloudsqlsuperuser NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
    await servers.shared.boot.query(`DO $$ BEGIN CREATE ROLE reporting NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
    const source = await sharedDatabase();
    const target = await ownDatabase();
    await fill(source, ['CREATE TABLE jobs (id int)', 'INSERT INTO jobs VALUES (1), (2)', provider]);
    // Only the source has it: the copy would lose it, so it is refused, by name.
    expect((await copy(source, target)).result).toEqual({ ok: false, stage: 'dump', targetChanged: false,
      error: `The database has 1 privilege(s) granted or taken away that the copy cannot carry over (${provider};); nothing was changed.` });
    await fill(target, [provider]);
    // As the job is always run for a move: the new database is the move's own, and the provider's grant on it is not content.
    expect((await copy(source, target, { MOVE_RESET_TARGET: '1' })).result).toMatchObject({ ok: true, match: true });
    expect(await scalar(target, `SELECT has_schema_privilege('cloudsqlsuperuser', 'public', 'CREATE')::text`)).toBe('true');
    // What a person granted is still refused and named, with the provider's own beside it left out.
    await fill(source, ['GRANT SELECT ON TABLE public.jobs TO reporting', 'GRANT USAGE ON SCHEMA public TO reporting']);
    const refused = await copy(source, target, { MOVE_RESET_TARGET: '1' });
    expect(refused.result).toEqual({ ok: false, stage: 'dump', targetChanged: false,
      error: 'The database has 2 privilege(s) granted or taken away that the copy cannot carry over (GRANT USAGE ON SCHEMA public TO reporting; | GRANT SELECT ON TABLE public.jobs TO reporting;); nothing was changed.' });
    expect(await scalar(target, 'SELECT count(*)::text FROM jobs')).toBe('2');
  }, 120_000);

  it('carries on when the only grants are to a role Hypervibe re-creates access for itself', async () => {
    const source = await ownDatabase();
    const target = await sharedDatabase();
    await servers.own.boot.query(`DO $$ BEGIN CREATE ROLE "waker@demo-project.iam" NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
    await fill(source, [`CREATE TABLE jobs (id int)`, `GRANT USAGE ON SCHEMA public TO "waker@demo-project.iam"`, `GRANT SELECT ON ALL TABLES IN SCHEMA public TO "waker@demo-project.iam"`,
      `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO "waker@demo-project.iam"`]);
    expect((await copy(source, target)).result).toMatchObject({ ok: false, stage: 'dump', targetChanged: false, error: expect.stringMatching(/3 privilege\(s\)/) });
    expect((await copy(source, target, { MOVE_IGNORED_GRANTEES: 'someone-else,waker@demo-project.iam' })).result).toMatchObject({ ok: true, match: true });
  }, 60_000);

  it('copies a database that uses an extension its new owner may install', async () => {
    const source = await sharedDatabase();
    const target = await ownDatabase();
    const inside = await connect('shared', 'boot', undefined, source.name);
    await inside.query('CREATE EXTENSION citext');
    await close(inside);
    await fill(source, [`CREATE TABLE people (email citext)`, `INSERT INTO people VALUES ('A@example.com')`]);
    // citext is a trusted extension: the database's owner may install it on its own server.
    const { result, output } = await copy(source, target);
    expect(result, output).toMatchObject({ ok: true, match: true, source: { tables: 1, rows: '1' } });
    expect(await scalar(target, `SELECT (email = 'a@EXAMPLE.com')::text FROM people`)).toBe('true');
  }, 60_000);

  it('restores a source whose public schema was once recreated, and one with a schema whose name merely starts with "public"', async () => {
    const source = await ownDatabase();
    const target = await sharedDatabase();
    await fill(source, ['DROP SCHEMA public CASCADE', 'CREATE SCHEMA public', 'GRANT USAGE ON SCHEMA public TO PUBLIC', `COMMENT ON SCHEMA public IS 'recreated'`, 'CREATE TABLE kept (id int)', 'INSERT INTO kept VALUES (1)',
      `CREATE SCHEMA "public ${source.owner}"`, `CREATE TABLE "public ${source.owner}".also_kept (id int)`, `INSERT INTO "public ${source.owner}".also_kept VALUES (1), (2)`]);
    const { result, output } = await copy(source, target);
    expect(result, output).toMatchObject({ ok: true, match: true, source: { tables: 2, rows: '3' } });
    expect(await scalar(target, `SELECT count(*)::text FROM "public ${source.owner}".also_kept`)).toBe('2');
    // What the person wrote on the public schema comes along.
    expect(await scalar(target, `SELECT obj_description('public'::regnamespace)`)).toBe('recreated');
  }, 60_000);

  it('reports a restore that stopped part-way as a changed target, and says nothing of what the database said', async () => {
    const source = await ownDatabase();
    const target = await sharedDatabase();
    // A policy for a role that exists only on the source's server: the restore fails on a statement that names it.
    await fill(source, ['CREATE TABLE guarded (id int, card text)', `INSERT INTO guarded VALUES (1, 'private-card-number')`, 'ALTER TABLE guarded ENABLE ROW LEVEL SECURITY', `CREATE POLICY own_rows ON guarded TO ${source.login} USING (true)`]);
    const { result, output } = await copy(source, target);
    expect(result).toMatchObject({ ok: false, stage: 'restore', targetChanged: true, error: expect.stringMatching(/^The copy could not be written to the new database \(pg_restore exit [1-9][0-9]*\)\.$/) });
    expect(output).not.toMatch(new RegExp(`${source.login}|private-card-number|ERROR|${PASSWORD}`));
    expect(databaseMoveCopyVerified(result)).toBe(false);
    // What it left is cleared by the next attempt only because the caller allows it.
    expect((await copy(source, target)).result).toMatchObject({ ok: false, stage: 'check', error: 'The new database is not empty; nothing was changed.' });
  }, 60_000);

  it('ends in a result line, not silence, when the session holding the snapshot dies', async () => {
    const source = await ownDatabase();
    const target = await sharedDatabase();
    await fill(source, ['CREATE TABLE one (id int)']);
    const dying = path.join(root!, 'dying-psql');
    mkdirSync(dying, { recursive: true });
    // The session that holds the snapshot is the only psql call on the source whose answers are not read back through a pipe.
    writeFileSync(path.join(dying, 'psql'), '#!/bin/sh\ncase " $* " in *" -c "*) exec "$REAL_BIN/psql" "$@" ;; esac\nif [ "$1" = "$SOURCE_DATABASE_URL" ] && [ ! -p /dev/stdout ]; then exit 3; fi\nexec "$REAL_BIN/psql" "$@"\n');
    chmodSync(path.join(dying, 'psql'), 0o755);
    const { result } = await copy(source, target, {}, undefined, `${dying}:`);
    expect(result).toEqual({ ok: false, stage: 'dump', targetChanged: false, error: 'The source database could not be read at one point in time; nothing was changed.' });
    expect(await publicRelations(target)).toBe('0');
  }, 60_000);

  it('refuses two servers on different major versions', async () => {
    const source = await ownDatabase();
    const target = await sharedDatabase();
    const older = path.join(root!, 'older-psql');
    mkdirSync(older, { recursive: true });
    writeFileSync(path.join(older, 'psql'), `#!/bin/sh\ncase "$*" in *server_version_num*) if [ "$1" = "$SOURCE_DATABASE_URL" ]; then echo ${(major - 1) * 10000 + 8}; exit 0; fi ;; esac\nexec "$REAL_BIN/psql" "$@"\n`);
    chmodSync(path.join(older, 'psql'), 0o755);
    expect((await copy(source, target, {}, undefined, `${older}:`)).result).toEqual({ ok: false, stage: 'check', targetChanged: false, error: 'The two databases run different PostgreSQL major versions; nothing was changed.' });
  }, 60_000);

  it('carries a comment someone put on an ordinary public schema', async () => {
    const source = await sharedDatabase();
    const target = await ownDatabase();
    await fill(source, [`COMMENT ON SCHEMA public IS 'billing data'`, 'CREATE TABLE one (id int)']);
    expect((await copy(source, target)).result).toMatchObject({ ok: true, match: true });
    expect(await scalar(target, `SELECT obj_description('public'::regnamespace)`)).toBe('billing data');
  }, 60_000);

  it('does not certify a copy whose extension arrived at another version', async () => {
    const source = await sharedDatabase();
    const target = await ownDatabase();
    const inside = await connect('shared', 'boot', undefined, source.name);
    await inside.query(`CREATE EXTENSION citext VERSION '1.5'`);
    await close(inside);
    await fill(source, [`CREATE TABLE people (email citext)`]);
    const { result, output } = await copy(source, target);
    expect(result, output).toMatchObject({ ok: true, match: false, different: ['extensions'] });
    expect(databaseMoveCopyVerified(result)).toBe(false);
  }, 60_000);

  it.each([
    ['another role may connect to the source database', 'source', (name: string) => [`GRANT CONNECT ON DATABASE ${name} TO reporting`], 'dump', /database itself grants access to 1 other role/],
    ['another role may connect to the new database', 'target', (name: string) => [`GRANT CONNECT ON DATABASE ${name} TO reporting`], 'check', /new database itself grants access to 1 other role/],
    ['the new database has a setting of its own', 'target', (name: string) => [`ALTER DATABASE ${name} SET work_mem = '8MB'`], 'check', /new database has 1 setting\(s\) made on the database or the app's role/],
    ['the app\'s role on the source has a setting of its own', 'source', (_name: string, owner: string) => [`ALTER ROLE ${owner} SET search_path = audit`], 'dump', /1 setting\(s\) made on the database or the app's role/],
    ['the source database subscribes to another', 'source', () => [`CREATE SUBSCRIPTION hv_test_in CONNECTION 'dbname=nowhere' PUBLICATION p WITH (connect = false)`], 'dump', /1 subscription\(s\)/],
    ['the new database subscribes to another', 'target', () => [`CREATE SUBSCRIPTION hv_test_out CONNECTION 'dbname=nowhere' PUBLICATION p WITH (connect = false)`], 'check', /new database has 1 subscription\(s\)/],
  ] as Array<[string, 'source' | 'target', (name: string, owner: string) => string[], string, RegExp]>)('refuses when %s', async (_what, where, statements, stage, message) => {
    const source = await ownDatabase();
    const target = await sharedDatabase();
    await fill(source, ['CREATE TABLE one (id int)']);
    const changed = where === 'source' ? source : target;
    for (const server of [servers.own.boot, servers.shared.boot]) await server.query(`DO $$ BEGIN CREATE ROLE reporting NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
    const inside = await connect(changed.side, 'boot', undefined, changed.name);
    for (const statement of statements(changed.name, changed.owner)) await inside.query(statement);
    const { result, output } = await copy(source, target);
    expect(result, output).toMatchObject({ ok: false, stage, targetChanged: false, error: expect.stringMatching(message) });
    expect(await publicRelations(target)).toBe('0');
    await inside.query(`DROP SUBSCRIPTION IF EXISTS hv_test_in`).catch(() => {});
    await inside.query(`DROP SUBSCRIPTION IF EXISTS hv_test_out`).catch(() => {});
    await close(inside);
  }, 60_000);

  it('refuses two databases created with a different encoding or sort order', async () => {
    const source = await ownDatabase(`ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'`);
    const target = await sharedDatabase();
    await fill(source, ['CREATE TABLE one (id int)']);
    expect((await copy(source, target)).result).toEqual({ ok: false, stage: 'check', targetChanged: false, error: 'The two databases were created with a different text encoding or sort order; nothing was changed.' });
  }, 60_000);

  it.each([
    ['may also change rows', [`GRANT UPDATE ON jobs TO "waker@demo-project.iam"`]],
    ['may read only one of the tables, which giving access again would widen', [`REVOKE SELECT ON more_jobs FROM "waker@demo-project.iam"`]],
    ['has no default access to new tables, which giving access again would add', [`ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE SELECT ON TABLES FROM "waker@demo-project.iam"`]],
    ['may read a single column elsewhere', [`CREATE SCHEMA audit`, `CREATE TABLE audit.log (id int, who text)`, `GRANT SELECT (id) ON audit.log TO "waker@demo-project.iam"`]],
  ])('refuses when a role whose access Hypervibe gives again %s', async (_what, extra) => {
    const source = await ownDatabase();
    const target = await sharedDatabase();
    await servers.own.boot.query(`DO $$ BEGIN CREATE ROLE "waker@demo-project.iam" NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
    await fill(source, [`CREATE TABLE jobs (id int)`, `CREATE TABLE more_jobs (id int)`, `CREATE VIEW open_jobs AS SELECT id FROM jobs`, `GRANT USAGE ON SCHEMA public TO "waker@demo-project.iam"`,
      `GRANT SELECT ON ALL TABLES IN SCHEMA public TO "waker@demo-project.iam"`, `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO "waker@demo-project.iam"`]);
    // Exactly what Hypervibe grants, on every table and view: carried on.
    expect((await copy(source, target, { MOVE_IGNORED_GRANTEES: 'waker@demo-project.iam' })).result).toMatchObject({ ok: true, match: true });
    await fill(source, extra);
    const { result, output } = await copy(source, target, { MOVE_IGNORED_GRANTEES: 'waker@demo-project.iam', MOVE_RESET_TARGET: '1' });
    expect(result, output).toMatchObject({ ok: false, stage: 'dump', targetChanged: false, error: expect.stringMatching(/privilege\(s\) granted or taken away/) });
  }, 60_000);

  it('refuses a connection that names more than one server', async () => {
    const source = await ownDatabase();
    const target = await sharedDatabase();
    await fill(source, ['CREATE TABLE one (id int)']);
    const elsewhere = `postgresql://${target.login}:${PASSWORD}@${encodeURIComponent(servers.shared.socket)},${encodeURIComponent(servers.own.socket)}:5432/${target.name}`;
    for (const pair of [[source, { ...target, url: elsewhere }], [{ ...source, url: `${source.url}?host=${servers.own.socket},${servers.shared.socket}` }, target]] as const) {
      expect((await copy(pair[0], pair[1], { MOVE_RESET_TARGET: '1' })).result).toEqual({ ok: false, stage: 'check', targetChanged: false, error: 'A connection names more than one server; nothing was changed.' });
    }
  }, 60_000);

  it('deletes nothing from a target that also holds something of another owner, even when clearing is allowed', async () => {
    const source = await ownDatabase();
    const target = await sharedDatabase();
    await fill(source, ['CREATE TABLE one (id int)']);
    await fill(target, ['CREATE TABLE ours (id int)', 'INSERT INTO ours VALUES (1)']);
    const boot = await connect('shared', 'boot', undefined, target.name);
    await boot.query(`CREATE FUNCTION public.theirs() RETURNS int LANGUAGE sql AS 'SELECT 1'`);
    const { result, output } = await copy(source, target, { MOVE_RESET_TARGET: '1' });
    expect(result, output).toMatchObject({ ok: false, stage: 'check', targetChanged: false, error: expect.stringMatching(/new database holds .*owned by a role other than the app's own.*nothing was changed/) });
    expect(await scalar(target, 'SELECT count(*)::text FROM ours')).toBe('1');
    // The same for a table of another owner, which cannot even be read.
    await boot.query('DROP FUNCTION public.theirs()');
    await boot.query('CREATE TABLE public.their_table (id int)');
    await close(boot);
    expect((await copy(source, target, { MOVE_RESET_TARGET: '1' })).result).toMatchObject({ ok: false, stage: 'check', targetChanged: false });
    expect(await scalar(target, 'SELECT count(*)::text FROM ours')).toBe('1');
  }, 60_000);

  it('fails, never passes, when the definitions of one side cannot be written out', async () => {
    const source = await ownDatabase();
    const target = await sharedDatabase();
    await fill(source, ['CREATE TABLE one (id int)']);
    const broken = path.join(root!, 'broken-restore');
    mkdirSync(broken, { recursive: true });
    // Writing a definitions file "succeeds" and leaves it empty, as a full disk can.
    writeFileSync(path.join(broken, 'pg_restore'), '#!/bin/sh\ncase " $* " in *" -f "*) for A in "$@"; do case "$A" in *.rendered) : > "$A"; exit 0 ;; esac; done ;; esac\nexec "$REAL_BIN/pg_restore" "$@"\n');
    chmodSync(path.join(broken, 'pg_restore'), 0o755);
    const { result } = await copy(source, target, {}, undefined, `${broken}:`);
    expect(result).toMatchObject({ ok: false, targetChanged: false });
    expect(databaseMoveCopyVerified(result)).toBe(false);
  }, 60_000);

  describe('when PostgreSQL writes its definitions between per-run \\restrict and \\unrestrict lines (17.6 and later)', () => {
    const keyed = { WRAP_KEYS: '1' };
    const body = (line: string) => `CREATE OR REPLACE FUNCTION banner() RETURNS text LANGUAGE sql AS $$ SELECT 'first\n${line}\n\nlast' $$`;

    it('still matches a faithful copy: the two keys differ on every run and say nothing about the database', async () => {
      const source = await ownDatabase();
      const target = await sharedDatabase();
      await fill(source);
      const { result, output } = await copy(source, target, keyed);
      expect(result, output).toMatchObject({ ok: true, match: true, different: [] });
      expect(databaseMoveCopyVerified(result)).toBe(true);
    }, 60_000);

    it.each([
      ['a changed function body', body('-- changed')],
      ['a body line that itself looks like such a line', body('\\restrict 0123456789abcdef')],
      ['a body line that is such a line with another key', body('\\unrestrict ffffffffffffffffffffffffffffffff')],
    ])('still does not certify a copy with %s', async (_what, change) => {
      const source = await ownDatabase();
      const target = await sharedDatabase();
      await fill(source);
      const { result, output } = await copy(source, target, keyed, change);
      expect(result, output).toMatchObject({ ok: true, match: false, different: ['definitions'] });
    }, 60_000);

    it('keeps such a line that the app itself wrote, on both sides', async () => {
      const source = await ownDatabase();
      const target = await sharedDatabase();
      await fill(source, [`CREATE FUNCTION banner() RETURNS text LANGUAGE sql AS $$ SELECT 'a\n\\restrict 0123456789abcdef\nb' $$`]);
      expect((await copy(source, target, keyed)).result).toMatchObject({ ok: true, match: true });
      expect((await copy(source, target, { ...keyed, MOVE_RESET_TARGET: '1' }, `CREATE OR REPLACE FUNCTION banner() RETURNS text LANGUAGE sql AS $$ SELECT 'a\nb' $$`)).result).toMatchObject({ ok: true, match: false, different: ['definitions'] });
    }, 60_000);
  });
});
