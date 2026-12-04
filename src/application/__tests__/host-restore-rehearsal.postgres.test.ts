import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { hostRestoreJob, hostRestoreScript, rehearsalOutcome } from '../gcp-host-restore-rehearsal.js';
import { POSTGRES_DATABASE_IDENTITY_SQL } from '../../domain/services/postgres-database-identity.js';
import { parseTransferResult } from '../migration-transfer-gcp.js';
import { postgresBin, postgresMajor, startPostgres, type LocalPostgres } from './pause-fixtures.js';

const run = promisify(execFile);
let source: LocalPostgres;
let identity: string;
const major = postgresMajor();
const targetBin = process.env.HYPERVIBE_TEST_RESTORE_POSTGRES_BIN ?? postgresBin();
const targetMajor = Number(/PostgreSQL\) (\d+)/.exec(execFileSync(targetBin + '/postgres', ['--version'], { encoding: 'utf8' }))![1]);

beforeAll(async () => {
  source = await startPostgres('restore-source');
  await source.boot.query("CREATE ROLE test_owner LOGIN PASSWORD 'fixture-owner-pass'");
  await source.boot.query('CREATE DATABASE app OWNER test_owner');
  const app = await source.connect('test_owner', 'fixture-owner-pass', 'app');
  try {
    identity = (await app.query(POSTGRES_DATABASE_IDENTITY_SQL)).rows[0].identity;
    await app.query('CREATE TABLE invoices (id serial PRIMARY KEY, body text)');
    await app.query('INSERT INTO invoices(body) VALUES ($1),($2)', ['sensitive fixture', 'SET transaction_timeout = 0;']);
  } finally { await source.close(app); }
});

afterAll(async () => { if (source) expect(await source.stop()).toBe(true); });
async function rehearse(id = identity, worker?: string) {
  const script = hostRestoreScript(worker);
  const output = await run('bash', ['-c', script], { env: { ...process.env, TMPDIR: '/tmp', SOURCE_MAJOR: String(major), TARGET_MAJOR: String(targetMajor),
    SERVER_BIN: targetBin, CLIENT_BIN: postgresBin(), EXPECTED_IDENTITY: id,
    SOURCE_DATABASE_URL: 'postgresql://test_owner:fixture-owner-pass@/app?host=' + encodeURIComponent(source.socket) } });
  expect(JSON.stringify(output)).not.toMatch(/sensitive fixture|fixture-owner-pass|invoices/);
  return parseTransferResult(output.stdout);
}
it('restores into an internally created PostgreSQL server and compares every table while leaving the application writable', async () => {
  expect(await rehearse()).toEqual({ ok: true, stage: 'restored' });
  const app = await source.connect('test_owner', 'fixture-owner-pass', 'app');
  try {
    expect((await app.query("INSERT INTO invoices(body) VALUES ('still serving') RETURNING id")).rows).toEqual([{ id: 3 }]);
    await app.query('GRANT SELECT ON invoices TO PUBLIC');
  } finally { await source.close(app); }
  expect(await rehearse()).toEqual({ ok: false, stage: 'grants' });
  expect(await rehearse('12345:617070')).toEqual({ ok: false, stage: 'source' });
}, 90000);
it('recognizes only the expected read-only worker on the source and refuses a worker with a write grant', async () => {
  const worker = 'stage@stage-project.iam';
  await source.boot.query('CREATE ROLE "' + worker + '" LOGIN');
  const app = await source.connect('test_owner', 'fixture-owner-pass', 'app');
  try {
    await app.query('REVOKE SELECT ON invoices FROM PUBLIC');
    await app.query('GRANT USAGE ON SCHEMA public TO "' + worker + '"');
    await app.query('GRANT SELECT ON ALL TABLES IN SCHEMA public TO "' + worker + '"');
    await app.query('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO "' + worker + '"');
    expect(await rehearse(identity, worker)).toEqual({ ok: true, stage: 'restored' });
    await app.query('GRANT UPDATE ON invoices TO "' + worker + '"');
    expect(await rehearse(identity, worker)).toEqual({ ok: false, stage: 'grants' });
  } finally { await source.close(app); }
}, 90000);
it.runIf(major === 18 && targetMajor === 16)('rejects actual PostgreSQL 18 syntax unsupported by PostgreSQL 16 while keeping the source data', async () => {
  const app = await source.connect('test_owner', 'fixture-owner-pass', 'app');
  try {
    await app.query('CREATE TABLE unsupported_feature (answer integer GENERATED ALWAYS AS (42) VIRTUAL)');
    expect(await rehearse()).toEqual({ ok: false, stage: 'restore' });
    expect((await app.query('SELECT count(*)::int AS count FROM invoices')).rows[0].count).toBe(3);
  } finally { await source.close(app); }
}, 90000);
it('targets the observed older server version in staging and mounts only the pinned source login', () => {
  const job = hostRestoreJob({ source: { project: 'stage-project', instance: 'staging', createdAt: '2026-11-01', connection: 'stage-project:us-central1:staging',
    major: 18, secret: 'hv-stage-database-url', version: '4', databaseIdentity: '12345:617070' },
    host: { environment: 'prod', project: 'production-project', instance: 'production', createdAt: '2026-10-01', major: 16 }, runtime: 'runtime' });
  expect(job.image).toBe('postgres:16-bookworm');
  expect(job.env).toMatchObject({ SOURCE_MAJOR: '18', TARGET_MAJOR: '16' });
  expect(job.secretRefs).toEqual({ SOURCE_DATABASE_URL: { secretId: 'hv-stage-database-url', version: '4' } });
  expect(JSON.stringify(job)).not.toContain('production-project');
  expect(rehearsalOutcome({ ok: true, stage: 'grants' }).success).toBe(false);
  expect(rehearsalOutcome({ ok: false, stage: 'secret-sentinel' }).message).not.toContain('secret-sentinel');
});
