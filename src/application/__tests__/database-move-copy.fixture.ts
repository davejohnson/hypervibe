/**
 * The copy-and-verify job for moving a database between an environment's own
 * server and the app's shared server, run as the real generated script against
 * two disposable local PostgreSQL servers: one set up the way Hypervibe sets
 * up a dedicated database (two logins acting as `app_owner`, which owns the
 * database), one the way it sets up the shared server (an administrator who is
 * no superuser, and a tenant made by the tenant module). Only the temporary
 * directory and the PATH to the PostgreSQL tools differ from the job.
 *
 * Shared setup: every file that imports this starts its own two servers. The
 * tests are split over several files so they run side by side.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, expect, vi } from 'vitest';
import { ensureTenant, setTenantLoginPassword, tenantNames, type TenantServer } from '../../adapters/providers/database/tenant-database.js';
import { databaseMoveCopyScript, type DatabaseMoveCopyResult } from '../database-move-copy.js';
import { parseTransferResult } from '../migration-transfer-gcp.js';
import { POSTGRES_DATABASE_IDENTITY_SQL } from '../../domain/services/postgres-database-identity.js';

export function postgresBin(): string {
  const candidates = [process.env.HYPERVIBE_TEST_POSTGRES_BIN, '/Applications/Postgres.app/Contents/Versions/16/bin'].filter((entry): entry is string => Boolean(entry));
  try { candidates.push(execFileSync('pg_config', ['--bindir'], { encoding: 'utf8' }).trim()); } catch { /* runner installation below */ }
  if (existsSync('/usr/lib/postgresql')) for (const version of readdirSync('/usr/lib/postgresql').sort((a, b) => Number(b) - Number(a))) candidates.push(`/usr/lib/postgresql/${version}/bin`);
  const bin = candidates.find((candidate) => existsSync(path.join(candidate, 'initdb')) && existsSync(path.join(candidate, 'pg_ctl')));
  if (!bin) throw new Error('PostgreSQL tools are required for the database move tests.');
  return bin;
}

export const bin = postgresBin();
export const major = Number(/\(PostgreSQL\) (\d+)/.exec(execFileSync(`${bin}/postgres`, ['--version'], { encoding: 'utf8' }))?.[1]);
export const PASSWORD = 'synthetic-password-0123456789';
export const ADMIN = 'tenant_admin';
export let root: string | undefined;
export const servers: Record<'own' | 'shared', { directory: string; socket: string; boot: pg.Client }> = {} as never;
export const opened = new Set<pg.Client>();

export const stop = () => {
  for (const server of Object.values(servers)) {
    if (existsSync(path.join(server.directory, 'data/postmaster.pid'))) spawnSync(`${bin}/pg_ctl`, ['-D', path.join(server.directory, 'data'), '-m', 'fast', '-w', 'stop'], { stdio: 'pipe' });
  }
};
export async function connect(side: 'own' | 'shared', user: string, password: string | undefined, database: string): Promise<pg.Client> {
  const client = new pg.Client({ host: servers[side].socket, user, password, database, connectionTimeoutMillis: 10_000 });
  client.on('error', () => {});
  await client.connect();
  opened.add(client);
  return client;
}
export const close = async (client: pg.Client) => { opened.delete(client); await client.end().catch(() => {}); };
export const url = (side: 'own' | 'shared', user: string, database: string) => `postgresql://${user}:${PASSWORD}@${encodeURIComponent(servers[side].socket)}:5432/${database}`;

export interface Database { side: 'own' | 'shared'; name: string; login: string; owner: string; url: string; identity: string }
export const identityOf = async (side: 'own' | 'shared', name: string) => {
  const inside = await connect(side, 'boot', undefined, name);
  try { return String((await inside.query(POSTGRES_DATABASE_IDENTITY_SQL)).rows[0].identity); } finally { await close(inside); }
};
export let counter = 0;

