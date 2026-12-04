/**
 * hv_migrate's private-network copy when the target is one environment's
 * database on the app's shared database server: the real generated export and
 * restore scripts, run with real PostgreSQL tools against a source set up like
 * a dedicated database and two databases made by the tenant module on one
 * server. Only the upload and download (a stand-in `curl` that copies a local
 * file) and the temporary directory differ from the jobs.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { databaseExportScript, databaseRestoreScript, manifestsMatch, parseTransferResult, sharedTargetExpectation, type DatabaseManifest } from '../migration-transfer-gcp.js';
import { FIXTURE, bin, close, connect, fill, ownDatabase, root, scalar, sharedDatabase, type Database } from './database-move-copy.fixture.js';

let runs = 0;
/** Runs one generated script as its job would, and returns its single result line. */
function run(script: string, env: Record<string, string>, tools_: Record<string, string> = {}) {
  const directory = path.join(root!, `migrate-${++runs}`);
  const tools = path.join(directory, 'tools');
  mkdirSync(tools, { recursive: true });
  const dump = path.join(root!, 'exported.dump');
  const trace = path.join(directory, 'trace');
  writeFileSync(trace, '');
  writeFileSync(path.join(tools, 'curl'), ['#!/bin/sh',
    'while [ $# -gt 0 ]; do case "$1" in',
    '  --upload-file) cp "$2" "$TEST_DUMP" && printf "upload\\n" >> "$TEST_TRACE"; exit $? ;;',
    '  -o) cp "$TEST_DUMP" "$2"; exit $? ;;',
    'esac; shift; done', ''].join('\n'));
  chmodSync(path.join(tools, 'curl'), 0o755);
  for (const [name, body] of Object.entries(tools_)) { writeFileSync(path.join(tools, name), body); chmodSync(path.join(tools, name), 0o755); }
  // hv_migrate's scripts set pipefail, which the job image's shell has and dash has not; the existing script tests run them with bash too.
  const execution = spawnSync('bash', ['-c', script.replaceAll('/tmp/', `${directory}/`)], { encoding: 'utf8', timeout: 120_000,
    env: { PATH: `${tools}:${bin}:/usr/bin:/bin`, UPLOAD_URL: 'https://fixture.invalid/put', DUMP_URL: 'https://fixture.invalid/get', TEST_DUMP: dump, TEST_TRACE: trace, ...env } });
  const shown = `${execution.stdout}\n${execution.stderr}`;
  expect(execution.status, shown).toBe(0);
  expect(execution.stdout.trim().split('\n'), shown).toHaveLength(1);
  return { result: parseTransferResult(execution.stdout) as { ok: boolean; error?: string; source?: DatabaseManifest; target?: DatabaseManifest; sourceIdentity?: string; restoreWarnings?: number },
    uploaded: readFileSync(trace, 'utf8').includes('upload'), dump };
}
const exportFrom = (source: Database, sharedTarget: boolean) => run(databaseExportScript({ sharedTarget }), { SOURCE_DATABASE_URL: source.url });
const restoreInto = (connection: Database, expected: Pick<Database, 'name' | 'owner'>, source: Database) => run(databaseRestoreScript({ sharedTarget: true }),
  { DATABASE_URL: connection.url, SOURCE_DATABASE_IDENTITY: source.identity, ...sharedTargetExpectation({ databaseName: expected.name, owner: expected.owner }) });

const NEIGHBOUR = [`CREATE TABLE kept (id integer PRIMARY KEY, note text)`, `INSERT INTO kept SELECT n, 'neighbour ' || n FROM generate_series(1, 30) n`, `CREATE SEQUENCE kept_numbers START 77`];
/** Everything the neighbour holds, as its own login sees it. */
const holdings = (database: Database) => scalar(database, `SELECT (SELECT count(*) || ':' || coalesce(sum(id), 0) FROM kept) || '|' ||
  (SELECT string_agg(c.relname || ':' || pg_catalog.pg_get_userbyid(c.relowner), ',' ORDER BY c.relname) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public')`);

