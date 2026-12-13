import { createHash, randomBytes } from 'node:crypto';
import type pg from 'pg';
import { GCP_DATABASE_SETUP_LOGIN } from '../adapters/providers/gcp/tofu/gcp-dedicated-database.js';
import type { ActionResult } from '../domain/plan/converge.executor.js';
import { setCloudSqlLoginPassword, withCloudSqlSession, type DatabaseCredentialMetadata } from './infrastructure-engine-database.js';

const privilegedOwners = ['postgres', 'cloudsqladmin', 'cloudsqlsuperuser', GCP_DATABASE_SETUP_LOGIN];
const transientPassword = () => randomBytes(32).toString('base64url');
const blocked = (message: string): ActionResult => ({ success: false, status: 'blocked', message });

async function prepareOwner(client: pg.Client, meta: DatabaseCredentialMetadata): Promise<ActionResult | undefined> {
  const marker = 'hypervibe:database-owner:' + createHash('sha256')
    .update(JSON.stringify([meta.gcpProjectId, meta.instanceName, meta.databaseName, meta.labels['hv-environment']])).digest('hex');
  // Closing this dedicated session rolls back any early return, including the new role and its marker.
  await client.query('BEGIN');
  await client.query('SET LOCAL search_path = pg_catalog');
  await client.query("SET LOCAL lock_timeout = '5s'");
  await client.query('SET LOCAL ROLE NONE');
  await client.query("SELECT pg_advisory_xact_lock(hashtext('hypervibe:initialize:app_owner'))");
  const { rows: [scope] } = await client.query<{
    administrator: string; database: string; database_owner: string; schema_owner: string; version: number;
  }>(`SELECT session_user AS administrator, current_database() AS database, pg_get_userbyid(d.datdba) AS database_owner,
    pg_get_userbyid(n.nspowner) AS schema_owner, current_setting('server_version_num')::int AS version
    FROM pg_database d, pg_namespace n WHERE d.datname = current_database() AND n.nspname = 'public'`);
  if (scope?.administrator !== GCP_DATABASE_SETUP_LOGIN || scope.database !== meta.databaseName) {
    return blocked('Could not verify the setup login and application database for initialization.');
  }

  const { rows: [role] } = await client.query<{ marker: string | null; plain: boolean }>(`SELECT shobj_description(r.oid, 'pg_authid') AS marker,
    NOT (r.rolcanlogin OR r.rolsuper OR r.rolreplication OR r.rolcreaterole OR r.rolcreatedb OR r.rolbypassrls
      OR EXISTS (SELECT FROM pg_auth_members m WHERE m.member = r.oid)
      OR EXISTS (SELECT FROM pg_auth_members m WHERE m.roleid = r.oid AND
        (pg_get_userbyid(m.member) NOT IN ('${GCP_DATABASE_SETUP_LOGIN}', 'app_a', 'app_b') OR (m.admin_option AND pg_get_userbyid(m.member) <> '${GCP_DATABASE_SETUP_LOGIN}')))) AS plain
    FROM pg_roles r WHERE r.rolname = 'app_owner'`);
  if (role && (role.marker !== marker || !role.plain)) return blocked('The existing app_owner role has different ownership or privileges. Its database and grants were preserved.');
  // Only the marked owner can identify logins left by an interrupted scoped initialization.
  // A user with one of these names before the owner existed must keep their password.
  const { rows: logins } = await client.query<{ limited: boolean }>(`SELECT
    r.rolcanlogin AND NOT (r.rolcreaterole OR r.rolcreatedb OR r.rolsuper OR r.rolreplication OR r.rolbypassrls)
    AND EXISTS (SELECT FROM pg_auth_members m WHERE m.member = r.oid AND pg_get_userbyid(m.roleid) = 'app_owner' AND NOT m.admin_option)
    AND NOT EXISTS (SELECT FROM pg_auth_members m WHERE m.member = r.oid AND (pg_get_userbyid(m.roleid) <> 'app_owner' OR m.admin_option))
    AS limited FROM pg_roles r WHERE r.rolname IN ('app_a', 'app_b')`);
  if (logins.length && (!role || logins.some(login => login.limited !== true))) {
    return blocked('An existing application login could not be verified as belonging to this scoped initialization. Its password was preserved.');
  }
  if (!(privilegedOwners.includes(scope.database_owner) || role && scope.database_owner === 'app_owner')
    || !(privilegedOwners.includes(scope.schema_owner) || scope.schema_owner === 'pg_database_owner' || role && scope.schema_owner === 'app_owner')) {
    return blocked('The application database or its public schema has an unexpected owner. Ownership was preserved.');
  }
  if (!role) {
    await client.query('CREATE ROLE app_owner NOLOGIN NOCREATEROLE NOCREATEDB');
    await client.query("COMMENT ON ROLE app_owner IS '" + marker + "'");
  }
  // PostgreSQL 16+ grants the creator ADMIN OPTION but disables inheritance and SET membership by default.
  await client.query('GRANT app_owner TO ' + GCP_DATABASE_SETUP_LOGIN + (scope.version >= 160000 ? ' WITH INHERIT TRUE, SET TRUE' : ''));
  if (scope.database_owner !== 'app_owner') await client.query('ALTER DATABASE "' + meta.databaseName + '" OWNER TO app_owner');
  if (scope.schema_owner !== 'app_owner') await client.query('ALTER SCHEMA public OWNER TO app_owner');
  await client.query('COMMIT');
  return undefined;
}

/** The caller verified the engine-owned hv_app_setup on this exact dedicated instance. No administrator credential is published or persisted. */
export async function bootstrapGcpDatabaseOwner(token: string, serviceAccount: Record<string, unknown>, meta: DatabaseCredentialMetadata,
  connectionName: string, operatorToken?: string): Promise<ActionResult | undefined> {
  const [project, region, instance, extra] = connectionName.split(':');
  if (meta.mode !== 'initialize' || !meta.labels['hv-environment'] || !/^[a-z][a-z0-9_]{0,62}$/.test(meta.databaseName)
    || project !== meta.gcpProjectId || !region || instance !== meta.instanceName || extra !== undefined) {
    return blocked('Could not verify the project, instance, environment and database for scoped login initialization.');
  }
  const password = transientPassword();
  const set = await setCloudSqlLoginPassword(token, project, instance, GCP_DATABASE_SETUP_LOGIN, password, true);
  if (set !== 'done') return set;
  let result: ActionResult | undefined;
  try {
    result = await withCloudSqlSession(serviceAccount, connectionName, GCP_DATABASE_SETUP_LOGIN, password, meta.databaseName, client => prepareOwner(client, meta), operatorToken);
  } catch {
    // PostgreSQL errors can quote SQL text or identify private objects. Only return the operation's purpose.
    result = { success: false, status: 'pending', message: 'Cloud SQL could not finish setting up the application database owner. Run the same reviewed initialization again.' };
  }
  // On an interruption the first random password was never saved. A retry starts by invalidating it.
  const clear = await setCloudSqlLoginPassword(token, project, instance, GCP_DATABASE_SETUP_LOGIN, transientPassword(), true);
  if (clear !== 'done') return clear;
  return result;
}