/** A database as Hypervibe leaves a dedicated one: owned by app_owner, which both logins act as. One server holds several here; each has its own roles. */
export async function ownDatabase(create = ''): Promise<Database> {
  const id = ++counter;
  const name = `own_${id}`, owner = `own_${id}_owner`, login = `own_${id}_a`;
  const { boot } = servers.own;
  await boot.query(`CREATE ROLE ${owner} NOLOGIN`);
  await boot.query(`CREATE ROLE ${login} LOGIN PASSWORD '${PASSWORD}' IN ROLE ${owner}`);
  await boot.query(`ALTER ROLE ${login} SET role = '${owner}'`);
  await boot.query(`CREATE DATABASE ${name} OWNER ${owner} TEMPLATE template0 ${create}`);
  const inside = await connect('own', 'boot', undefined, name);
  await inside.query(`ALTER SCHEMA public OWNER TO ${owner}`);
  await close(inside);
  return { side: 'own', name, login, owner, url: url('own', login, name), identity: await identityOf('own', name) };
}

export let tenants: TenantServer;
/** A database on the shared server, made by the tenant module as its non-superuser administrator. */
export async function sharedDatabase(): Promise<Database & { tenant: { names: ReturnType<typeof tenantNames>; tenantId: string } }> {
  const identity = { names: tenantNames(`move_${++counter}`), tenantId: `env-${counter}` };
  await ensureTenant(tenants, { ...identity, connectionLimit: 10, allocate: true });
  await setTenantLoginPassword(tenants, { ...identity, login: identity.names.logins[0], password: PASSWORD });
  return { side: 'shared', name: identity.names.database, login: identity.names.logins[0], owner: identity.names.owner, url: url('shared', identity.names.logins[0], identity.names.database), tenant: identity, identity: await identityOf('shared', identity.names.database) };
}

/** Everything the verification has to see, written as the app's own login. */
export const FIXTURE = [
  `CREATE TYPE mood AS ENUM ('sad', 'ok', 'happy')`,
  `CREATE TABLE customers (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL, mood mood DEFAULT 'ok', joined timestamptz DEFAULT '2026-01-02 03:04:05+00')`,
  `INSERT INTO customers (name, mood) SELECT 'customer ' || n, 'happy' FROM generate_series(1, 200) n`,
  `CREATE TABLE "a|b" (id serial PRIMARY KEY, note text)`,
  `INSERT INTO "a|b" (note) VALUES ('first'), ('second')`,
  `CREATE TABLE "we""ird name" (payload jsonb, raw bytea, amount numeric(12, 2))`,
  `INSERT INTO "we""ird name" VALUES ('{"k": [1, 2]}', '\\xdeadbeef', 12.50)`,
  `CREATE TABLE never_filled (id bigint)`,
  `CREATE TABLE shadowed (t text, hv_move_row text, payload text)`,
  `INSERT INTO shadowed VALUES ('same', 'same', 'one'), ('same', 'same', 'two')`,
  `COMMENT ON TABLE shadowed IS 'columns named like aliases'`,
  `CREATE TABLE orders (id bigserial PRIMARY KEY, customer integer REFERENCES customers (id), total numeric) PARTITION BY RANGE (id)`,
  `CREATE TABLE orders_low PARTITION OF orders FOR VALUES FROM (1) TO (1000)`,
  `INSERT INTO orders (customer, total) SELECT n, n * 1.5 FROM generate_series(1, 50) n`,
  `CREATE INDEX customers_by_name ON customers (lower(name))`,
  `CREATE VIEW happy_customers AS SELECT id, name FROM customers WHERE mood = 'happy'`,
  `CREATE MATERIALIZED VIEW totals AS SELECT customer, sum(total) AS total FROM orders GROUP BY customer`,
  `CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.name := trim(NEW.name); RETURN NEW; END $$`,
  `CREATE TRIGGER tidy BEFORE INSERT ON customers FOR EACH ROW EXECUTE FUNCTION touch()`,
  `CREATE FUNCTION banner() RETURNS text LANGUAGE sql AS $$ SELECT 'first
-- kept as written

last' $$`,
  `CREATE SCHEMA audit`,
  `CREATE SEQUENCE audit.ticket START 500 INCREMENT 5`,
  `SELECT nextval('audit.ticket')`,
  `CREATE SEQUENCE audit.unused START 7`,
  `SELECT setval('audit.unused', 42, false)`,
  `SELECT lo_from_bytea(0, decode(repeat('00ff10', 5000), 'hex'))`,
];
export async function fill(database: Database, statements: string[] = FIXTURE): Promise<void> {
  const client = await connect(database.side, database.login, PASSWORD, database.name);
  for (const statement of statements) await client.query(statement);
  await close(client);
}
export const scalar = async (database: Database, sql: string) => {
  const client = await connect(database.side, database.login, PASSWORD, database.name);
  try { return Object.values((await client.query(sql)).rows[0] ?? {})[0]; } finally { await close(client); }
};

