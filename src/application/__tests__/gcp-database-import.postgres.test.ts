import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import * as transfer from '../../domain/services/postgres-transfer.service.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import * as sql from '../../adapters/providers/gcp/gcp-data.client.js';
import * as secrets from '../../adapters/providers/gcp/gcp-secret-manager.client.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { startPostgres, postgresBin, type LocalPostgres } from './pause-fixtures.js';
import { registerCoreTools } from '../../tools/core.tools.js';
import { createCommandContext } from '../context.js';
import { CommandRegistry } from '../commands.js';
import * as engine from '../infrastructure-engine.js';
import * as login from '../infrastructure-engine-database.js';
import * as archive from '../../domain/services/postgres-archive.service.js';

let server: LocalPostgres;
let directory: string, bin: string, file: string, version: number;
const cloudProject = 'example-project', region = 'us-west1', instance = 'app-db';
const connection = [cloudProject, region, instance].join(':');
const password = 'synthetic-not-a-real-key';

function sqlQuery(query: string, database = 'postgres') {
  return execFileSync(path.join(bin, 'psql'), ['-h', directory, '-p', '5432', '-U', 'boot', '-d', database, '-XAt',
    '-v', 'ON_ERROR_STOP=1', '-c', query], { encoding: 'utf8', stdio: 'pipe' }).trim();
}

beforeAll(async () => {
  bin = postgresBin();
  server = await startPostgres('hv-import');
  directory = server.socket;
  file = path.join(mkdtempSync(path.join(directory, 'backups-')), 'records.dump');
  version = Number(sqlQuery("SELECT current_setting('server_version_num')::int / 10000"));
  sqlQuery(`CREATE ROLE app_owner NOLOGIN; CREATE ROLE app_a LOGIN PASSWORD '${password}'; CREATE ROLE app_b LOGIN;
    GRANT app_owner TO app_a, app_b; ALTER ROLE app_a SET role = 'app_owner'; ALTER ROLE app_b SET role = 'app_owner';
    CREATE TABLE example(id integer primary key, title text); INSERT INTO example VALUES (1,'synthetic record'), (2,'another');`);
  sqlQuery('CREATE DATABASE app OWNER app_owner');
  sqlQuery('ALTER SCHEMA public OWNER TO app_owner; REVOKE ALL ON DATABASE app FROM PUBLIC; GRANT CONNECT ON DATABASE app TO app_a, app_b;', 'app');
}, 60_000);
afterAll(async () => { if (server) expect(await server.stop()).toBe(true); });
beforeEach(() => {
  vi.stubEnv('PATH', bin + path.delimiter + process.env.PATH);
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected network request'); }));
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(mkdtempSync(path.join(directory, 'state-')), 'test.db')).migrate();
  sqlQuery('DROP TABLE IF EXISTS example', 'app');
  execFileSync(path.join(bin, 'pg_dump'), ['-h', directory, '-p', '5432', '-U', 'boot', '-d', 'postgres', '-Fc', '-f', file]);
});
afterEach(() => {
  SqliteAdapter.resetInstance();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function fixture() {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'archive-test', defaultPlatform: 'cloudrun' });
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: { staging: {
    hosting: { provider: 'cloudrun', region, gcpProjectId: cloudProject }, services: { web: {} },
    database: { provider: 'cloudsql', engine: 'postgres', version, placement: 'dedicated', appAccess: 'database-only' },
  } } });
  new ProjectSpecRepository().insert(project.id, 1, spec);
  const environment = ctx.repos.environments.create({ projectId: project.id, name: 'staging', platformBindings: {
    provider: 'cloudrun', projectId: cloudProject, environmentId: region, region,
    engine: { kind: 'opentofu', database: { instanceName: instance } } } });
  const native = { state: 'RUNNABLE', instanceType: 'CLOUD_SQL_INSTANCE', databaseVersion: 'POSTGRES_' + version,
    project: cloudProject, name: instance, region, connectionName: connection, createTime: '2026-01-01T00:00:00Z',
    settings: { userLabels: { 'managed-by': 'hypervibe', 'hv-environment': environment.id } } };
  vi.spyOn(engine, 'resolveEngineContext').mockResolvedValue({ environment, gcpProjectId: cloudProject, region, adapter: {
    engineAccessToken: async () => 'fixture', engineConnection: () => ({ credentials: '{}' }),
  } } as unknown as engine.EngineContext);
  vi.spyOn(sql, 'sqlAdmin').mockImplementation(async () => Response.json(native));
  vi.spyOn(login, 'observeDatabaseCredential').mockResolvedValue({
    ready: true, login: 'app_a', appAccess: 'database-only', generation: 1, latestVersion: '1',
  });
  vi.spyOn(secrets, 'readSecretVersionValue').mockResolvedValue({ state: 'present', value: login.connectionUrl('app_a', password, 'app', connection) });
  vi.spyOn(login, 'withCloudSqlSession').mockImplementation(async (_, target, user, secret, database, work) => {
    expect([target, user, secret, database]).toEqual([connection, 'app_a', password, 'app']);
    const client = await server.connect(user, secret, database);
    try { return await work(client); } finally { await server.close(client); }
  });
  const restore = vi.spyOn(archive, 'restoreArchive');
  const commands = new CommandRegistry();
  registerCoreTools(commands, ctx);
  const preview = (options = {}) => commands.execute('hv_plan', { project: project.name, env: 'staging',
    scope: 'database-import', postgresArchive: file, ...options });
  const review = async () => {
    const planned = await preview();
    expect(planned).toMatchObject({ ok: true, data: { confirmActions: [expect.any(String)] } });
    const { planId, confirmActions, htmlPath } = planned.data as { planId: string; confirmActions: string[]; htmlPath: string };
    const html = readFileSync(htmlPath, 'utf8');
    for (const output of [JSON.stringify(planned), JSON.stringify(ctx.repos.runs.findById(planId)), html]) {
      expect(output.includes(path.dirname(file))).toBe(false);
      expect(output.includes(password)).toBe(false);
    }
    expect(html.includes(path.basename(file)) && html.includes(cloudProject) && html.includes(instance)).toBe(true);
    return (confirm = true) => commands.execute('hv_apply', { project: project.name, planId, confirmActions: confirm ? confirmActions : [] });
  };
  return { native, restore, preview, review };
}

