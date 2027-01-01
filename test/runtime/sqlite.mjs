// Open state created by the shipping adapter. Never copy an operator's database.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { endianness, tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const command = path.resolve(process.argv[2]);
const history = JSON.parse(readFileSync(new URL(
  '../../src/adapters/db/__tests__/fixtures/historical-migration-objects.json', import.meta.url), 'utf8'));
const dir = mkdtempSync(path.join(tmpdir(), 'hv-sqlite-'));
const env = { ...getDefaultEnvironment(), HOME: dir, USERPROFILE: dir, HYPERVIBE_DATA_DIR: dir };
process.env.HYPERVIBE_DATA_DIR = dir;
process.env.HYPERVIBE_SECRET_KEY = '00'.repeat(32);
const { initializeDatabase, SqliteAdapter } = await import('../../.build/runtime-source/adapters/db/sqlite.adapter.js');
const client = new Client({ name: 'sqlite-contract', version: '1' });

function snapshot() {
  return readdirSync(dir).sort().map(name => {
    const file = path.join(dir, name);
    const { mode, mtimeNs } = statSync(file, { bigint: true });
    return { name, mode, mtimeNs, bytes: readFileSync(file) };
  });
}

async function call(name, input) {
  const before = snapshot();
  const cli = spawnSync(command, [name, '--input', '-', '--json'], {
    cwd: dir, env, input: JSON.stringify(input), encoding: 'utf8', timeout: 15_000,
  });
  if (cli.error) throw cli.error;
  const result = JSON.parse(cli.stdout);
  assert.equal(cli.status, result.ok ? 0 : 1, cli.stderr);
  const mcp = await client.callTool({ name: 'hv_' + name, arguments: input });
  assert.deepEqual(mcp.structuredContent, result);
  assert.equal(mcp.isError ?? false, !result.ok);
  assert.doesNotMatch(cli.stdout + cli.stderr + JSON.stringify(mcp), /fixture-secret|untrusted-marker|sk-proj-|_ghp_|SG\./);
  assert.deepEqual(snapshot(), before, 'inspection changed SQLite files or permissions');
  return { result, mcp };
}

async function inspect(input = {}) {
  const { result, mcp } = await call('inspect', input);
  for (const provider of result.data?.providers ?? []) {
    for (const { scope, status } of provider.connections) {
      assert(mcp.content.some(item => item.text?.includes(`${scope ?? 'global'} · saved status ${status}`)));
    }
  }
  return result;
}

async function connections() {
  const result = await inspect();
  assert.equal(result.ok, true, result.error?.message);
  const cloud = result.data.providers.find(p => p.provider === 'cloudrun');
  assert.equal(cloud.connections.length, 1);
  return cloud.connections[0];
}

async function blocked(input) {
  const result = await inspect(input);
  assert.equal(result.ok, false);
  assert.equal(result.agentInstruction.action, 'stop_and_report');
  assert.equal(result.error.details?.connectionSetup, undefined);
  assert.equal(result.error.details?.suggestedCall, undefined);
  assert.equal(result.data, undefined);
}