export let work: string;
export let shims: string;
/** The strictest POSIX shell on this machine: the job image's `/bin/sh` is BusyBox ash, which is closer to dash than to bash. */
export const shell = existsSync('/bin/dash') ? '/bin/dash' : 'sh';
export interface Run { result: DatabaseMoveCopyResult; output: string; code: number | null }
/**
 * Runs the generated script with the same shell command the job uses. `afterRestore` is SQL a stand-in pg_restore runs on
 * the target once the real restore has finished; `path` puts other stand-ins first. Whatever happens, the job must exit 0
 * and print exactly one line: its result. Anything else in its output could be a database message.
 */
export async function copy(source: Database, target: Database, env: Record<string, string> = {}, afterRestore?: string, before = '', program = databaseMoveCopyScript()): Promise<Run> {
  const script = program.replaceAll('/tmp/hv-move', work);
  const { output, code } = await new Promise<{ output: string; code: number | null }>((resolve) => {
    const child = spawn(shell, ['-c', script], { env: { PATH: `${before}${afterRestore || env.WRAP_KEYS ? `${shims}:` : ''}${bin}:${process.env.PATH}`, SOURCE_DATABASE_URL: source.url, DATABASE_URL: target.url, PGTZ: 'UTC',
      MOVE_SOURCE_IDENTITY: source.identity, MOVE_TARGET_IDENTITY: target.identity, REAL_BIN: bin, ...(afterRestore ? { AFTER_RESTORE: afterRestore } : {}), ...env } });
    let text = '';
    child.stdout.on('data', (chunk) => { text += String(chunk); });
    child.stderr.on('data', (chunk) => { text += String(chunk); });
    child.on('close', (status) => resolve({ output: text, code: status }));
  });
  const shown = output;
  expect(code, shown).toBe(0);
  expect(output.trim().split('\n'), shown).toHaveLength(1);
  expect(output.startsWith('HV_TRANSFER_RESULT {'), shown).toBe(true);
  return { result: parseTransferResult(output) as unknown as DatabaseMoveCopyResult, output: shown, code };
}
export const publicRelations = (database: Database) => scalar(database, `SELECT count(*)::text FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public'`);

