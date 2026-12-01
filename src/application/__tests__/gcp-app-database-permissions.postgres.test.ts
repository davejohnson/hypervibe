import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DATABASE_MOVE_FACTS, databaseMoveFactsProblem } from '../database-move-copy.js';
import { prepareGcpAppDatabasePermissions, verifyGcpAppDatabasePermissions } from '../gcp-app-database-permissions.js';
import { startPostgres, type LocalPostgres } from './pause-fixtures.js';

const worker = 'waker@example.iam';
let server: LocalPostgres;
const appSession = () => server.connect('app_a', 'synthetic-a', 'app');
const acl = async (database = 'app') => (await server.boot.query('SELECT datacl::text FROM pg_database WHERE datname = $1', [database])).rows[0].datacl;

beforeEach(async () => {
  server = await startPostgres('hv-app-perms');
  // The older built-in users had Cloud SQL's admin membership even after switching to app_owner.
  // A separate privileged session represents the Admin API: runtime users cannot remove that grant themselves.
  await server.boot.query(`
    CREATE ROLE cloudsqlsuperuser NOLOGIN CREATEROLE CREATEDB;
    CREATE ROLE postgres LOGIN PASSWORD 'synthetic-postgres' IN ROLE cloudsqlsuperuser;
    CREATE ROLE cloudsqlagent LOGIN PASSWORD 'synthetic-agent';
    CREATE ROLE app_owner NOLOGIN;
    CREATE ROLE app_a LOGIN PASSWORD 'synthetic-a' IN ROLE cloudsqlsuperuser, app_owner;
    CREATE ROLE app_b LOGIN PASSWORD 'synthetic-b' IN ROLE cloudsqlsuperuser, app_owner;
    ALTER ROLE app_a SET role = 'app_owner';
    ALTER ROLE app_b SET role = 'app_owner';
    CREATE ROLE "${worker}" LOGIN PASSWORD 'synthetic-worker';
  `);
  await server.boot.query('CREATE DATABASE app OWNER app_owner TEMPLATE template0');
  const app = await appSession();
  await app.query(`
    ALTER SCHEMA public OWNER TO app_owner;
    CREATE TABLE orders (id integer);
    GRANT USAGE ON SCHEMA public TO "${worker}";
    GRANT SELECT ON TABLE orders TO "${worker}";
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO "${worker}";
  `);
  await server.close(app);
}, 30_000);

afterEach(async () => { if (server) expect(await server.stop()).toBe(true); });