describe('an approved local backup to a dedicated Google database', () => {
  it('requires exact consent, imports once as app_owner, then refuses another import', async () => {
    const { restore, preview, review } = fixture();
    const apply = await review();
    await apply(false);
    expect(restore).not.toHaveBeenCalled();
    const applied = await apply();
    const receipt = (applied.data as { receipts?: Array<{ message?: string }> } | undefined)?.receipts?.[0];
    expect(applied, receipt?.message).toMatchObject({ ok: true, data: { applied: true } });
    expect(JSON.stringify(applied)).not.toContain(password);
    expect(sqlQuery('SELECT count(*) FROM example', 'app')).toBe('2');
    expect(sqlQuery("SELECT tableowner FROM pg_tables WHERE tablename='example'", 'app')).toBe('app_owner');
    await apply();
    expect(await preview()).toMatchObject({ ok: false });
    expect(restore).toHaveBeenCalledTimes(1);
  });
  it.each(['changed bytes', 'new instance', 'other owner', 'new table', 'other login target'])('refuses %s after approval', async change => {
    const { restore, native, review } = fixture();
    const apply = await review();
    if (change === 'changed bytes') appendFileSync(file, 'x');
    if (change === 'new instance') native.createTime = '2026-01-02T00:00:00Z';
    if (change === 'other owner') native.settings.userLabels['hv-environment'] = 'other';
    if (change === 'other login target') vi.mocked(secrets.readSecretVersionValue).mockResolvedValue({ state: 'present',
      value: login.connectionUrl('app_a', password, 'app', connection + '-other') });
    if (change === 'new table') sqlQuery('CREATE TABLE example (id int)', 'app');
    await apply();
    expect(restore).not.toHaveBeenCalled();
  });
  it('rejects mixed input, links and SQL scripts before contacting Google', async () => {
    const { preview } = fixture();
    const link = path.join(directory, 'link.dump');
    symlinkSync(file, link);
    for (const mixed of [{ envVars: {} }, { scope: 'full' }, { postgresArchive: link }, { env: '' }]) {
      expect(await preview(mixed)).toMatchObject({ ok: false });
    }
    writeFileSync(file, 'CREATE TABLE unexpected (id int);');
    expect(await preview()).toMatchObject({ ok: false });
    expect(sql.sqlAdmin).not.toHaveBeenCalled();
  });
  it('refuses inherited grants and unrelated database access even on an empty target', async () => {
    const { preview } = fixture();
    sqlQuery('ALTER DEFAULT PRIVILEGES FOR ROLE app_owner IN SCHEMA public GRANT SELECT ON TABLES TO PUBLIC', 'app');
    try { expect((await preview()).ok).toBe(false); }
    finally { sqlQuery('ALTER DEFAULT PRIVILEGES FOR ROLE app_owner IN SCHEMA public REVOKE SELECT ON TABLES FROM PUBLIC', 'app'); }
    sqlQuery('CREATE ROLE unrelated LOGIN; GRANT CONNECT ON DATABASE app TO unrelated');
    try { expect((await preview()).ok).toBe(false); }
    finally { sqlQuery('REVOKE CONNECT ON DATABASE app FROM unrelated; DROP ROLE unrelated'); }
  });
  it('refuses an archive with no tables before making changes', async () => {
    const { review, restore } = fixture();
    sqlQuery('CREATE SEQUENCE lone_sequence');
    try {
      execFileSync(path.join(bin, 'pg_dump'), ['-h', directory, '-p', '5432', '-U', 'boot', '-d', 'postgres', '-Fc', '-t', 'lone_sequence', '-f', file]);
      const apply = await review();
      await apply();
      expect(restore).not.toHaveBeenCalled();
      expect(sqlQuery("SELECT to_regclass('public.lone_sequence') IS NULL", 'app')).toBe('t');
    } finally { sqlQuery('DROP SEQUENCE IF EXISTS lone_sequence', 'app'); sqlQuery('DROP SEQUENCE lone_sequence'); }
  });
  it('ignores project executables and counts physical rows once', async () => {
    const { review } = fixture();
    sqlQuery('CREATE TABLE parts(id int) PARTITION BY LIST (id); CREATE TABLE one PARTITION OF parts FOR VALUES IN (1); INSERT INTO parts VALUES (1)');
    try {
      execFileSync(path.join(bin, 'pg_dump'), ['-h', directory, '-p', '5432', '-U', 'boot', '-d', 'postgres', '-Fc', '-f', file]);
      const apply = await review();
      const fake = mkdtempSync(path.join(directory, 'project-'));
      writeFileSync(path.join(fake, 'pg_restore'), '#!/bin/sh\nexit 7\n', { mode: 0o700 });
      vi.stubEnv('PATH', fake + path.delimiter + process.env.PATH);
      const result = await apply();
      expect(sqlQuery('SELECT count(*) FROM parts', 'app')).toBe('1');
      expect(JSON.stringify(result)).toContain('"rows":"3"');
    } finally { sqlQuery('DROP TABLE IF EXISTS parts', 'app'); sqlQuery('DROP TABLE parts'); }
  });
  it('consumes approval even if verification fails after commit', async () => {
    const { review, restore } = fixture();
    const apply = await review();
    vi.spyOn(transfer, 'databaseManifest').mockRejectedValueOnce(new Error(password));
    const result = await apply();
    expect(result).toMatchObject({ data: { applied: false, receipts: [{ data: { outcome: 'unconfirmed' } }] } });
    expect(JSON.stringify(result)).not.toContain(password);
    expect(sqlQuery('SELECT count(*) FROM example', 'app')).toBe('2');
    sqlQuery('DROP TABLE example', 'app');
    expect((await apply()).ok).toBe(false);
    expect(restore).toHaveBeenCalledTimes(1);
  });
  it('rolls back an interrupted restore and never echoes raw database errors', async () => {
    const { review, restore } = fixture();
    sqlQuery('CREATE FUNCTION broken() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$; CREATE TABLE broken_table (id int DEFAULT broken())');
    try {
      execFileSync(path.join(bin, 'pg_dump'), ['-h', directory, '-p', '5432', '-U', 'boot', '-d', 'postgres', '-Fc', '-t', 'example', '-t', 'broken_table', '-f', file]);
      const apply = await review();
      const response = await apply();
      await apply();
      expect(restore).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(response)).not.toContain('broken_table');
      expect(sqlQuery("SELECT to_regclass('public.example') IS NULL", 'app')).toBe('t');
    } finally { sqlQuery('DROP TABLE broken_table; DROP FUNCTION broken()'); }
  });
});