beforeAll(async () => {
  root = mkdtempSync('/tmp/hv-move-test-');
  process.once('exit', stop);
  work = path.join(root, 'work');
  shims = path.join(root, 'shims');
  mkdirSync(shims);
  // The real restore, then a change to the target the verification must notice.
  writeFileSync(path.join(shims, 'pg_restore'), [
    '#!/bin/sh',
    // Writing definitions out as text: with WRAP_KEYS, as newer PostgreSQL does it, between a \\restrict and an \\unrestrict line carrying a key made up for that one run.
    // Where the tools at hand already write such lines themselves (17.6 and later), theirs are the test and nothing is added.
    'case " $* " in *" -f "*) "$REAL_BIN/pg_restore" "$@" || exit $?',
    '  if [ "${WRAP_KEYS:-0}" = 1 ]; then for A in "$@"; do case "$A" in *.rendered) if grep -m 1 -E "^(SET |.restrict [A-Za-z0-9]+$)" "$A" | grep -q restrict; then continue; fi; KEY=$(od -An -N16 -tx1 /dev/urandom | tr -d " \\n"); { printf "%s\\n" "\\\\restrict $KEY"; cat "$A"; printf "%s\\n" "\\\\unrestrict $KEY"; } > "$A.keyed" && mv "$A.keyed" "$A" ;; esac; done; fi',
    '  exit 0 ;; esac',
    'case " $* " in *" -d "*) ;; *) exec "$REAL_BIN/pg_restore" "$@" ;; esac',
    '"$REAL_BIN/pg_restore" "$@" || exit $?',
    'if [ -n "${AFTER_RESTORE:-}" ]; then "$REAL_BIN/psql" "$DATABASE_URL" -X -q -v ON_ERROR_STOP=1 -c "$AFTER_RESTORE" >/dev/null; fi',
    '',
  ].join('\n'));
  chmodSync(path.join(shims, 'pg_restore'), 0o755);
  for (const side of ['own', 'shared'] as const) {
    const serverBin = side === 'shared' ? process.env.HYPERVIBE_TEST_MOVE_TARGET_BIN ?? bin : bin;
    const directory = path.join(root, side);
    const socket = path.join(directory, 's');
    mkdirSync(socket, { recursive: true });
    execFileSync(`${serverBin}/initdb`, ['-D', path.join(directory, 'data'), '-U', 'boot', '--auth-local=trust', '--auth-host=reject', '--no-locale'], { stdio: 'pipe' });
    writeFileSync(path.join(directory, 'data/postgresql.conf'), `listen_addresses = ''\nunix_socket_directories = '${socket}'\nunix_socket_permissions = 0700\npassword_encryption = 'scram-sha-256'\nmax_connections = 60\n`);
    writeFileSync(path.join(directory, 'data/pg_hba.conf'), 'local all boot trust\nlocal all all scram-sha-256\n');
    execFileSync(`${serverBin}/pg_ctl`, ['-D', path.join(directory, 'data'), '-l', path.join(directory, 'postgres.log'), '-w', 'start'], { stdio: 'pipe' });
    servers[side] = { directory, socket, boot: undefined as never };
    servers[side].boot = await connect(side, 'boot', undefined, 'postgres');
  }
  await servers.shared.boot.query(`CREATE ROLE ${ADMIN} LOGIN CREATEROLE CREATEDB PASSWORD '${PASSWORD}'`);
  const admin = await connect('shared', ADMIN, PASSWORD, 'postgres');
  tenants = {
    admin: { query: (text, values) => admin.query(text, values) },
    inDatabase: async (database, inner) => {
      const client = await connect('shared', ADMIN, PASSWORD, database);
      try { return await inner({ query: (text, values) => client.query(text, values) }); } finally { await close(client); }
    },
  };
}, 120_000);

afterEach(() => { vi.unstubAllGlobals(); });

afterAll(async () => {
  try {
    for (const client of [...opened]) await close(client);
  } finally {
    stop();
    if (root) {
      const stopped = Object.values(servers).every((server) => !existsSync(path.join(server.directory, 'data/postmaster.pid')));
      rmSync(root, { recursive: true, force: true });
      expect(stopped).toBe(true);
    }
  }
}, 60_000);

export const A = '7400000000000000001:617070';
export const B = '7400000000000000002:617070';
export const jobSide = (identity: string, secretId: string, instance: string) => ({ identity, secret: { secretId, version: '1' }, connectionName: `demo-project:us-central1:${instance}` });
