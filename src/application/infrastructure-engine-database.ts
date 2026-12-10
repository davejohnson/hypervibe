import { accessLatestSecretVersion, readSecretVersionValue } from '../adapters/providers/gcp/gcp-secret-manager.client.js';
import crypto from 'crypto';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import pg from 'pg';
import { cloudSqlSessionAuth } from '../adapters/providers/gcp/gcp-sql-session-auth.js';
import { Connector, IpAddressTypes } from '@google-cloud/cloud-sql-connector';
import type { ActionResult } from '../domain/plan/converge.executor.js';
import { isNetworkError } from '../utils/fetch-retry.js';
import type { PlanAction } from '../domain/plan/plan.types.js';
import { gcpDedicatedDatabaseOwner } from '../domain/services/gcp-database-location.js';
import { bootstrapGcpDatabaseOwner } from './gcp-app-database-bootstrap.js';
import { AppDatabasePermissionError, DATABASE_LOGINS, DATABASE_OWNER_ROLE, prepareGcpAppDatabasePermissions, verifyGcpAppDatabasePermissions } from './gcp-app-database-permissions.js';
import { observeRecordedSecret } from './gcp-secret-recorded.js';
import { sqlAdmin, waitForSqlOperation } from '../adapters/providers/gcp/gcp-data.client.js';
import {
  observeSecret, recordSecretVersionMetadata, writeSecretVersion,
} from './infrastructure-engine.js';

/**
 * Hypervibe-owned database logins with zero-downtime rotation.
 *
 * Two logins take turns (`app_a`, `app_b`). Both are members of the
 * `app_owner` role and switch to it on login, so every table belongs to
 * `app_owner` whichever login created it. A rotation sets a new password on
 * the idle login and publishes it while the running app keeps using the
 * current one; OpenTofu then rolls services onto the new secret version; only
 * afterwards is the old login's password scrambled. Passwords never enter
 * OpenTofu configuration, plans or state.
 */
export { DATABASE_LOGINS, DATABASE_OWNER_ROLE };
export type DatabaseLogin = typeof DATABASE_LOGINS[number];

export type DatabaseCredentialMode = 'initialize' | 'rotate' | 'revoke' | 'restrict';

export interface DatabaseCredentialMetadata {
  operation: string;
  mode: DatabaseCredentialMode;
  appAccess?: 'database-only';
  setupLogin?: true;
  region?: string;
  workerIamUser?: string;
  expectedVersion?: string;
  gcpProjectId: string;
  instanceName: string;
  secretId: string;
  labels: Record<string, string>;
  databaseName: string;
  generation: number;
  /** rotate: the login that becomes active; revoke: the login whose password is scrambled. */
  login?: DatabaseLogin;
}

export interface DatabaseCredentialObservation {
  setupLogin?: boolean;
  appAccess?: 'database-only';
  ready: boolean;
  login?: DatabaseLogin;
  generation: number;
  latestVersion?: string;
  retirePending?: DatabaseLogin;
}

export function otherLogin(login: DatabaseLogin): DatabaseLogin {
  return login === 'app_a' ? 'app_b' : 'app_a';
}

function isLogin(value: unknown): value is DatabaseLogin {
  return value === 'app_a' || value === 'app_b';
}

export async function observeDatabaseCredential(token: string, gcpProjectId: string, secretId: string, instanceName: string, environmentLabel: string): Promise<DatabaseCredentialObservation | { blocked: string }> {
  const observed = await observeSecret(token, gcpProjectId, secretId);
  if (observed.state === 'unknown') return { blocked: observed.reason };
  if (observed.state === 'absent') return { ready: false, generation: 0 };
  if (observed.value.labels['managed-by'] !== 'hypervibe' || observed.value.labels['hv-environment'] !== environmentLabel) {
    return { blocked: `Secret Manager already has ${secretId}, but it is not owned by this Hypervibe environment.` };
  }
  const labels = observed.value.labels;
  const login = labels['hv-db-login'];
  if (observed.value.hasEnabledVersion && (!isLogin(login) || !labels['hv-db-instance'])) return { blocked: `The enabled version of ${secretId} has no verified database credential metadata.` };
  const ready = observed.value.hasEnabledVersion && labels['hv-db-instance'] === instanceName && isLogin(login);
  return {
    ready,
    ...(ready && labels['hv-db-setup'] === 'managed' ? { setupLogin: true } : {}),
    ...(ready && labels['hv-db-access'] === 'database-only' ? { appAccess: 'database-only' as const } : {}),
    ...(isLogin(login) ? { login } : {}),
    generation: Number(labels['hv-db-generation'] ?? '1') || 1,
    ...(observed.value.latestVersion ? { latestVersion: observed.value.latestVersion } : {}),
    ...(isLogin(labels['hv-db-retire']) ? { retirePending: labels['hv-db-retire'] as DatabaseLogin } : {}),
  };
}

