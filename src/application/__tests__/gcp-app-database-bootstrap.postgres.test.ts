import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseCredentialMetadata } from '../infrastructure-engine-database.js';
import { dedicatedDatabase, dedicatedDatabaseImports } from '../../adapters/providers/gcp/tofu/gcp-dedicated-database.js';
import { startPostgres, type LocalPostgres } from './pause-fixtures.js';

const projectId = 'demo-project';
const instanceName = 'hv-prod-db-a1b2c3';
const connection = projectId + ':us-central1:' + instanceName;
const scope = { projectId, instanceName };
const input = { databaseName: 'app', instanceName, wireServices: false };
const meta: DatabaseCredentialMetadata = { operation: 'databaseCredential', mode: 'initialize', secretId: 'app-db', labels: { 'hv-environment': 'prod-env' }, gcpProjectId: projectId, instanceName, databaseName: 'app', generation: 1 };
let server: LocalPostgres;
const temporaryPasswords: string[] = [];

vi.mock('../infrastructure-engine-database.js', async original => ({
  ...await original<typeof import('../infrastructure-engine-database.js')>(),
  setCloudSqlLoginPassword: async (_token: string, project: string, instance: string, user: string, password: string, exists: boolean) => {
    expect([project, instance, user, exists]).toEqual([projectId, instanceName, 'hv_app_setup', true]);
    temporaryPasswords.push(password);
    await server.boot.query("ALTER ROLE hv_app_setup PASSWORD '" + password + "'");
    return 'done';
  },
  withCloudSqlSession: async (_sa: unknown, name: string, user: string, password: string, db: string, work: (client: pg.Client) => Promise<unknown>) => {
    expect(name).toBe(connection);
    const client = await server.connect(user, password, db);
    try { return await work(client); } finally { await server.close(client); }
  },
}));

describe('provider-owned setup login for scoped Cloud SQL initialization', () => {
  it('declares and maps the private setup login only for installations that request it', () => {
    const render = (database: typeof input & { setupLogin?: boolean }) => dedicatedDatabase({ projectId, region: 'us-central1', database, workerLoginEmail: 'worker@demo-project.iam.gserviceaccount.com' });
    const fresh = render({ ...input, setupLogin: true });
    expect(fresh.resource.google_sql_user?.app_setup).toEqual({ name: 'hv_app_setup', type: 'BUILT_IN', project: projectId, instance: instanceName, depends_on: ['google_sql_database_instance.db'], password_wo: 'Hv4!${uuid()}', password_wo_version: 1, deletion_policy: 'ABANDON' });
    expect(fresh.resource.google_sql_user?.worker_waker).toBeDefined();
    expect(fresh.mappings['google_sql_user.app_setup']?.actionId).toBe('database:postgres');
    expect(render(input).resource.google_sql_user?.app_setup).toBeUndefined();
    expect(dedicatedDatabaseImports(projectId, input, instanceName)).toEqual({ 'google_sql_database_instance.db': 'projects/' + projectId + '/instances/' + instanceName });
  });

  it('requires a dedicated instance with matching project, region and environment, including before any update or import', async () => {
    const { reviewDedicatedSetupInstance } = await import('../../adapters/providers/gcp/tofu/gcp-dedicated-database.js');
    const target = { ...scope, region: 'us-central1', environmentId: 'prod' };
    const created = { name: instanceName, project: projectId, region: target.region, database_version: 'POSTGRES_16',
      settings: [{ user_labels: { 'managed-by': 'hypervibe', 'hv-environment': 'prod' } }] };
    const present = { ...created, id: instanceName, instance_type: 'CLOUD_SQL_INSTANCE', connection_name: connection };
    const plan = (change: unknown) => ({ resource_changes: [{ address: 'google_sql_database_instance.db', mode: 'managed', type: 'google_sql_database_instance', change }] });
    expect(reviewDedicatedSetupInstance(plan({ before: null, after: created, actions: ['create'] }), target)).toBe('create');
    expect(reviewDedicatedSetupInstance(plan({ before: present, after: present, actions: ['update'] }), target)).toBe('present');
    expect(reviewDedicatedSetupInstance(plan({ before: present, after: present, actions: ['no-op'], importing: { id: 'projects/' + projectId + '/instances/' + instanceName } }), target)).toBe('present');
    for (const changed of [{ connection_name: 'wrong' }, { id: 'wrong' }, { region: 'unknown' }, { settings: [{ user_labels: { 'managed-by': 'hypervibe', 'hv-environment': 'prod', 'hv-shared-database': 'yes' } }] }]) {
      expect(reviewDedicatedSetupInstance(plan({ before: { ...present, ...changed }, after: present, actions: ['update'] }), target)).toBeUndefined();
    }
  });

  it('accepts creation and the refreshed native user ID, refusing imports and mismatched scope', async () => {
    const { reviewDedicatedSetupLogin } = await import('../../adapters/providers/gcp/tofu/gcp-dedicated-database.js');
    const vals = { project: projectId, instance: instanceName, name: 'hv_app_setup', type: 'BUILT_IN' };
    const present = { ...vals, host: '', id: 'hv_app_setup//' + instanceName };
    const plan = (change: unknown) => ({ resource_changes: [{ address: 'google_sql_user.app_setup', mode: 'managed', type: 'google_sql_user', change }] });
    expect(reviewDedicatedSetupLogin(plan({ before: null, after: vals, actions: ['create'] }), scope)).toBe('create');
    expect(reviewDedicatedSetupLogin(plan({ before: null, after: { ...vals, type: null }, after_unknown: { type: true }, actions: ['create'] }), scope)).toBeUndefined();
    expect(reviewDedicatedSetupLogin(plan({ before: present, after: present, actions: ['no-op'] }), scope)).toBe('present');
    for (const bad of [{ id: 'hv_app_setup//wrong' }, { project: 'other' }, { host: '%' }, { type: 'CLOUD_IAM_USER' }]) {
      expect(reviewDedicatedSetupLogin(plan({ before: { ...present, ...bad }, after: present, actions: ['no-op'] }), scope)).toBeUndefined();
    }
    expect(reviewDedicatedSetupLogin(plan({ before: present, after: present, actions: ['no-op'], importing: { id: present.id } }), scope)).toBeUndefined();
  });
});

