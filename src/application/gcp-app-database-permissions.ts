import type pg from 'pg';

/** Control-plane diagnostics that contain only verified role names or fixed explanations. */
export class AppDatabasePermissionError extends Error {}

export const DATABASE_LOGINS = ['app_a', 'app_b'] as const;
export const DATABASE_OWNER_ROLE = 'app_owner';

// Exact provider identities, never a prefix match. Preserve the database privileges they already
// had through PUBLIC. https://docs.cloud.google.com/sql/docs/postgres/users#system-users
const providerRoles = [
  'postgres', 'cloudsqlsuperuser', 'cloudsqladmin', 'cloudsqlagent', 'cloudsqlconnpooladmin',
  'cloudsqlimportexport', 'cloudsqllogical', 'cloudsqlobservability', 'cloudsqlreplica',
];
const databasePrivileges = ['CONNECT', 'TEMPORARY', 'CREATE'] as const;
type DatabasePrivilege = typeof databasePrivileges[number];

async function checkRoles(client: pg.Client, databaseName: string, allowLegacy: boolean): Promise<void> {
  const db = (await client.query(`
    SELECT current_database() AS database, session_user AS login, current_user AS role,
           pg_get_userbyid(d.datdba) AS owner, pg_get_userbyid(n.nspowner) AS schema_owner, d.datistemplate
      FROM pg_database d JOIN pg_namespace n ON n.nspname = 'public' WHERE d.datname = current_database()
  `)).rows[0];
  if (!db || db.database !== databaseName || db.datistemplate || ['postgres', 'cloudsqladmin'].includes(databaseName)
    || !DATABASE_LOGINS.includes(db.login) || db.role !== DATABASE_OWNER_ROLE || db.owner !== DATABASE_OWNER_ROLE
    || ![DATABASE_OWNER_ROLE, 'pg_database_owner'].includes(db.schema_owner)) {
    throw new AppDatabasePermissionError('The session does not identify the expected application login, database and owner.');
  }
  const { rows } = await client.query(`
    SELECT r.rolname, r.rolcanlogin, r.rolsuper, r.rolreplication, r.rolbypassrls, r.rolcreatedb, r.rolcreaterole,
           'role=app_owner' = ANY(r.rolconfig) AS defaults_to_owner,
           EXISTS (
             SELECT FROM pg_db_role_setting s, unnest(s.setconfig) config
              WHERE s.setdatabase = d.oid AND s.setrole = r.oid AND config LIKE 'role=%' AND config <> 'role=app_owner'
           ) AS overridden
      FROM pg_roles r, pg_database d WHERE d.datname = current_database() AND r.rolname = ANY($1::text[])
  `, [[...DATABASE_LOGINS, DATABASE_OWNER_ROLE]]);
  const elevated: string[] = [];
  for (const role of rows) {
    const attributes = ['super', 'replication', 'bypassrls'];
    if (!allowLegacy || role.rolname === DATABASE_OWNER_ROLE) attributes.push('createdb', 'createrole');
    const active = attributes.filter(attribute => role[`rol${attribute}`]).map(attribute => attribute === 'super' ? 'SUPERUSER' : attribute.toUpperCase());
    if (active.length) elevated.push(`${role.rolname} (${active.join(', ')})`);
  }
  if (rows.length !== 3 || rows.some(role => role.rolname === DATABASE_OWNER_ROLE
    ? role.rolcanlogin : !role.rolcanlogin || !role.defaults_to_owner || role.overridden)) {
    throw new AppDatabasePermissionError('The application roles have unexpected login settings.');
  }

  // Check grants themselves: USAGE alone misses SET-only and non-inherited memberships. PG16
  // introduced per-grant SET; older versions always permit SET ROLE for a member.
  const memberships = (await client.query(`
    SELECT member.rolname AS member, parent.rolname AS parent, pg_get_userbyid(m.grantor) AS grantor,
           m.grantor = 10::oid AS bootstrap_grantor, m.admin_option,
           COALESCE((to_jsonb(m)->>'set_option')::boolean, true) AS can_set,
           COALESCE((to_jsonb(m)->>'inherit_option')::boolean, true) AS inherits
      FROM pg_auth_members m JOIN pg_roles member ON member.oid = m.member JOIN pg_roles parent ON parent.oid = m.roleid
     WHERE member.rolname = ANY($1::text[])
        OR (parent.rolname = 'app_owner' AND pg_get_userbyid(m.grantor) = 'app_a')
  `, [[...DATABASE_LOGINS, DATABASE_OWNER_ROLE]])).rows;
  // PG16+ automatically granted the creator of app_owner ADMIN alone, from BOOTSTRAP_SUPERUSERID (10).
  // Our original app_a then granted ordinary membership to both logins. A provider role update can
  // replace either ordinary membership on retry. Reject any dependent grant to an outside role.
  const creator = memberships.find(m => m.member === 'app_a' && m.parent === DATABASE_OWNER_ROLE
    && m.bootstrap_grantor && m.admin_option && !m.can_set && !m.inherits);
  const legacyCreator = creator && DATABASE_LOGINS.every(login => memberships.some(m => m.member === login
    && m.parent === DATABASE_OWNER_ROLE && !m.admin_option && m.can_set && m.inherits
    && (m.grantor === 'app_a' || m.bootstrap_grantor)));
  const problems: string[] = [];
  if (memberships.some(m => !DATABASE_LOGINS.includes(m.member) || (m.admin_option && !(legacyCreator && m === creator))
    || (m.parent !== DATABASE_OWNER_ROLE && !(allowLegacy && m.parent === 'cloudsqlsuperuser')))
    || DATABASE_LOGINS.some(login => !memberships.some(m => m.member === login && m.parent === DATABASE_OWNER_ROLE && m.can_set))) {
    problems.push('The application roles have unexpected role memberships or grant options.');
  }
  if (elevated.length) problems.push(`Server privileges remain on ${elevated.join(' and ')}. Keep this database on its dedicated server until both logins and their owner role are restricted.`);
  if (legacyCreator && !allowLegacy) {
    problems.push('The original PostgreSQL creator grant still gives app_a ADMIN OPTION on app_owner. Ask Cloud SQL support to remove that grant option while preserving ordinary app_owner membership for app_a and app_b, then run the access plan again.');
  }
  if (problems.length) throw new AppDatabasePermissionError(problems.join(' '));
}