describe('a Railway copy into one environment\'s database on the shared server', () => {
  it('fills that database as its owner, can be repeated, and never touches the other environment\'s database on the same server', async () => {
    const source = await ownDatabase();
    await fill(source, FIXTURE);
    const staging = await sharedDatabase();
    const production = await sharedDatabase();
    await fill(production, NEIGHBOUR);
    const before = await holdings(production);
    expect(before).toMatch(/^30:465\|/);

    const exported = exportFrom(source, true);
    expect(exported.result, JSON.stringify(exported.result)).toMatchObject({ ok: true, sourceIdentity: source.identity });
    expect(exported.uploaded).toBe(true);

    for (const round of ['first copy', 'copy again over the first']) {
      const restored = restoreInto(staging, staging, source);
      expect(restored.result, `${round}: ${JSON.stringify(restored.result)}`).toMatchObject({ ok: true, restoreWarnings: 0 });
      expect(manifestsMatch(exported.result.source, restored.result.target), round).toEqual({ match: true, differences: [] });
      // The app's own login still opens its database, owns what was copied and can go on creating there.
      expect(await scalar(staging, `SELECT count(*)::text FROM customers`)).toBe('200');
      expect(await scalar(staging, `SELECT string_agg(DISTINCT pg_catalog.pg_get_userbyid(c.relowner), ',') FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('public', 'audit')`)).toBe(staging.owner);
      await fill(staging, [`CREATE TABLE written_after_copy (id integer)`, `CREATE SCHEMA made_after_copy`]);
      expect(await holdings(production), round).toBe(before);
    }
    // What the app wrote between the copies was replaced by the second one, and only in its own database.
    expect(await scalar(staging, `SELECT to_regclass('public.written_after_copy') IS NULL`)).toBe(false);
    const again = restoreInto(staging, staging, source);
    expect(again.result.ok).toBe(true);
    expect(await scalar(staging, `SELECT (to_regclass('public.written_after_copy') IS NULL)::text || (to_regnamespace('made_after_copy') IS NULL)::text`)).toBe('truetrue');
    expect(await holdings(production)).toBe(before);
  }, 180_000);

  it('exports and fingerprints a running source from one moment, so a write made while it is exported cannot fail the comparison', async () => {
    const source = await ownDatabase();
    await fill(source, [...FIXTURE, `CREATE TABLE heartbeat (id integer PRIMARY KEY, beat integer)`, `INSERT INTO heartbeat VALUES (1, 0)`]);
    const target = await sharedDatabase();
    // The app's worker stamps a row between the fingerprint and the dump, as a job queue does every minute.
    const exported = run(databaseExportScript({ sharedTarget: true }), { SOURCE_DATABASE_URL: source.url }, { pg_dump: ['#!/bin/sh',
      `${bin}/psql "$SOURCE_DATABASE_URL" -X -q -v ON_ERROR_STOP=1 -c "UPDATE heartbeat SET beat = beat + 1" >/dev/null || exit 9`,
      `exec ${bin}/pg_dump "$@"`, ''].join('\n') });
    expect(exported.result, JSON.stringify(exported.result)).toMatchObject({ ok: true });
    expect(await scalar(source, `SELECT beat::text FROM heartbeat`)).toBe('1');
    const restored = restoreInto(target, target, source);
    expect(restored.result, JSON.stringify(restored.result)).toMatchObject({ ok: true });
    expect(manifestsMatch(exported.result.source, restored.result.target)).toEqual({ match: true, differences: [] });
    expect(await scalar(target, `SELECT beat::text FROM heartbeat`)).toBe('0');
  }, 180_000);

  it('refuses, before clearing anything, a connection that opens another environment\'s database or a role that is not the owner', async () => {
    const source = await ownDatabase();
    await fill(source, [`CREATE TABLE moved (id integer)`, `INSERT INTO moved VALUES (1)`]);
    const staging = await sharedDatabase();
    const production = await sharedDatabase();
    await fill(production, NEIGHBOUR);
    const before = await holdings(production);
    expect(exportFrom(source, true).result.ok).toBe(true);
    const refusal = { ok: false, error: 'The target connection does not open this environment\'s own database on the shared database server as its owner; no data was replaced.' };
    // The job for staging handed production's connection.
    expect(restoreInto(production, staging, source).result).toEqual(refusal);
    // Staging's own connection, but the job was told to expect another owner.
    expect(restoreInto(staging, { name: staging.name, owner: production.owner }, source).result).toEqual(refusal);
    // A job that was told nothing to expect.
    expect(run(databaseRestoreScript({ sharedTarget: true }), { DATABASE_URL: production.url, SOURCE_DATABASE_IDENTITY: source.identity }).result).toEqual(refusal);
    expect(await holdings(production)).toBe(before);
    expect(await scalar(staging, `SELECT to_regclass('public.moved') IS NULL`)).toBe(true);
  }, 120_000);

  it('refuses a source that uses an extension before anything is exported, and only when the target is on the shared server', async () => {
    const source = await ownDatabase();
    await fill(source, [`CREATE TABLE moved (id integer)`, `INSERT INTO moved VALUES (1)`]);
    const boot = await connect('own', 'boot', undefined, source.name);
    const available = (await boot.query(`SELECT name FROM pg_catalog.pg_available_extensions WHERE name IN ('pg_trgm', 'pgcrypto', 'citext', 'hstore', 'btree_gin') ORDER BY name LIMIT 1`)).rows[0]?.name as string | undefined;
    if (!available) { await close(boot); throw new Error('These PostgreSQL tools ship no extension to test with.'); }
    await boot.query(`CREATE EXTENSION ${available}`);
    await close(boot);
    const dump = path.join(root!, 'exported.dump');
    rmSync(dump, { force: true });
    const refused = exportFrom(source, true);
    expect(refused.result).toEqual({ ok: false, error: `The source database uses extensions (${available}) that the app logins cannot install on the shared database server. Give the target environment a database server of its own to migrate this database. Nothing was exported or changed.` });
    expect(refused.uploaded).toBe(false);
    expect(existsSync(dump)).toBe(false);
    // A target with a server of its own takes the same source as before.
    const dedicated = exportFrom(source, false);
    expect(dedicated.result.ok).toBe(true);
    expect(dedicated.uploaded).toBe(true);
  }, 120_000);
});