describe('bootstrap on real PostgreSQL', () => {
  beforeEach(async () => {
    temporaryPasswords.length = 0;
    server = await startPostgres('hv-scope-boot');
    await server.boot.query('CREATE ROLE cloudsqlsuperuser NOLOGIN; CREATE ROLE hv_app_setup LOGIN CREATEROLE CREATEDB IN ROLE cloudsqlsuperuser');
    await server.boot.query('CREATE DATABASE app OWNER cloudsqlsuperuser TEMPLATE template0');
  }, 30_000);
  afterEach(async () => { if (server) expect(await server.stop()).toBe(true); });

  it('creates an unprivileged owner, preserves existing data and repeats after an interruption before password publication', async () => {
    const { bootstrapGcpDatabaseOwner } = await import('../gcp-app-database-bootstrap.js');
    const app = await server.connect('boot', undefined, 'app');
    try {
      await app.query('CREATE TABLE existing (id integer); INSERT INTO existing VALUES (31)');
      expect(await bootstrapGcpDatabaseOwner('token', {}, meta, connection)).toBeUndefined();
      // Users API accepted the first scoped app login; the process stopped before publishing any secret.
      await server.boot.query("CREATE ROLE app_a LOGIN PASSWORD 'temporary-app' IN ROLE app_owner");
      expect(await bootstrapGcpDatabaseOwner('token', {}, meta, connection)).toBeUndefined();
      expect((await app.query("SELECT rolcanlogin, rolcreaterole, rolcreatedb, rolsuper, rolbypassrls, rolreplication FROM pg_roles WHERE rolname = 'app_owner'")).rows[0]).toEqual({
        rolcanlogin: false, rolcreaterole: false, rolcreatedb: false, rolsuper: false, rolbypassrls: false, rolreplication: false,
      });
      expect((await app.query("SELECT datdba::regrole::text AS owner FROM pg_database WHERE datname='app'")).rows[0]?.owner).toBe('app_owner');
      expect((await app.query("SELECT nspowner::regrole::text AS owner FROM pg_namespace WHERE nspname='public'")).rows[0]?.owner).toBe('app_owner');
      expect((await app.query('SELECT id FROM existing')).rows[0]?.id).toBe(31);
      await expect(server.connect('hv_app_setup', temporaryPasswords[0], 'app')).rejects.toMatchObject({ code: '28P01' });
    } finally { await server.close(app); }
  });

  it('preserves the password of an unrelated preexisting app login before any ownership transfer', async () => {
    const { bootstrapGcpDatabaseOwner } = await import('../gcp-app-database-bootstrap.js');
    await server.boot.query("CREATE ROLE app_b LOGIN PASSWORD 'original-app-password'");
    expect(await bootstrapGcpDatabaseOwner('token', {}, meta, connection)).toMatchObject({ success: false, status: 'blocked' });
    const login = await server.connect('app_b', 'original-app-password', 'app');
    await server.close(login);
    expect((await server.boot.query("SELECT 1 FROM pg_roles WHERE rolname='app_owner'")).rows).toHaveLength(0);
  });

  it('refuses a role with matching name and no ownership marker, even if it owns the database', async () => {
    const { bootstrapGcpDatabaseOwner } = await import('../gcp-app-database-bootstrap.js');
    await server.boot.query('CREATE ROLE app_owner NOLOGIN; ALTER DATABASE app OWNER TO app_owner');
    expect(await bootstrapGcpDatabaseOwner('token', {}, meta, connection)).toMatchObject({ success: false, status: 'blocked' });
    expect((await server.boot.query("SELECT shobj_description(oid,'pg_authid') AS marker FROM pg_roles WHERE rolname='app_owner'")).rows[0]?.marker).toBeNull();
  });
});
