import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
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