async function readDatabaseAcl(client: pg.Client): Promise<{ grantee: string | null; privilege: DatabasePrivilege }[]> {
  const { rows } = await client.query(`
    SELECT r.rolname AS grantee, a.privilege_type AS privilege
      FROM pg_database d CROSS JOIN LATERAL aclexplode(COALESCE(d.datacl, acldefault('d', d.datdba))) a
      LEFT JOIN pg_roles r ON r.oid = a.grantee WHERE d.datname = current_database()
  `);
  return rows;
}

async function checkDatabaseAcl(client: pg.Client, workerIamUser?: string): Promise<void> {
  const entries = await readDatabaseAcl(client);
  const required = workerIamUser === undefined ? DATABASE_LOGINS : [...DATABASE_LOGINS, workerIamUser];
  if (entries.some(entry => entry.grantee === null)
    || required.some(name => !entries.some(entry => entry.grantee === name && entry.privilege === 'CONNECT'))) {
    throw new AppDatabasePermissionError('The application database does not have the expected restricted connection grants.');
  }
}

async function inTransaction(client: pg.Client, work: () => Promise<void>, readOnly = false): Promise<void> {
  await client.query(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN ISOLATION LEVEL SERIALIZABLE');
  try {
    await client.query('SET LOCAL search_path TO pg_catalog, pg_temp');
    await work();
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

/** Prepare only the database Hypervibe owns, before Cloud SQL replaces its two users' role grants. */
export async function prepareGcpAppDatabasePermissions(client: pg.Client, databaseName: string, workerIamUser?: string): Promise<void> {
  await inTransaction(client, async () => {
    await checkRoles(client, databaseName, true);
    const database = client.escapeIdentifier(databaseName);
    const explicit = [...DATABASE_LOGINS] as string[];
    if (workerIamUser !== undefined) {
      const worker = (await client.query('SELECT rolcanlogin FROM pg_roles WHERE rolname::text = $1', [workerIamUser])).rows[0];
      if (!worker?.rolcanlogin || !workerIamUser.endsWith('.iam')) throw new AppDatabasePermissionError('The expected worker IAM database login could not be verified.');
      explicit.push(workerIamUser);
    }
    const entries = await readDatabaseAcl(client);
    const publicPrivileges = databasePrivileges.filter(type => entries.some(entry => entry.grantee === null && entry.privilege === type));
    if (publicPrivileges.length) {
      const existing = (await client.query('SELECT rolname FROM pg_roles WHERE rolname = ANY($1::text[])', [providerRoles])).rows;
      if (existing.length) await client.query(`GRANT ${publicPrivileges.join(', ')} ON DATABASE ${database} TO ${existing.map(row => client.escapeIdentifier(row.rolname)).join(', ')}`);
    }
    const needed = explicit.filter(name => !entries.some(entry => entry.grantee === name && entry.privilege === 'CONNECT'));
    if (needed.length) await client.query(`GRANT CONNECT ON DATABASE ${database} TO ${needed.map(name => client.escapeIdentifier(name)).join(', ')}`);
    if (publicPrivileges.length) {
      await client.query(`REVOKE ALL PRIVILEGES ON DATABASE ${database} FROM PUBLIC`);
      // Every login previously had each of these privileges through PUBLIC. If an unrelated
      // login would lose one, roll back and let the operator decide what access it needs.
      const affected = (await client.query(`
        SELECT FROM pg_roles r, unnest($2::text[]) priv
         WHERE r.rolcanlogin AND r.rolname <> ALL($1::text[])
           AND NOT has_database_privilege(r.oid, current_database(), priv) LIMIT 1
      `, [explicit, publicPrivileges])).rowCount;
      if (affected) throw new AppDatabasePermissionError('An additional database login depends on PUBLIC privileges. Its access must be reviewed first.');
    }
    await checkDatabaseAcl(client, workerIamUser);
  });
}

/** A restore must not hand new tables to unrelated roles through pre-existing grants. */
export async function verifyImportAccess(client: pg.Client, databaseName: string): Promise<void> {
  await verifyGcpAppDatabasePermissions(client, databaseName);
  const permitted = new Set<string>([...providerRoles, ...DATABASE_LOGINS, DATABASE_OWNER_ROLE]);
  if ((await readDatabaseAcl(client)).some(entry => !entry.grantee || !permitted.has(entry.grantee))
    || (await client.query('SELECT FROM pg_catalog.pg_default_acl LIMIT 1')).rows.length) {
    throw new AppDatabasePermissionError('The database has additional grants or default access rules.');
  }
}

/** Re-read effective settings after the Admin API completes, including on retries using an already-limited login. */
export async function verifyGcpAppDatabasePermissions(client: pg.Client, databaseName: string, workerIamUser?: string): Promise<void> {
  await inTransaction(client, async () => {
    await checkRoles(client, databaseName, false);
    await checkDatabaseAcl(client, workerIamUser);
  }, true);
}