function password(): string {
  return crypto.randomBytes(24).toString('base64url');
}

/**
 * An empty URL host with the socket in `?host=`: libpq, node-pg and ORMs read the
 * query; tools that parse only the URL host (sequelize-cli) fall back to PGHOST,
 * which services also receive. A `localhost` host would send those tools to TCP.
 */
export function connectionUrl(login: string, secret: string, databaseName: string, connectionName: string): string {
  return `postgresql://${login}:${encodeURIComponent(secret)}@/${databaseName}?host=/cloudsql/${connectionName}`;
}

/**
 * The one secret that may hold a copy login's URL while a database is paused, named after the environment's own
 * connection secret. Deriving it, instead of taking a name, means a pause can never be pointed at another secret.
 * It must never be mounted into a service.
 */
export function databaseCopySecretId(connectionSecretId: string): string {
  return `${connectionSecretId}-copy`;
}

/** Reads back exactly what `connectionUrl` writes; anything else is not a Hypervibe connection URL. The password is for use in memory only. */
export function parseConnectionUrl(url: string): { login: string; password: string; databaseName: string; connectionName: string } | undefined {
  const parts = /^postgresql:\/\/([a-z][a-z0-9_]{0,62}):([^@/:?#]+)@\/([a-z][a-z0-9_]{0,62})\?host=\/cloudsql\/([a-z][a-z0-9-]+:[a-z0-9-]+:[a-z][a-z0-9-]+)$/.exec(url);
  if (!parts) return undefined;
  try { return { login: parts[1]!, password: decodeURIComponent(parts[2]!), databaseName: parts[3]!, connectionName: parts[4]! }; } catch { return undefined; }
}

/** Runs statements in one session through the Cloud SQL connector as the deployment identity. */
export async function withCloudSqlSession<T>(serviceAccount: Record<string, unknown>, connectionName: string, user: string, secret: string, database: string, work: (client: pg.Client) => Promise<T>, operatorToken?: string): Promise<T> {
  const connector = new Connector({ auth: cloudSqlSessionAuth(serviceAccount, operatorToken) });
  const directory = await mkdtemp(path.join(tmpdir(), 'hv-sql-'));
  try {
    await connector.startLocalProxy({ instanceConnectionName: connectionName, ipType: IpAddressTypes.PUBLIC, listenOptions: { path: path.join(directory, '.s.PGSQL.5432') } });
    const client = new pg.Client({ host: directory, user, password: secret, database, connectionTimeoutMillis: 30_000 });
    // A server can go away under an open session (deleting it does exactly that). Without a listener that event
    // ends the whole process. Keep the first one as the reason should the work in flight then fail.
    let lost: unknown;
    client.on('error', (error) => { lost ??= error; });
    await client.connect();
    try {
      return await work(client);
    } catch (error) {
      throw lost ?? error;
    } finally {
      await client.end().catch(() => {});
    }
  } finally {
    connector.close();
    await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}

async function readSqlOperation(token: string, project: string, response: Response) {
  try {
    return await waitForSqlOperation(token, project, await response.json() as { name?: string; status?: string; error?: unknown });
  } catch {
    return 'unknown';
  }
}

/** Creates a built-in Cloud SQL login, or sets an existing one's password, through Google's API. */
export async function setCloudSqlLoginPassword(token: string, gcpProjectId: string, instanceName: string, login: string, secret: string, exists: boolean, databaseRoles?: string[]): Promise<'done' | ActionResult> {
  let response: Response;
  try {
    response = exists
      ? await sqlAdmin(token, gcpProjectId, `instances/${instanceName}/users?name=${login}`, { method: 'PUT', body: JSON.stringify({ name: login, password: secret }) })
      : await sqlAdmin(token, gcpProjectId, `instances/${instanceName}/users`, { method: 'POST', body: JSON.stringify({ name: login, password: secret, ...(databaseRoles ? { databaseRoles } : {}) }) });
  } catch {
    return { success: false, status: 'pending', message: `The change to database login ${login} has an unknown outcome. Run the same command again.` };
  }
  if (!response.ok) return { success: false, message: `Setting database login ${login} failed (HTTP ${response.status}).`, error: `HTTP ${response.status}` };
  const outcome = await readSqlOperation(token, gcpProjectId, response);
  if (outcome === 'failed') return { success: false, message: `Cloud SQL could not set database login ${login}.`, error: 'operation failed' };
  if (outcome === 'unknown') return { success: false, status: 'pending', message: `The change to database login ${login} has not finished. Run the same command again.` };
  return 'done';
}

/** Makes `login` act as the shared owner role on every connection, then proves it. */
async function verifyLogin(serviceAccount: Record<string, unknown>, connectionName: string, login: DatabaseLogin, secret: string, databaseName: string, operatorToken?: string): Promise<boolean> {
  return withCloudSqlSession(serviceAccount, connectionName, login, secret, databaseName, async (client) => {
    // Setup gives each login a default of acting as app_owner. Only set it when missing, and
    // only as the login itself: SET ROLE NONE returns to the session user, whereas RESET ROLE
    // would return to that very default.
    const { rows: settings } = await client.query<{ config: string[] | null }>(`SELECT rolconfig AS config FROM pg_roles WHERE rolname = session_user`);
    if (!(settings[0]?.config ?? []).includes(`role=${DATABASE_OWNER_ROLE}`)) {
      await client.query('SET ROLE NONE');
      await client.query(`ALTER ROLE ${login} SET role = '${DATABASE_OWNER_ROLE}'`);
    }
    await client.query(`SET role = '${DATABASE_OWNER_ROLE}'`);
    const { rows } = await client.query<{ role: string }>(`SELECT current_user AS role`);
    return rows[0]?.role === DATABASE_OWNER_ROLE;
  }, operatorToken);
}

type SqlInstance = {
  state?: string; name?: string; project?: string; region?: string; instanceType?: string;
  databaseVersion?: string; connectionName?: string; settings?: { userLabels?: Record<string, string> };
};

function isReviewedInstance(instance: SqlInstance, meta: { instanceName: string; region?: string; gcpProjectId: string }, environment?: string): boolean {
  return Boolean(environment && meta.region && instance.instanceType === 'CLOUD_SQL_INSTANCE' && /^POSTGRES_\d+$/.test(instance.databaseVersion ?? '')
    && instance.project === meta.gcpProjectId && instance.region === meta.region && instance.name === meta.instanceName
    && instance.connectionName === `${meta.gcpProjectId}:${meta.region}:${meta.instanceName}`
    && gcpDedicatedDatabaseOwner(instance.settings?.userLabels, environment));
}

const changedCredential = (): ActionResult => ({
  success: false, status: 'blocked', message: 'The database or its active login changed after this plan. Run hv_plan again before changing database access.',
});

/** Keep the password and the app's owner role. Google takes role assignments in the update query, not the user body. */
async function limitCloudSqlRoles(token: string, meta: DatabaseCredentialMetadata, login: DatabaseLogin): Promise<ActionResult | undefined> {
  const query = new URLSearchParams({ name: login, databaseRoles: DATABASE_OWNER_ROLE, revokeExistingRoles: 'true' });
  const response = await sqlAdmin(token, meta.gcpProjectId, `instances/${meta.instanceName}/users?${query}`, {
    method: 'PUT', body: JSON.stringify({ name: login }),
  });
  if (!response.ok) return { success: false, status: 'blocked', message: `Google refused to limit ${login}'s database roles (HTTP ${response.status}). Its password was preserved. Run hv_plan to resume.` };
  const result = await readSqlOperation(token, meta.gcpProjectId, response);
  if (result !== 'done') return { success: false, status: result === 'unknown' ? 'pending' : 'blocked',
    message: `Google has not confirmed the role change for ${login}. Its password was preserved. Run hv_plan to resume.` };
}

/** Prepare explicit CONNECT grants before removing the provider role, including across an interrupted two-login change. */
async function restrictExistingLogins(token: string, serviceAccount: Record<string, unknown>, meta: DatabaseCredentialMetadata, connectionName: string, alreadyRestricted: boolean, operatorToken?: string): Promise<ActionResult> {
  if (!meta.expectedVersion || !isLogin(meta.login)) return changedCredential();
  const saved = await readSecretVersionValue(token, meta.gcpProjectId, meta.secretId, meta.expectedVersion);
  const current = saved.state === 'present' ? parseConnectionUrl(saved.value) : undefined;
  if (!current || current.login !== meta.login || current.databaseName !== meta.databaseName || current.connectionName !== connectionName) return changedCredential();
  const session = <T>(work: (client: pg.Client) => Promise<T>) => withCloudSqlSession(serviceAccount, connectionName, current.login, current.password, meta.databaseName, work, operatorToken);
  if (!alreadyRestricted) {
    await session(client => prepareGcpAppDatabasePermissions(client, meta.databaseName, meta.workerIamUser));
    for (const login of [otherLogin(meta.login), meta.login]) {
      const failure = await limitCloudSqlRoles(token, meta, login);
      if (failure) return failure;
    }
  }
  await session(client => verifyGcpAppDatabasePermissions(client, meta.databaseName, meta.workerIamUser));
  const now = await observeSecret(token, meta.gcpProjectId, meta.secretId);
  if (now.state !== 'present' || now.value.latestVersion !== meta.expectedVersion || now.value.labels['hv-db-login'] !== meta.login
    || now.value.labels['hv-db-instance'] !== meta.instanceName || now.value.labels['hv-environment'] !== meta.labels['hv-environment']) return changedCredential();
  if (!recordSecretVersionMetadata(meta.gcpProjectId, meta.secretId, meta.expectedVersion, { ...now.value.labels, 'hv-db-access': 'database-only' })) {
    return { success: false, status: 'pending', message: 'The database permissions were verified. Run the plan again to record them.' };
  }
  return { success: true, message: 'Both app logins now have the application owner role without server administration. Their passwords were preserved.' };
}

export async function executeDatabaseCredential(token: string, serviceAccount: Record<string, unknown>, action: PlanAction, operatorToken?: string): Promise<ActionResult> {
  const sessionToken = operatorToken ?? (serviceAccount.auth_mode === 'impersonation' ? token : undefined);
  const meta = action.metadata as unknown as DatabaseCredentialMetadata;
  let container = await observeSecret(token, meta.gcpProjectId, meta.secretId);
  if (container.state === 'unknown' && meta.mode === 'initialize') {
    // An earlier run was stopped between Google storing a version and Hypervibe recording it. Both logins get new
    // passwords below, so whatever that version holds stops working: it is set aside, by ownership alone, and a login is stored anew.
    const leftover = await observeRecordedSecret(token, meta.gcpProjectId, meta.secretId);
    if (leftover.state === 'present' && leftover.value.unrecorded && leftover.value.latestVersion
      && leftover.value.labels['managed-by'] === 'hypervibe' && leftover.value.labels['hv-environment'] === meta.labels['hv-environment']
      && recordSecretVersionMetadata(meta.gcpProjectId, meta.secretId, leftover.value.latestVersion, { 'managed-by': 'hypervibe', 'hv-environment': meta.labels['hv-environment']! })) {
      container = await observeSecret(token, meta.gcpProjectId, meta.secretId);
    }
  }
  if (container.state !== 'present' || container.value.labels['managed-by'] !== 'hypervibe' || container.value.labels['hv-environment'] !== meta.labels['hv-environment']) return { success: false, status: 'blocked', message: 'The owned database secret container must be created by hv_plan/hv_apply before changing database logins.' };
  const scoped = meta.appAccess === 'database-only';
  const previous = container.value.labels;
  if (previous['hv-db-access'] === 'database-only' && !scoped) return changedCredential();
  if (meta.mode === 'initialize' && container.value.hasEnabledVersion && previous['hv-db-instance'] === meta.instanceName && isLogin(previous['hv-db-login'])) return changedCredential();
  if (meta.mode === 'restrict' && !scoped) return changedCredential();
  if (scoped && meta.mode !== 'initialize') {
    if (!meta.expectedVersion || !container.value.hasEnabledVersion || container.value.latestVersion !== meta.expectedVersion
      || previous['hv-db-instance'] !== meta.instanceName || !isLogin(previous['hv-db-login'])) return changedCredential();
    const active = previous['hv-db-login'];
    if (meta.mode === 'restrict' ? (active !== meta.login || previous['hv-db-retire'] || Number(previous['hv-db-generation']) !== meta.generation)
      : (previous['hv-db-access'] !== 'database-only' || otherLogin(active) !== meta.login
        || (meta.mode === 'revoke' ? previous['hv-db-retire'] !== meta.login : previous['hv-db-retire'] !== undefined))) return changedCredential();
  }
  const instanceResponse = await sqlAdmin(token, meta.gcpProjectId, `instances/${meta.instanceName}`);
  if (instanceResponse.status === 404) return { success: false, status: 'blocked', message: `Database instance ${meta.instanceName} does not exist yet.` };
  if (!instanceResponse.ok) return { success: false, status: 'blocked', message: `Cloud SQL returned HTTP ${instanceResponse.status} for ${meta.instanceName}.` };
  const instance = await instanceResponse.json() as SqlInstance;
  if (scoped && !isReviewedInstance(instance, meta, meta.labels['hv-environment'])) return changedCredential();
  if (instance.state !== 'RUNNABLE' || !instance.connectionName) return { success: false, status: 'pending', message: `Database instance ${meta.instanceName} is not ready yet.` };
  if (instance.settings?.userLabels?.['managed-by'] !== 'hypervibe') return { success: false, status: 'blocked', message: `Database instance ${meta.instanceName} is not managed by Hypervibe.` };
  const labelsFor = (login: DatabaseLogin, retire?: DatabaseLogin) => ({
    ...meta.labels, 'hv-db-instance': meta.instanceName, 'hv-db-login': login, 'hv-db-generation': String(meta.generation),
    ...(scoped ? { 'hv-db-access': 'database-only' } : {}),
    ...(scoped && (meta.mode === 'initialize' || previous['hv-db-setup'] === 'managed') ? { 'hv-db-setup': 'managed' } : {}),
    ...(retire ? { 'hv-db-retire': retire } : {}),
  });

  try {
    if (meta.mode === 'restrict') return await restrictExistingLogins(token, serviceAccount, meta, instance.connectionName, previous['hv-db-access'] === 'database-only', sessionToken);
    const usersResponse = await sqlAdmin(token, meta.gcpProjectId, `instances/${meta.instanceName}/users`);
    if (!usersResponse.ok) return { success: false, status: 'blocked', message: `Listing database logins returned HTTP ${usersResponse.status}.` };
    const existing = new Set(((await usersResponse.json() as { items?: Array<{ name?: string }> }).items ?? []).map((item) => item.name));
    if (meta.mode === 'initialize') {
      if (scoped) {
        if (!meta.setupLogin) return changedCredential();
        const failure = await bootstrapGcpDatabaseOwner(token, serviceAccount, meta, instance.connectionName, sessionToken);
        if (failure) return failure;
      }
      const secrets: Record<DatabaseLogin, string> = { app_a: password(), app_b: password() };
      for (const login of DATABASE_LOGINS) {
        const set = await setCloudSqlLoginPassword(token, meta.gcpProjectId, meta.instanceName, login, secrets[login], existing.has(login), scoped ? [DATABASE_OWNER_ROLE] : undefined);
        if (set !== 'done') return set;
      }
      // Existing setups without restricted access still bootstrap through their original credential workflow.
      if (!scoped) await withCloudSqlSession(serviceAccount, instance.connectionName, 'app_a', secrets.app_a, meta.databaseName, async (client) => {
        // On a second run the login already defaults to acting as the owner role, which may not grant itself. Acting as
        // the login again makes these statements repeatable; on a first run this changes nothing.
        await client.query('SET ROLE NONE');
        await client.query(`DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${DATABASE_OWNER_ROLE}') THEN CREATE ROLE ${DATABASE_OWNER_ROLE} NOLOGIN; END IF; END $$`);
        await client.query(`GRANT ${DATABASE_OWNER_ROLE} TO app_a, app_b`);
        await client.query(`ALTER DATABASE ${meta.databaseName} OWNER TO ${DATABASE_OWNER_ROLE}`);
        // Cloud SQL leaves public to its admin role; the app's tables belong to the owner role.
        await client.query(`ALTER SCHEMA public OWNER TO ${DATABASE_OWNER_ROLE}`);
      }, sessionToken);
      for (const login of DATABASE_LOGINS) {
        if (!await verifyLogin(serviceAccount, instance.connectionName, login, secrets[login], meta.databaseName, sessionToken)) {
          return { success: false, message: `Database login ${login} could not act as ${DATABASE_OWNER_ROLE}.` };
        }
      }
      if (scoped) await withCloudSqlSession(serviceAccount, instance.connectionName, 'app_a', secrets.app_a, meta.databaseName, async client => {
        await prepareGcpAppDatabasePermissions(client, meta.databaseName, meta.workerIamUser);
        await verifyGcpAppDatabasePermissions(client, meta.databaseName, meta.workerIamUser);
      }, sessionToken);
      const failure = await writeSecretVersion(token, meta.gcpProjectId, meta.secretId, labelsFor('app_a'), connectionUrl('app_a', secrets.app_a, meta.databaseName, instance.connectionName));
      if (failure) return failure;
      // app_b's password is discarded on purpose; the first rotation sets a new one.
      return { success: true, message: `Database logins are ready; the app connects as app_a through ${meta.secretId}.` };
    }

    if (meta.mode === 'rotate') {
      const next = meta.login!;
      const secret = password();
      if (scoped && !existing.has(next)) return { success: false, status: 'blocked', message: 'The inactive database login is missing. Its role and login defaults must be restored before password rotation.' };
      const set = await setCloudSqlLoginPassword(token, meta.gcpProjectId, meta.instanceName, next, secret, existing.has(next));
      if (set !== 'done') return set;
      if (!await verifyLogin(serviceAccount, instance.connectionName, next, secret, meta.databaseName, sessionToken)) {
        return { success: false, message: `The new password for ${next} did not work; the app keeps using its current login.` };
      }
      if (scoped) await withCloudSqlSession(serviceAccount, instance.connectionName, next, secret, meta.databaseName,
        client => verifyGcpAppDatabasePermissions(client, meta.databaseName, meta.workerIamUser), sessionToken);
      const failure = await writeSecretVersion(token, meta.gcpProjectId, meta.secretId, labelsFor(next, otherLogin(next)), connectionUrl(next, secret, meta.databaseName, instance.connectionName));
      if (failure) return failure;
      return { success: true, message: `A new password for ${next} is published. The app keeps running on its current login until its services move to the new secret version.` };
    }

    // revoke: every service now runs the new secret version, so the old password can go.
    const retired = meta.login!;
    const set = await setCloudSqlLoginPassword(token, meta.gcpProjectId, meta.instanceName, retired, password(), true);
    if (set !== 'done') return set;
    const observed = await observeSecret(token, meta.gcpProjectId, meta.secretId);
    if (observed.state !== 'present') return { success: false, status: 'pending', message: `${meta.secretId} could not be read after revoking ${retired}.` };
    const { 'hv-db-retire': _retire, ...labels } = observed.value.labels;
    if (!observed.value.latestVersion || !recordSecretVersionMetadata(meta.gcpProjectId, meta.secretId, observed.value.latestVersion, labels)) return { success: false, status: 'pending', message: 'The old password was revoked, but its exact version metadata could not be recorded.' };
    return { success: true, message: `The previous password for ${retired} no longer works. Rotation is complete.` };
  } catch (error) {
    const reason = error instanceof Error ? error.message.split('\n')[0] : 'unknown error';
    // Only connection problems are worth simply repeating; a database refusal needs a fix.
    if (isNetworkError(error) || /timeout|ECONN|ENOTFOUND|EAI_AGAIN|Connection terminated/i.test(reason)) {
      return { success: false, status: 'pending', message: 'The connection to the database dropped. Run the same command again to finish the credential change.' };
    }
    if (scoped) return { success: false, status: 'blocked', message: error instanceof AppDatabasePermissionError
      ? error.message : 'Hypervibe could not verify or finish the database permission change. Review database access before sharing the server.' };
    return { success: false, message: `The database refused a credential step (${reason}). The app keeps using its current login.`, error: reason };
  }
}

export interface WorkerWakeGrantMetadata {
  appAccess?: 'database-only';
  region?: string;
  labels?: Record<string, string>;
  operation: string;
  gcpProjectId: string;
  instanceName: string;
  databaseName: string;
  /** Secret holding the app's current connection URL; read here, never output. */
  secretId: string;
  /** Cloud SQL IAM database user of the runtime identity. */
  iamUser: string;
}

/**
 * Lets the on-demand worker's waker read pending work: the runtime identity's
 * IAM database user gets SELECT on the app's tables, now and for tables the
 * owner role creates later. Granted as the owner role through the app's own
 * login, so no broader database role is involved.
 */
export async function grantWorkerWakeRead(token: string, serviceAccount: Record<string, unknown>, action: PlanAction, operatorToken?: string): Promise<ActionResult> {
  const sessionToken = operatorToken ?? (serviceAccount.auth_mode === 'impersonation' ? token : undefined);
  const meta = action.metadata as unknown as WorkerWakeGrantMetadata;
  const instanceResponse = await sqlAdmin(token, meta.gcpProjectId, `instances/${meta.instanceName}`);
  if (!instanceResponse.ok) return { success: false, status: 'blocked', message: `Cloud SQL returned HTTP ${instanceResponse.status} for ${meta.instanceName}.` };
  const instance = await instanceResponse.json() as SqlInstance;
  const scoped = meta.appAccess === 'database-only';
  if (scoped && !isReviewedInstance(instance, meta, meta.labels?.['hv-environment'])) return changedCredential();
  if (instance.state !== 'RUNNABLE' || !instance.connectionName) return { success: false, status: 'pending', message: `Database instance ${meta.instanceName} is not ready yet.` };
  const secretResponse = await accessLatestSecretVersion(token, meta.gcpProjectId, meta.secretId);
  if (!secretResponse.ok) return { success: false, status: 'blocked', message: `Reading the database connection (${meta.secretId}) returned HTTP ${secretResponse.status}.` };
  const url = Buffer.from((await secretResponse.json() as { payload?: { data?: string } }).payload?.data ?? '', 'base64').toString('utf8');
  if (scoped) {
    const target = parseConnectionUrl(url);
    if (target?.databaseName !== meta.databaseName || target.connectionName !== instance.connectionName) return changedCredential();
  }
  const parsed = /^postgresql:\/\/([a-z_]+):([^@]+)@/.exec(url);
  if (!parsed || !isLogin(parsed[1])) return { success: false, status: 'blocked', message: `${meta.secretId} does not hold a Hypervibe database login.` };
  try {
    await withCloudSqlSession(serviceAccount, instance.connectionName, parsed[1], decodeURIComponent(parsed[2]!), meta.databaseName, async (client) => {
      const user = client.escapeIdentifier(meta.iamUser);
      await client.query(`SET ROLE ${DATABASE_OWNER_ROLE}`);
      if (scoped) await client.query(`GRANT CONNECT ON DATABASE ${client.escapeIdentifier(meta.databaseName)} TO ${user}`);
      await client.query(`GRANT USAGE ON SCHEMA public TO ${user}`);
      await client.query(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${user}`);
      await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO ${user}`);
    }, sessionToken);
  } catch (error) {
    return { success: false, message: `Granting the worker waker read access failed: ${error instanceof Error ? error.message.replace(/postgresql:\/\/\S+/g, '<redacted>') : 'unknown error'}.` };
  }
  return { success: true, message: `The worker waker can read pending work (read-only access for ${meta.iamUser}).` };
}