try {
  await client.connect(new StdioClientTransport({ command, args: ['mcp'], cwd: dir, env }));
  assert.equal((await inspect()).ok, true);
  const file = path.join(dir, 'hypervibe.db');
  const db = initializeDatabase(file).getDb();
  const empty = await inspect();
  assert(empty.data.providers.every(provider => provider.connections.length === 0));
  await blocked({ provider: 'aws' });
  db.pragma('wal_autocheckpoint = 0');
  db.exec(`
    INSERT INTO connections (id, provider, scope, status, credentials_encrypted) VALUES
      ('one', 'cloudrun', 'team/store#gcp:fixture-project', 'pending', 'fixture-secret'),
      ('two', 'aws', NULL, 'verified', 'fixture-secret'),
      ('three', 'azure', 'team/*', 'failed', 'fixture-secret');
  `);
  assert.deepEqual(await connections(), { scope: 'team/store#gcp:fixture-project', status: 'pending' });
  const { providers } = (await inspect()).data;
  assert.deepEqual(providers.find(p => p.provider === 'aws').connections, [{ scope: null, status: 'verified' }]);
  assert.deepEqual(providers.find(p => p.provider === 'azure').connections, [{ scope: 'team/*', status: 'failed' }]);
  await blocked({ provider: 'aws', resource: 'connection' });
  await blocked({ provider: 'aws', scope: '123456789012', resource: 'connection', region: 'us-west-2' });
  db.pragma('wal_checkpoint(TRUNCATE)');
  assert.equal((await connections()).status, 'pending');
  db.pragma('cache_size = 2');
  db.exec(`BEGIN IMMEDIATE; UPDATE connections SET status = 'verified' WHERE id = 'one';
    CREATE TABLE spill(v BLOB); INSERT INTO spill VALUES(zeroblob(131072));`);
  assert(statSync(file + '-wal').size > 0, 'expected uncommitted frames');
  assert.equal((await connections()).status, 'pending');
  db.exec("ROLLBACK; UPDATE connections SET status = 'verified' WHERE id = 'one'");
  assert.equal((await connections()).status, 'verified');
  const live = snapshot();
  db.exec("BEGIN IMMEDIATE; UPDATE connections SET status = 'failed' WHERE id = 'one'");
  assert.equal((await connections()).status, 'verified');
  db.exec('COMMIT');
  assert.equal((await connections()).status, 'failed');
  SqliteAdapter.resetInstance();
  assert.deepEqual(readdirSync(dir), ['hypervibe.db']);
  assert.equal((await connections()).status, 'failed');

  const base = readFileSync(file);
  // A broken committed frame must not silently resurrect the older pending row.
  const header = live.find(f => f.name.endsWith('-shm')).bytes;
  const wal = live.find(f => f.name.endsWith('-wal')).bytes;
  const frames = endianness() === 'LE' ? header.readUInt32LE(16) : header.readUInt32BE(16);
  const end = 32 + frames * (24 + wal.readUInt32BE(8));
  assert(frames > 0 && end <= wal.length);
  for (const part of live) writeFileSync(path.join(dir, part.name), part.bytes, { mode: 0o600 });
  assert.equal((await connections()).status, 'verified');
  writeFileSync(file + '-wal', wal.subarray(0, end - 1));
  await blocked();
  wal[end - 1] ^= 1;
  writeFileSync(file + '-wal', wal);
  await blocked();
  rmSync(file + '-wal');
  await blocked();
  rmSync(file + '-shm');

  for (const sql of [
    "INSERT INTO schema_migrations(version, name) VALUES (100, 'untrusted-marker')",
    "UPDATE schema_migrations SET name = 'untrusted-marker' WHERE version = 3",
    'DELETE FROM schema_migrations WHERE version = 7',
    "UPDATE connections SET status = 'untrusted-marker' WHERE id = 'two'",
    "INSERT INTO connections(id, provider, scope, status, credentials_encrypted) VALUES ('dup', 'aws', 'GLOBAL', 'failed', 'fixture-secret')",
    "UPDATE connections SET scope = 'fixture-secret=bad' WHERE id = 'three'",
    "UPDATE connections SET scope = 'sk-proj-" + 'a'.repeat(80) + "' WHERE id = 'three'",
    "UPDATE connections SET scope = 'org/_ghp_" + 'a'.repeat(32) + "' WHERE id = 'three'",
    "UPDATE connections SET scope = 'SG." + 'a'.repeat(22) + "." + 'b'.repeat(43) + "' WHERE id = 'three'",
    'DROP INDEX idx_runs_running_apply_environment',
  ]) {
    writeFileSync(file, base);
    initializeDatabase(file).getDb().exec(sql);
    await blocked();
    SqliteAdapter.resetInstance();
  }
  for (const [companion, kind] of [[true, 'rotation'], [false, 'login']]) {
    writeFileSync(file, base);
    const old = initializeDatabase(file).getDb();
    old.exec('DELETE FROM schema_migrations WHERE version > 11');
    if (companion) {
      old.exec(`DROP INDEX idx_runs_running_apply_environment; DROP INDEX idx_runs_succeeded_apply_plan;
        UPDATE schema_migrations SET name = 'companion_read_model_v1' WHERE version = 11;`);
      for (const object of history.companion) old.exec(object.sql);
    }
    for (const object of history[kind]) old.exec(object.sql);
    old.prepare('INSERT INTO schema_migrations(version, name) VALUES (12, ?)').run(
      kind === 'rotation' ? 'rotation_workflow_snapshots' : 'provider_login_sessions');
    assert.equal((await connections()).status, 'failed');
    old.exec(kind === 'rotation' ? 'DROP INDEX idx_rotation_workflows_project_created' : 'DROP INDEX idx_provider_login_scope');
    await blocked();
    SqliteAdapter.resetInstance();
  }
  writeFileSync(file, base);
  const { checkRuns } = await import('./runs.mjs');
  await checkRuns(initializeDatabase(file).getDb(), client, call);
} finally {
  SqliteAdapter.resetInstance();
  await client.close();
  rmSync(dir, { recursive: true, force: true });
}
