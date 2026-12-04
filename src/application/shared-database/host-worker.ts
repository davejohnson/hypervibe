import type { TenantIdentity, TenantServer, TenantSession } from '../../adapters/providers/database/tenant-database.js';
import { blocked } from './administrator.js';

/** The app may create tables later during its release command. Its owner role must grant future reads too. */
export async function verifyHostRoles(session: TenantSession, tenant: TenantIdentity, worker: string | undefined) {
  const { names } = tenant;
  const roles = [...names.logins, names.owner, ...(worker ? [worker] : [])];
  // Check effective rights (including inherited membership) before enabling or publishing any tenant login.
  const checks = await session.query(`SELECT r.rolname, NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolbypassrls OR r.rolreplication
      OR EXISTS (SELECT FROM pg_catalog.pg_database d WHERE NOT d.datistemplate AND d.datname <> ALL ($2::text[])
        AND pg_catalog.has_database_privilege(r.oid, d.oid, 'CONNECT'))
      OR EXISTS (SELECT FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles p ON p.oid = m.roleid
        WHERE m.member = r.oid AND (m.admin_option OR p.rolname <> ALL ($3::text[])))) AS limited
    FROM pg_catalog.pg_roles r WHERE r.rolname = ANY ($1::text[])`, [
    roles, [names.database, 'postgres', 'cloudsqladmin'], [names.owner, 'cloudsqliamserviceaccount', 'cloudsqliamuser'],
  ]);
  if (checks.rows.length !== roles.length || checks.rows.some(row => row.limited !== true)) {
    throw blocked('A tenant login can administer roles or reach another application database. Its credential was not published.');
  }
  if (!worker) return;
  if (!/^[a-z][a-z0-9-]+@[a-z][a-z0-9-]+\.iam$/.test(worker) || worker.length > 63) throw blocked('The on-demand worker must use its verified Google service account login.');
  // Reject SET-only or inherited access to the app owner. The waker receives read privileges directly.
  const privilege = await session.query(`SELECT NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles p ON p.oid=m.roleid JOIN pg_catalog.pg_roles r ON r.oid=m.member WHERE r.rolname=$1
    AND p.rolname NOT IN ('cloudsqliamserviceaccount','cloudsqliamuser')) AS limited`, [worker]);
  if (privilege.rows[0]?.limited !== true) throw blocked('The worker login has unexpected PostgreSQL role memberships.');
}

export async function grantHostWorker(tenants: TenantServer, tenant: TenantIdentity, worker: string | undefined) {
  await verifyHostRoles(tenants.admin, tenant, worker);
  if (!worker) return;
  const { names } = tenant;
  const user = '"' + worker + '"';
  await tenants.inDatabase(names.database, async session => {
    await session.query('BEGIN');
    try {
      await session.query('SET LOCAL search_path = pg_catalog, pg_temp');
      await session.query(`GRANT CONNECT ON DATABASE "${names.database}" TO ${user}`);
      await session.query(`SET LOCAL ROLE "${names.owner}"`);
      await session.query('GRANT USAGE ON SCHEMA public TO ' + user);
      await session.query('GRANT SELECT ON ALL TABLES IN SCHEMA public TO ' + user);
      await session.query('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO ' + user);
      await session.query('COMMIT');
    } catch (error) {
      await session.query('ROLLBACK').catch(() => { });
      throw error;
    }
  });
}