describe('dedicated Cloud SQL database permissions on real PostgreSQL', () => {
  it('denies ungranted connections while preserving migrations, worker reads, rotation and provider access', async () => {
    const app = await appSession();
    const unrelatedBefore = await acl('postgres');
    await prepareGcpAppDatabasePermissions(app, 'app', worker);
    await expect(verifyGcpAppDatabasePermissions(app, 'app', worker)).rejects.toThrow('memberships');
    await server.boot.query('REVOKE cloudsqlsuperuser FROM app_b'); // Lost reply after the idle login changed.
    await prepareGcpAppDatabasePermissions(app, 'app', worker);
    await server.boot.query('REVOKE cloudsqlsuperuser FROM app_a');
    await verifyGcpAppDatabasePermissions(app, 'app', worker);
    await prepareGcpAppDatabasePermissions(app, 'app', worker); // Same request, even if both users already converged.
    expect(await acl('postgres')).toEqual(unrelatedBefore);
    // A move to a shared server cannot re-create all these ACLs. Keep its preflight fail-closed.
    const facts = Object.values((await app.query(DATABASE_MOVE_FACTS)).rows[0])[0];
    expect(databaseMoveFactsProblem(facts)).toContain('other role(s)');
    await server.boot.query("CREATE ROLE later_login LOGIN PASSWORD 'synthetic-later'");
    await expect(server.connect('later_login', 'synthetic-later', 'app').then(client => server.close(client))).rejects.toMatchObject({ code: '42501' });
    await server.boot.query("ALTER ROLE app_b PASSWORD 'synthetic-rotated'");
    await expect(server.connect('app_b', 'synthetic-b', 'app').then(client => server.close(client))).rejects.toMatchObject({ code: '28P01' });
    const rotated = await server.connect('app_b', 'synthetic-rotated', 'app');
    expect((await rotated.query('SELECT current_user, session_user')).rows[0]).toEqual({ current_user: 'app_owner', session_user: 'app_b' });
    await rotated.query('ALTER TABLE orders ADD COLUMN quantity integer; CREATE TABLE items (id integer); INSERT INTO items VALUES (1)');
    for (const client of [app, rotated]) {
      await client.query('SET ROLE NONE');
      await expect(client.query('CREATE ROLE would_be_server_admin')).rejects.toMatchObject({ code: '42501' });
      await expect(client.query('CREATE DATABASE other_app')).rejects.toMatchObject({ code: '42501' });
      await expect(client.query('SET ROLE cloudsqlsuperuser')).rejects.toMatchObject({ code: '42501' });
    }
    const waker = await server.connect(worker, 'synthetic-worker', 'app');
    expect((await waker.query('SELECT * FROM items')).rows).toEqual([{ id: 1 }]);
    await expect(waker.query('INSERT INTO items VALUES (2)')).rejects.toMatchObject({ code: '42501' });
    for (const [name, password] of [['postgres', 'synthetic-postgres'], ['cloudsqlagent', 'synthetic-agent']] as const) {
      const provider = await server.connect(name, password, 'app');
      await provider.query('CREATE TEMP TABLE maintenance (id integer)');
    }
  });

  it('preserves an unrelated explicit grant, and rolls back every ACL change if a custom login relies on PUBLIC', async () => {
    const app = await appSession();
    await server.boot.query('CREATE ROLE reporting LOGIN; CREATE ROLE reporting_reader NOLOGIN; GRANT reporting_reader TO reporting');
    await app.query('GRANT CONNECT ON DATABASE app TO reporting_reader');
    const previous = await acl();
    await expect(prepareGcpAppDatabasePermissions(app, 'app', worker)).rejects.toThrow('depends on PUBLIC');
    expect(await acl()).toBe(previous);
    await app.query('GRANT TEMPORARY ON DATABASE app TO reporting_reader');
    await prepareGcpAppDatabasePermissions(app, 'app', worker);
    expect((await app.query("SELECT has_database_privilege('reporting', 'app', 'TEMPORARY') AS allowed")).rows[0].allowed).toBe(true);
    expect(await acl()).toContain('reporting_reader=');
  });

  it('blocks unexpected memberships, indirect owner privileges, and a role that could delegate app ownership', async () => {
    const app = await appSession();
    const previous = await acl();
    for (const recipient of ['app_b', 'app_owner']) {
      await server.boot.query(`GRANT pg_monitor TO ${recipient}`);
      await expect(prepareGcpAppDatabasePermissions(app, 'app', worker)).rejects.toThrow('memberships');
      expect(await acl()).toBe(previous);
      await server.boot.query(`REVOKE pg_monitor FROM ${recipient}`);
    }
    await server.boot.query('GRANT app_owner TO app_a WITH ADMIN OPTION');
    await expect(prepareGcpAppDatabasePermissions(app, 'app', worker)).rejects.toThrow('grant options');
    expect(await acl()).toBe(previous);
  });

  it('rejects a missing planned worker, unexpected target, and direct server powers surviving a provider role change', async () => {
    const app = await appSession();
    const previous = await acl();
    await expect(prepareGcpAppDatabasePermissions(app, 'app', 'missing@example.iam')).rejects.toThrow('worker IAM');
    await expect(prepareGcpAppDatabasePermissions(app, 'postgres', worker)).rejects.toThrow('expected application');
    expect(await acl()).toBe(previous);
    await prepareGcpAppDatabasePermissions(app, 'app', worker);
    await server.boot.query('REVOKE cloudsqlsuperuser FROM app_a, app_b; ALTER ROLE app_b CREATEDB');
    await expect(verifyGcpAppDatabasePermissions(app, 'app', worker)).rejects.toThrow('Server privileges remain on app_b (CREATEDB)');
    await server.boot.query('ALTER ROLE app_b NOCREATEDB; ALTER ROLE app_b IN DATABASE app SET role = NONE');
    await expect(verifyGcpAppDatabasePermissions(app, 'app', worker)).rejects.toThrow('login settings');
  });
});
