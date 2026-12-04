import { checkedNotNullLabels, postgresNotNullLabelsSql } from '../postgres-not-null-labels.js';
import { completedDatabaseMigration } from '../../domain/services/gcp-database-location.js';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import type { MigrationTargetLease } from '../../adapters/db/migration-target-lease.js';
import type { GcpDatabaseConnection } from '../../adapters/providers/gcp/tofu/gcp-database-connection.js';
import type { ActionResult } from '../../domain/plan/converge.executor.js';
import type { PlanAction } from '../../domain/plan/plan.types.js';
import { POSTGRES_DATABASE_IDENTITY_SQL, parsePostgresDatabaseIdentity } from '../../domain/services/postgres-database-identity.js';
import { workerMoveFacts, workerMoveGrants, workerMovePrivileges, databaseMoveCopyJob, databaseMoveCopyVerified, databaseMoveFactsProblem, type DatabaseMoveCopyResult } from '../database-move-copy.js';
import type { GcpDatabaseBinding } from '../gcp-database-location.js';
import { databaseCopySecretId, parseConnectionUrl } from '../infrastructure-engine-database.js';
import { POSTGRES_TRANSFER_MANIFEST_SQL } from '../migration-transfer-gcp.js';
import { grantHostWorker, verifyHostRoles } from './host-worker.js';
import { blocked, refusedLogin, withAdministrator } from './administrator.js';
import { pauseDatabase, resumeDatabase, type PauseContext } from './pause.js';
import type { SharedDatabaseCloud } from './ports.js';
import { SHARED_SERVER_MAJOR_VERSION, findSharedServer, type SharedServerScope } from './server.js';
import { SHARED_DATABASE_OPERATION, credentialState, recordedAllocation, runningServer, tenantFor, type RunningSecretVersions, type SharedDatabaseRecord, type StepMetadata } from './tenancy.js';

/**
 * Moving one environment's database from the app's shared server to a server
 * of its own. Three ordinary plans, and the stage is read from what exists:
 *
 * 1. `prepare`: the record still says "shared" and the environment's own
 *    server, database, logins or connection secret are not all there. The
 *    caller plans them exactly as for an environment that always had its own
 *    server, while its workloads stay on the shared database.
 * 2. `switch`: all of that exists. One step shuts the app out of the shared
 *    database, copies it, checks the copy and only then changes the record to
 *    "own server"; the caller's workload changes follow it. Once the copy
 *    starts, the source stays paused across retries. After the switch the environment
 *    is one with its own server, and any later plan finishes what is left.
 * 3. `cleanup`: the record says "own server, moved from the shared one". Once
 *    every workload runs the new connection, the old database is deleted with
 *    the same step that deletes any database on the shared server.
 *
 * The environment records the chosen server under `move` and the old database
 * under `movedFrom` until cleanup. The local copy journal survives an interrupted switch.
 */
export interface DatabaseMove {
  stage: 'prepare' | 'switch' | 'cleanup';
  /** The environment's own server, once one was chosen. */
  instanceName?: string;
  /** prepare: what the workloads stay connected to, and whether the environment's connection secret already holds its own server's login. */
  workloads?: { connection?: GcpDatabaseConnection; secretVersion: string };
  ownSecretWritten?: boolean;
  /**
   * Set when the database is moving the other way, onto the shared server: the environment's own server stays declared
   * exactly as it is and gets no login of its own planned (`keep`), has only its deletion protection turned off
   * (`unprotect`), or is deleted (`remove`). Workloads with a `connection` use that one; without, their own server.
   */
  ownServer?: 'keep' | 'unprotect' | 'remove';
  /** Secrets the move needs beside the environment's own while it runs. */
  secretIds: string[];
  /** Steps that run before anything else the plan changes, and steps that run after everything else. */
  before: PlanAction[];
  after: PlanAction[];
  warnings: string[];
  reviewed: Record<string, unknown>;
}

export interface MovePlanRequest {
  readSourcePause?: () => string | undefined;
  environment: { id: string; name: string };
  binding: GcpDatabaseBinding | undefined;
  desired: { version?: number; passwordGeneration?: number };
  scope: SharedServerScope;
  secret: { id: string; labels: Record<string, string> };
  runningSecretVersions: RunningSecretVersions;
  cloud: SharedDatabaseCloud;
}

/** A dump is held in the copy job's memory-backed working space (4 GiB with everything else it holds). */
const LARGEST_DATABASE_BYTES = 2 * 1024 ** 3;
const resource = { kind: 'database' as const, name: 'postgres', provider: 'gcp' };
const shown = (bytes: number): string => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`);
const outage = 'How long depends on the size of the database and has not been measured';
const switchOutage = `The app returns database errors until its services switch to the checked copy. ${outage}. If the copy is interrupted, the app stays paused. Run hv_plan and hv_apply again to continue.`;
const withoutMove = (record: SharedDatabaseRecord): SharedDatabaseRecord => { const { move: _move, ...rest } = record; return rest; };

/**
 * Whether this database can be moved at all, read as the app itself before anything is created or paid for: the copy
 * job's own questions, how big it is and, onto the shared server, that it needs nothing the shared server cannot give.
 */
async function refuseUnmovable(cloud: SharedDatabaseCloud, name: string, held: { connectionName: string; login: string; password: string; databaseName: string }, sharedServerVersion?: number, worker?: string): Promise<void> {
  const ontoShared = sharedServerVersion !== undefined;
  const facts = await cloud.withSession({ connectionName: held.connectionName, user: held.login, password: held.password, database: held.databaseName }, async (session) => {
    await session.query('SET search_path = pg_catalog');
    const size = await session.query(`SELECT pg_database_size(current_database())::text AS bytes, (current_setting('server_version_num')::int / 10000)::text AS major,
      (SELECT string_agg(extname, ', ' ORDER BY extname) FROM pg_extension WHERE extname <> 'plpgsql') AS extensions`);
    if (worker && (await session.query(workerMoveGrants(worker))).rows[0]?.limited !== true) throw blocked('The worker has unverified privileges.');
    const counted = await session.query(workerMoveFacts(worker));
    const granted = await session.query(workerMovePrivileges(worker));
    return { bytes: Number(size.rows[0]?.bytes), major: Number(size.rows[0]?.major), extensions: size.rows[0]?.extensions as string | null,
      counts: Object.values(counted.rows[0] ?? {})[0], granted: granted.rows.map((row) => String(Object.values(row)[0])) };
  }).catch(() => undefined);
  if (!facts) throw blocked(`${name}'s database could not be read to see whether it can be moved. Nothing was planned; try again.`);
  const problem = databaseMoveFactsProblem(facts.counts);
  if (problem) throw blocked(`${name}'s database ${problem}, so it cannot be moved. Nothing was planned.`);
  // The copy job refuses these by the same statement; here it is found out before a server is paid for.
  if (facts.granted.length) {
    throw blocked(`${name}'s database grants access the copy cannot carry over (${facts.granted.slice(0, 5).join(' | ')}${facts.granted.length > 5 ? ` and ${facts.granted.length - 5} more` : ''}), so it cannot be moved. Take those grants away, or leave the database where it is. Nothing was planned.`);
  }
  if (!Number.isFinite(facts.bytes) || facts.bytes > LARGEST_DATABASE_BYTES) {
    throw blocked(`${name}'s database is ${Number.isFinite(facts.bytes) ? shown(facts.bytes) : 'of unknown size'}; a move can copy at most ${shown(LARGEST_DATABASE_BYTES)} for now. Nothing was planned.`);
  }
  if (ontoShared && facts.major !== sharedServerVersion) {
    throw blocked(`${name}'s database server runs PostgreSQL ${facts.major}; the app's shared database server runs ${sharedServerVersion}, and a move keeps the version. Nothing was planned.`);
  }
  if (ontoShared && facts.extensions) {
    throw blocked(`${name}'s database uses extensions (${String(facts.extensions).slice(0, 200)}) that the app's logins cannot install on the shared database server, so it must keep a server of its own. Nothing was planned.`);
  }
}

/**
 * The one version of the connection secret every workload runs, asked before a move writes anything and again before
 * it switches. No workload using the database, or workloads that disagree, is a refusal: there would be nothing to
 * switch, or nothing certain to fall back to.
 */
async function oneRunningVersion(request: Pick<MovePlanRequest, 'environment' | 'runningSecretVersions'>, mustNotBe?: string, expected?: Parameters<RunningSecretVersions>[0]): Promise<string> {
  const name = request.environment.name;
  const running = await request.runningSecretVersions(expected);
  if (expected && 'unsettled' in running && running.unsettled?.length) throw blocked(running.unsettled.join(', '));
  if ('blocked' in running) throw blocked(running.blocked);
  const versions = [...new Set(running.versions)];
  if (versions.length === 0) throw blocked(`No service of ${name} uses its database, so there is no running connection to move and to fall back to. Hypervibe does not move such a database. Nothing was planned.`);
  if (versions.length !== 1 || !/^[1-9][0-9]*$/.test(versions[0]!) || versions[0] === mustNotBe) {
    throw blocked(`${name}'s services do not all run one and the same version of its connection secret, the one from before the move (found: ${versions.join(', ')}). Deploy or apply until they agree; nothing was planned.`);
  }
  return versions[0]!;
}

/** Why what the database left cannot be deleted yet, if it cannot: workloads are not positively seen on `latest`, the connection to where it lives now. */
async function notAllOn(request: Pick<MovePlanRequest, 'environment' | 'runningSecretVersions'>, latest: string, where: string, expected?: Parameters<RunningSecretVersions>[0]): Promise<string | undefined> {
  const name = request.environment.name;
  const answer = await request.runningSecretVersions(expected);
  if ('blocked' in answer) throw blocked(answer.blocked);
  // Deleting needs every workload positively seen on the new connection: none seen, or one that cannot be judged, is not that.
  if (answer.unsettled?.length) return answer.unsettled.join(', ');
  if (!answer.versions.length) return `no service of ${name} could be seen running`;
  return answer.versions.every((version) => version === latest) ? undefined : `a service of ${name} does not run the connection to ${where} yet`;
}

export async function planMove(request: MovePlanRequest): Promise<DatabaseMove> {
  const { environment, binding, cloud, scope, secret, desired } = request;
  const name = environment.name;
  const record = binding!.database!;
  const identity = tenantFor(environment, binding);
  if (recordedAllocation(binding, identity) !== 'finished') throw blocked(`${name}'s database on the app's shared database server is not fully set up, so it cannot be moved. Keep "placement": "app" on it, run hv_plan and hv_apply, then move it.`);
  if ((binding as { migration?: unknown }).migration) throw blocked(`${name} is part of a migration. Finish that before moving its database to a server of its own.`);
  if (desired.version !== undefined && desired.version !== SHARED_SERVER_MAJOR_VERSION) {
    throw blocked(`The app's shared database server runs PostgreSQL ${SHARED_SERVER_MAJOR_VERSION}, and a move keeps the version. Remove "version" from ${name}'s database (or set it to ${SHARED_SERVER_MAJOR_VERSION}) for the move.`);
  }
  const listed = await cloud.listServers(scope.gcpProjectId);
  if (listed.state === 'unknown') throw blocked(listed.reason);
  const found = findSharedServer(listed.servers, scope);
  if (found.state !== 'present' || found.server.instanceName !== record.instanceName) throw blocked(`${name}'s database is recorded on shared database server ${record.instanceName}, which was not found in ${scope.gcpProjectId}. Nothing was planned.`);

  const seen = await cloud.observeConnectionSecret(scope.gcpProjectId, secret.id);
  const onShared = credentialState(seen, { secretId: secret.id, environmentLabel: secret.labels['hv-environment'] ?? '', instanceName: record.instanceName, names: identity.names });
  const generation = desired.passwordGeneration ?? 1;
  const connection: GcpDatabaseConnection = { connectionName: `${scope.gcpProjectId}:${scope.region}:${record.instanceName}`, wireServices: true,
    workerQuery: { projectId: scope.gcpProjectId, instanceName: record.instanceName, databaseName: identity.names.database } };
  const copySecretId = databaseCopySecretId(secret.id);
  const reviewed = { instanceName: record.instanceName };
  const steps = `This is a move in three steps, each its own hv_plan and hv_apply: (1) create ${name}'s own database server, (2) copy the data and switch the app over, (3) delete the old database from the shared server.`;
  const prepare = (secretVersion: string, ownSecretWritten: boolean): DatabaseMove => ({
    stage: 'prepare', ...(record.move ? { instanceName: record.move.instanceName } : {}), workloads: { connection, secretVersion }, ownSecretWritten, secretIds: [copySecretId], before: [], after: [], reviewed,
    warnings: [`${steps} This plan is step 1: ${name}'s app keeps using its database on the shared server and is not interrupted. Run hv_plan again afterwards for step 2.`] });

  if (onShared.ready) {
    // The connection secret still holds the shared database's login: nothing of the environment's own has been stored yet.
    if (onShared.login !== record.activeLogin) throw blocked(`${name}'s connection secret does not hold the login recorded for its database. Keep "placement": "app" on it, run hv_plan and hv_apply, then move it.`);
    if (onShared.retirePending || onShared.generation < generation) throw blocked(`${name}'s database password is being changed. Finish that first (keep "placement": "app", then hv_plan and hv_apply until nothing is left), then move the database.`);
    // Whether this database can be moved at all is found out now, read as the app itself, before a server is created and paid for.
    const pinned = await cloud.readSecretVersion(scope.gcpProjectId, secret.id, onShared.latestVersion!);
    const held = pinned.state === 'present' ? parseConnectionUrl(pinned.value) : undefined;
    if (!held || held.login !== record.activeLogin || held.databaseName !== identity.names.database || held.connectionName !== connection.connectionName) {
      throw blocked(pinned.state === 'unknown' ? pinned.reason : `The newest version of ${secret.id} is not the connection to ${name}'s database on the shared server. Nothing was planned.`);
    }
    // Nothing is created unless every workload runs this very connection: that is what is switched later, and what a failed switch falls back to.
    if (await oneRunningVersion(request) !== onShared.latestVersion) throw blocked(`${name}'s services do not run the newest version of its connection secret yet. Apply with "placement": "app" still on the database until nothing is left, then move it.`);
    await refuseUnmovable(cloud, name, held);
    return prepare(onShared.latestVersion!, false);
  }
  const own = record.move?.instanceName;
  const labels = seen.state === 'present' ? seen.value.labels : {};
  // Step 1 was cut short while the own server's login was being stored: the secret's newest version is one nobody recorded,
  // or one already set aside. Either way it holds nothing usable, the services still run the shared database's version,
  // and step 1 is planned again; its login step sets the leftover aside and stores a login anew.
  if (seen.state === 'present' && own && (seen.value.unrecorded || labels['hv-db-instance'] === undefined)) {
    const stillRunning = await request.runningSecretVersions();
    if ('blocked' in stillRunning) throw blocked(stillRunning.blocked);
    const run = [...new Set(stillRunning.versions)];
    if (run.length !== 1 || !/^[1-9][0-9]*$/.test(run[0]!) || run[0] === seen.value.latestVersion) {
      throw blocked(`An unfinished write left ${secret.id} with a version Hypervibe has no record of, and ${name}'s services do not all run one earlier version of it (found: ${run.join(', ') || 'none'}). Hypervibe will not guess which database the app should use; nothing was planned.`);
    }
    // The secret's versions are the move's own business here, as the copy secret's are.
    return { ...prepare(run[0]!, false), secretIds: [copySecretId, secret.id] };
  }
  if (seen.state !== 'present' || !own || seen.value.unrecorded || !seen.value.hasEnabledVersion || !seen.value.latestVersion || labels['hv-db-instance'] !== own) {
    throw blocked(`${name}'s connection secret (${secret.id}) holds neither the login of its database on the shared server nor one for a server of its own. Hypervibe will not guess which database the app should use; nothing was planned.`);
  }
  if (labels['hv-db-retire'] || (Number(labels['hv-db-generation'] ?? '1') || 1) < generation) throw blocked(`Finish moving ${name}'s database before changing its password or its connection cap: put "passwordGeneration" and "connections" back to what they were until the move is done.`);
  const pinnedVersion = await oneRunningVersion(request, seen.value.latestVersion);
  const copySecret = await cloud.observeConnectionSecret(scope.gcpProjectId, copySecretId);
  if (copySecret.state === 'unknown') throw blocked(copySecret.reason);
  // Something of step 1 is still missing: plan it again, with the workloads where they are.
  if (copySecret.state === 'absent') return prepare(pinnedVersion, true);

  const metadata: StepMetadata = { operation: SHARED_DATABASE_OPERATION, step: 'switch', pauseOnCopyFailure: true, gcpProjectId: scope.gcpProjectId, region: scope.region, instanceName: record.instanceName,
    databaseName: identity.names.database, tenantId: identity.tenantId, secretId: secret.id, labels: secret.labels, secretVersion: pinnedVersion,
    own: { instanceName: own, secretVersion: seen.value.latestVersion, majorVersion: SHARED_SERVER_MAJOR_VERSION } };
  return {
    stage: 'switch', instanceName: own, secretIds: [copySecretId], reviewed,
    warnings: [`${steps} This plan is step 2. While it runs, ${name}'s app cannot reach its database and will return database errors until the copy is checked and its services have restarted. ${outage}. Run hv_plan again afterwards for step 3.`],
    after: [],
    before: [{ id: 'shared-database:switch', type: 'update', resource, verified: true, requiresConfirm: true,
      reason: `Move ${name}'s database to its own server ${own}: shut the app out of the database on the shared server, copy it, check the copy against the original, then point every service at the new one. ${switchOutage}`,
      metadata: metadata as unknown as Record<string, unknown> }],
  };
}

/** The record of the database an environment left on the shared server, as a binding of its own. */
const left = (binding: GcpDatabaseBinding | undefined): GcpDatabaseBinding => ({ database: binding?.database?.movedFrom as SharedDatabaseRecord });

/** Why the old database cannot be deleted yet, if it cannot: some workload does not run the own server's connection. */
async function stillInUse(request: Pick<MovePlanRequest, 'environment' | 'binding' | 'scope' | 'secret' | 'runningSecretVersions' | 'cloud'>): Promise<string | undefined> {
  const name = request.environment.name;
  const seen = await request.cloud.observeConnectionSecret(request.scope.gcpProjectId, request.secret.id);
  if (seen.state === 'unknown') throw blocked(seen.reason);
  const latest = seen.state === 'present' && !seen.value.unrecorded && seen.value.hasEnabledVersion && seen.value.labels['hv-db-instance'] === request.binding!.database!.instanceName ? seen.value.latestVersion : undefined;
  if (!latest) return `${name}'s connection secret does not hold the login of its own database server`;
  return notAllOn(request, latest, 'its own database server');
}

export async function planCleanup(request: MovePlanRequest & { desired: MovePlanRequest['desired'] | undefined; wantsShared: boolean }): Promise<DatabaseMove> {
  const { environment, binding, scope } = request;
  const name = environment.name;
  const old = left(binding);
  const identity = tenantFor(environment, old);
  if (recordedAllocation(old, identity) !== 'finished') throw blocked(`The saved record of the database ${name} left on the app's shared database server is incomplete, so Hypervibe will not plan changes to it.`);
  const record = old.database!;
  if (!request.desired) throw blocked(`${name}'s database was moved to a server of its own, and the old copy is still on the app's shared database server. Finish the move first: keep the database in the spec and run hv_plan and hv_apply until the old copy is deleted.`);
  if (request.wantsShared) throw blocked(`${name}'s database was just moved to a server of its own. Moving a database onto the app's shared server is not available yet; remove "placement" from its database.`);
  const waiting = await stillInUse(request);
  const base = { stage: 'cleanup' as const, instanceName: binding!.database!.instanceName, secretIds: [], reviewed: { instanceName: record.instanceName } };
  if (waiting) {
    return { ...base, before: [], after: [], warnings: [`${name}'s database now lives on its own server. Its old copy on the app's shared database server stays there, closed to the app, because ${waiting}. Apply this plan, then run hv_plan again to delete the old copy.`] };
  }
  const metadata: StepMetadata = { operation: SHARED_DATABASE_OPERATION, step: 'release', gcpProjectId: scope.gcpProjectId, region: scope.region, instanceName: record.instanceName,
    databaseName: identity.names.database, tenantId: identity.tenantId };
  return { ...base,
    warnings: [`This plan is the last step of moving ${name}'s database: every service now uses its own server, so the old copy on the app's shared database server is deleted. The data on its own server is not touched.`],
    before: [],
    after: [{ id: 'shared-database:release', type: 'destroy', resource, verified: true, dataBearing: true, requiresConfirm: true,
      reason: `Permanently delete the old copy of ${name}'s database (${identity.names.database}) and its logins from the app's shared database server. ${name} now uses its own server; that data is not touched. The shared server and every other environment's database stay.`,
      metadata: metadata as unknown as Record<string, unknown> }] };
}

export type HostMoveWakers = (operation: 'pause' | 'resume', database: { projectId: string; instanceName: string; databaseName: string }, recoveringPause?: boolean) => Promise<{ success: boolean; message: string }>;

export interface MoveStepContext extends Pick<MovePlanRequest, 'environment' | 'binding' | 'scope' | 'secret' | 'runningSecretVersions' | 'cloud'> {
  metadata: StepMetadata;
  copyLease?: MigrationTargetLease;
  hostWakers?: HostMoveWakers;
  record(database: SharedDatabaseRecord | null): void;
}

/** What the clean-up's delete runs against, once it is certain nothing uses the old database: the record that was left, and how to forget it. */
export async function cleanupTarget(context: MoveStepContext): Promise<{ binding: GcpDatabaseBinding; record: MoveStepContext['record'] }> {
  const waiting = await stillInUse(context);
  if (waiting) throw blocked(`The old copy of ${context.environment.name}'s database was not deleted: ${waiting}. Nothing was changed. Run hv_plan again.`);
  const own = context.binding!.database!.instanceName;
  // Deleting it forgets the old record and nothing else: the environment's own server stays recorded.
  return { binding: left(context.binding), record: (database) => { if (database === null) context.record({ instanceName: own }); } };
}

async function identityOf(cloud: SharedDatabaseCloud, gcpProjectId: string, secretId: string, version: string, connectionName: string, onlyDatabase = false): Promise<string> {
  const stored = await cloud.readSecretVersion(gcpProjectId, secretId, version);
  const url = stored.state === 'present' ? parseConnectionUrl(stored.value) : undefined;
  if (!url || url.connectionName !== connectionName) throw blocked(`Version ${version} of ${secretId} is not a connection to the database server it was reviewed for.`);
  const identity = await cloud.withSession({ connectionName, user: url.login, password: url.password, database: url.databaseName },
    async session => {
      if (onlyDatabase) await verifySoleDatabase(session);
      return parsePostgresDatabaseIdentity((await session.query(POSTGRES_DATABASE_IDENTITY_SQL)).rows[0]?.identity);
    });
  if (!identity) throw blocked(`The database behind version ${version} of ${secretId} could not be identified.`);
  return identity;
}

/** The switch: pause, copy, check, and only then record the environment as one with its own server. */
export async function applySwitch(context: MoveStepContext): Promise<ActionResult> {
  const { cloud, scope, environment, binding, metadata, secret } = context;
  const name = environment.name;
  const stale = (): ActionResult => ({ success: false, status: 'blocked', message: `${name}'s database or its services changed since this plan. Nothing was changed. Run hv_plan again.` });
  const identity = tenantFor(environment, binding);
  const record = binding?.database;
  const own = metadata.own;
  if (!record || !own || !metadata.secretVersion || metadata.tenantId !== identity.tenantId || metadata.databaseName !== identity.names.database || recordedAllocation(binding, identity) !== 'finished'
    || record.instanceName !== metadata.instanceName || record.move?.instanceName !== own.instanceName) return stale();
  const running = await context.runningSecretVersions();
  if ('blocked' in running) return { success: false, status: 'blocked', message: running.blocked };
  if (!running.versions.length || running.versions.some((version) => version !== metadata.secretVersion)) return stale();
  const seen = await cloud.observeConnectionSecret(scope.gcpProjectId, secret.id);
  if (seen.state !== 'present' || seen.value.unrecorded || seen.value.latestVersion !== own.secretVersion || seen.value.labels['hv-db-instance'] !== own.instanceName
    || seen.value.labels['managed-by'] !== 'hypervibe' || seen.value.labels['hv-environment'] !== secret.labels['hv-environment']) return stale();
  const connectionName = (instanceName: string) => `${scope.gcpProjectId}:${scope.region}:${instanceName}`;
  // Read before the app is touched: a new database that cannot be reached is found out while nothing has changed.
  const target = { identity: await identityOf(cloud, scope.gcpProjectId, secret.id, own.secretVersion, connectionName(own.instanceName)),
    secret: { secretId: secret.id, version: own.secretVersion }, connectionName: connectionName(own.instanceName) };

  const pause: PauseContext = { cloud, scope, environment, binding, secret: { ...secret, version: metadata.secretVersion }, newestIsAnotherDatabase: true };
  return switchOver(context, { from: 'on the shared server', pause: () => pauseDatabase(pause), undo: () => resumeDatabase(pause), sourceConnection: connectionName(record.instanceName), target, majorVersion: own.majorVersion,
    // From here the environment is one with its own server. The old database stays as it is, closed to the app, until clean-up.
    arrived: () => context.record({ instanceName: own.instanceName, movedFrom: withoutMove(record) }),
    done: (counted) => `${name}'s database was copied to its own server ${own.instanceName} and checked against the original (${counted}). Its services are pointed at it next. The old copy on the app's shared database server stays, closed to the app, until the last step deletes it.` });
}

interface Switch {
  /** Where the app's database is now, for messages: "on the shared server", "on its own server". */
  from: string;
  pause(): Promise<ActionResult>;
  undo(): Promise<ActionResult>;
  sourceConnection: string;
  target: { identity: string; secret: { secretId: string; version: string }; connectionName: string };
  majorVersion: number;
  blockExtensions?: boolean;
  verifyArrival?(): Promise<void>;
  arrived(counts: { tables: number; rows: string }): Promise<void> | void;
  done(counted: string): string;
}

/** A verified terminal copy may switch. An unfinished copy keeps the source paused and the destination unused. */
function labelReviewKey(source: NonNullable<SharedServerScope['moveSource']>, host: string, targetVersion: string) {
  return JSON.stringify([source.connection, source.databaseIdentity, source.secret, source.version, host, targetVersion]);
}

async function switchOver(context: MoveStepContext, move: Switch): Promise<ActionResult> {
  const { cloud, scope, copyLease: lease } = context;
  const name = context.environment.name;
  const jobProject = scope.moveSource?.project ?? scope.gcpProjectId;
  if (!lease || !cloud.runCopyJob || !cloud.recoverCopyJob) return { success: false, status: 'blocked', message: 'The copy could not be safely recorded for recovery. The move did not start.' };
  const earlier = lease.pending();
  const secretId = databaseCopySecretId(context.secret.id);
  const copyJob = async (version: string) => {
    const source = await identityOf(cloud, jobProject, secretId, version, move.sourceConnection);
    if (scope.moveSource && source !== scope.moveSource.databaseIdentity) throw blocked('The original staging database changed after the rehearsal.');
    return databaseMoveCopyJob({ majorVersion: scope.moveSource?.major ?? move.majorVersion,
      ...(scope.moveSource && { reviewedHostTargetMajor: move.majorVersion, reviewedNotNullLabels: context.metadata.reviewedNotNullLabels }),
      ...(scope.moveSource?.worker && { hostedWorker: scope.moveSource.worker, ignoredGrantees: [scope.moveSource.worker] }), target: move.target,
    source: { identity: source,
      secret: { secretId, version }, connectionName: move.sourceConnection }, blockExtensions: move.blockExtensions });
  };
  const fingerprint = (job: Awaited<ReturnType<typeof copyJob>>) =>
    createHash('sha256').update(JSON.stringify([context.metadata.secretVersion, job])).digest('hex');
  type CopyCounts = { tables: number; rows: string };
  const finish = async (counts: CopyCounts): Promise<ActionResult> => {
    if (move.verifyArrival) {
      try { await move.verifyArrival(); }
      catch { return { success: false, status: 'pending', message: 'The copy completed. The hosted tenant login or its permissions could not be verified, so the source remains paused and its workloads have not switched. Run the move again after restoring the reviewed permissions.' }; }
    }
    await move.arrived(counts);
    if (scope.moveSource) lease.recordSourcePause(null);
    lease.record(null);
    return { success: true, message: move.done(`${counts.tables} tables, ${counts.rows} rows`) };
  };
  const waiting = (pauseKnown: boolean): ActionResult => ({ success: false, status: 'pending',
    message: `${pauseKnown ? `${name}'s app is still paused on its original database.` : `${name}'s app may still be unable to use its database.`} Hypervibe is waiting for Google to finish the copy or remove the temporary job. Run hv_plan and hv_apply again to continue the move.` });

  let confirmedCopy = earlier?.confirmedCopy;
  if (earlier && !confirmedCopy) {
    let checked: CopyCounts | undefined;
    const captureResult = (result: DatabaseMoveCopyResult) => {
      if (databaseMoveCopyVerified(result)) checked = { tables: result.source.tables, rows: result.source.rows };
    };
    if (!await cloud.recoverCopyJob(jobProject, earlier, earlier.databaseMoveFingerprint ? captureResult : undefined)) {
      return waiting(!!earlier.databaseMoveFingerprint);
    }
    confirmedCopy = checked;
    lease.record(confirmedCopy ? { ...earlier, confirmedCopy } : null);
  }
  const copyLogin = await cloud.observeConnectionSecret(jobProject, secretId);
  if (copyLogin.state !== 'present') return { success: false, status: 'blocked', message: `Hypervibe could not read the copy login for ${name}. The app may still be unable to use its database. Run hv_plan and hv_apply again.` };
  const retrying = !!(earlier || copyLogin.value.latestVersion || copyLogin.value.hasEnabledVersion);
  if (retrying) {
    // A previous installation may have submitted a copy without leaving a local receipt.
    const previous = await cloud.earlierCopyJobs?.(jobProject, { connectionName: move.sourceConnection, secretId },
      { connectionName: move.target.connectionName, ...move.target.secret }).catch(() => undefined);
    if (!previous) return { success: false, status: 'blocked', message: `Hypervibe could not identify all earlier copy jobs for ${name} in ${jobProject}/${scope.region}. The app may still be unable to use its database. Check the Google Cloud connection used for the original move, then run hv_plan and hv_apply again.` };
    for (const job of previous) {
      // Another job could have written the destination after the recorded one.
      if (confirmedCopy) lease.record(null);
      confirmedCopy = undefined;
      lease.record(job);
      if (!await cloud.recoverCopyJob(jobProject, job)) return waiting(false);
      lease.record(null);
    }
  }
  if (confirmedCopy) {
    if (copyLogin.value.latestVersion && !copyLogin.value.unrecorded) {
      // Both undo paths invalidate this exact password before restoring app writes.
      let currentFingerprint: string | undefined;
      try {
        currentFingerprint = fingerprint(await copyJob(copyLogin.value.latestVersion));
      } catch (error) {
        // An invalidated login needs a fresh pause and copy. A connection outage can be retried.
        if (!refusedLogin(error)) return { success: false, status: 'pending',
          message: `The copy was checked. Hypervibe could not confirm that ${name}'s original database is still paused. Run hv_plan and hv_apply again to continue.` };
      }
      if (currentFingerprint && currentFingerprint === earlier?.databaseMoveFingerprint) {
        if (scope.moveSource?.worker) {
          const source = scope.moveSource;
          const quiet = await context.hostWakers?.('pause', { projectId: source.project, instanceName: source.instance, databaseName: OWN_DATABASE }, true);
          if (!quiet?.success) return { success: false, status: 'pending', message: quiet?.message ?? 'The source worker pause could not be verified.' };
        }
        return finish(confirmedCopy);
      }
    }
    lease.record(null);
  }

  if (scope.moveSource) {
    const source = scope.moveSource;
    const checkpoint = createHash('sha256').update(JSON.stringify([source, move.target, context.metadata.secretVersion])).digest('hex');
    const review = JSON.stringify({ fingerprint: checkpoint, key: labelReviewKey(source, move.target.connectionName, move.target.secret.version), labels: context.metadata.reviewedNotNullLabels ?? [] });
    let observed: string | undefined;
    try {
      observed = await identityOf(cloud, source.project, source.secret, source.version, source.connection, true);
    } catch (error) {
      if (!refusedLogin(error)) throw error;
      // A lost password-write response can leave both application and former copy passwords unusable.
      // Recover that pause only when this installation verified this exact move before rotating either password.
      if (lease.sourcePause() !== review && lease.sourcePause() !== checkpoint) {
        if (!copyLogin.value.latestVersion || copyLogin.value.unrecorded) throw error;
        observed = await identityOf(cloud, source.project, secretId, copyLogin.value.latestVersion, source.connection, true);
      }
    }
    if (observed !== undefined && observed !== source.databaseIdentity) throw blocked('The original staging database changed after the rehearsal.');
    lease.recordSourcePause(review);
  }
  const paused = await move.pause();
  if (!paused.success && paused.status === 'blocked') {
    return retrying ? { ...paused, message: `${paused.message} The app may still be paused from the earlier copy.` } : paused;
  }
  const beforeCopyFailed = async (why: string): Promise<ActionResult> => {
    if (retrying) {
      return { success: false, status: 'pending', message: `${why} The move has not switched databases. The app may still be paused. Run hv_plan and hv_apply again to continue.` };
    }
    const undone = await move.undo();
    if (undone.success && scope.moveSource) lease.recordSourcePause(null);
    return undone.success
      ? { success: false, message: `${name}'s database was not moved: ${why} The app's login to its database ${move.from} works again, and nothing it uses has changed. The app itself may take a few minutes to come back: its instances lost their connections and are restarting.` }
      : { success: false, status: 'pending', message: `${name}'s database was not moved: ${why} Letting the app back into its database ${move.from} did not finish either, so it may still be shut out. Run hv_plan and hv_apply again.` };
  };
  if (!paused.success) return beforeCopyFailed('shutting the app out of its database did not finish.');
  const copy = paused.data as { copySecretId: string; copySecretVersion: string };
  const job = copy.copySecretId === secretId ? await copyJob(copy.copySecretVersion).catch(() => undefined) : undefined;
  if (!job) return beforeCopyFailed('the source database could not be identified before copying.');
  const databaseMoveFingerprint = fingerprint(job);
  let cleaned = false;
  const result = await cloud.runCopyJob(jobProject, job, resources => {
    if (resources) lease.record({ ...resources, databaseMoveFingerprint });
    else cleaned = true;
  }).catch(() => undefined);
  const submitted = lease.pending();
  if (submitted && !cleaned) return waiting(true);
  if (databaseMoveCopyVerified(result)) {
    const counts = { tables: result.source.tables, rows: result.source.rows };
    if (submitted) lease.record({ ...submitted, confirmedCopy: counts });
    return finish(counts);
  }
  if (cleaned) lease.record(null);
  const compared = ['tables', 'sequences', 'largeobjects', 'extensions', 'definitions'].filter(part => result?.different?.includes(part));
  const why = typeof result?.error === 'string' && /^[\x20-\x7e]{1,900}$/.test(result.error) ? result.error
    : result?.ok ? 'The copy did not match the original' + (compared.length ? ' (' + compared.join(', ') + ').' : '.') : 'The copy did not return a verified result.';
  if (scope.moveSource && cleaned) {
    const resumed = await move.undo();
    if (resumed.success) {
      lease.recordSourcePause(null);
      return { success: false, status: 'blocked', message: `${why} The copy job ended. The original staging login was restored and its workloads still use the source.` };
    }
  }
  return { success: false, status: 'pending', message: `${why} ${name}'s app is still paused on its original database. Run hv_plan and hv_apply again to retry the copy.` };
}

// ---------------------------------------------------------------- The other way: from a server of its own onto the shared server

/** Pauses, or with `undo` lets the app back into, the database on the environment's own server. Supplied by the caller: it is not the shared server's business how. */
export type OwnDatabasePause = (target: { instanceName: string; connectionName: string; databaseName: string; secret: { id: string; labels: Record<string, string>; version: string } }, undo: boolean) => Promise<ActionResult>;

/** What the shared server's own planning says for the database made there for this environment (none yet, half made, or ready). */
export interface PreparedOnShared { actions: PlanAction[]; connection?: GcpDatabaseConnection; credential: { ready: boolean; version?: string }; warnings: string[]; reviewed: Record<string, unknown> }

const OWN_DATABASE = 'app';
const OWN_LOGINS = ['app_a', 'app_b'];
const TO_SHARED = (name: string) => `This is a move in steps, each its own hv_plan and hv_apply: (1) make ${name}'s database on the app's shared database server, (2) copy the data and switch the app over, (3) delete ${name}'s own database server, which takes two plans if it has deletion protection on.`;
const onShared = (binding: GcpDatabaseBinding | undefined): GcpDatabaseBinding => ({ database: binding?.database?.moveTo as SharedDatabaseRecord });

/**
 * An environment with a server of its own that now asks for the shared server. The stage is read from what exists:
 * `prepare` until the database on the shared server, its login in the environment's connection secret and the copy
 * secret are all there; then `switch`. The record stays "own server", with a note of the database being made.
 */
export async function planMoveToShared(request: MovePlanRequest & { prepared: PreparedOnShared }): Promise<DatabaseMove> {
  const { environment, binding, cloud, scope, secret, desired, prepared } = request;
  const name = environment.name;
  const own = binding!.database!.instanceName;
  const migration = (binding as { migration?: unknown }).migration;
  if (migration && (!scope.moveSource || !completedDatabaseMigration(migration))) {
    throw blocked(`${name} is part of a migration. Finish that before moving its database onto the app's shared database server.`);
  }
  if (prepared.actions.some((action) => !['shared-database:server', 'shared-database:allocate'].includes(action.id))) {
    throw blocked(`Finish moving ${name}'s database onto the app's shared database server before changing its password or its connection cap: put "passwordGeneration" and "connections" back to what they were until the move is done.`);
  }
  const consumer = scope.moveSource?.project ?? scope.gcpProjectId;
  const ownConnection = `${consumer}:${scope.region}:${own}`;
  const sourceWorkload = scope.moveSource && { secretId: secret.id, connectionName: ownConnection };
  // The shared server's PostgreSQL version as Google reports it. One that does not exist yet is created with the version every shared server gets.
  const listed = await cloud.listServers(scope.gcpProjectId);
  if (listed.state === 'unknown') throw blocked(listed.reason);
  const sharedVersion = listed.servers.find((server) => server.instanceName === prepared.reviewed.instanceName)?.majorVersion ?? SHARED_SERVER_MAJOR_VERSION;
  const copySecretId = databaseCopySecretId(secret.id);
  // Both secrets' versions are the move's own business meanwhile: a write cut short is put right by the step that made it, when it runs again.
  const base = { instanceName: own, ownServer: 'keep' as const, secretIds: [copySecretId, secret.id], after: [], reviewed: prepared.reviewed };
  // The workloads stay on their own server, at the secret version they run, while the rest is made.
  const prepare = (secretVersion: string): DatabaseMove => ({ ...base, stage: 'prepare', workloads: { secretVersion },
    before: prepared.actions.map((action) => ({ ...action, metadata: { ...action.metadata, ownInstance: own } })),
    warnings: [...prepared.warnings, `${TO_SHARED(name)} This plan is step 1: ${name}'s app keeps using its own server and is not interrupted. Run hv_plan again afterwards for step 2.`] });

  const seen = await cloud.observeConnectionSecret(consumer, secret.id);
  if (seen.state === 'unknown') throw blocked(seen.reason);
  const labels = seen.state === 'present' ? seen.value.labels : {};
  if (seen.state === 'present' && (labels['managed-by'] !== 'hypervibe' || labels['hv-environment'] !== secret.labels['hv-environment'])) throw blocked(`Secret Manager already has ${secret.id}, but it is not owned by this Hypervibe environment.`);
  if (seen.state === 'present' && !seen.value.unrecorded && seen.value.hasEnabledVersion && seen.value.latestVersion && labels['hv-db-instance'] === own && OWN_LOGINS.includes(labels['hv-db-login'] ?? '')) {
    // The connection secret still holds the own server's login: nothing of the shared server has been stored in it yet.
    if (labels['hv-db-retire'] || (Number(labels['hv-db-generation'] ?? '1') || 1) < (desired.passwordGeneration ?? 1)) {
      throw blocked(`${name}'s database password is being changed. Finish that first (without "placement": "app", hv_plan and hv_apply until nothing is left), then move the database.`);
    }
    const pinned = await cloud.readSecretVersion(consumer, secret.id, seen.value.latestVersion);
    const held = pinned.state === 'present' ? parseConnectionUrl(pinned.value) : undefined;
    if (!held || held.databaseName !== OWN_DATABASE || held.connectionName !== ownConnection) {
      throw blocked(pinned.state === 'unknown' ? pinned.reason : `The newest version of ${secret.id} is not the connection to ${name}'s own database server. Nothing was planned.`);
    }
    if (await oneRunningVersion(request, undefined, sourceWorkload) !== seen.value.latestVersion) throw blocked(`${name}'s services do not run the newest version of its connection secret yet. Apply without "placement": "app" until nothing is left, then move the database.`);
    await refuseUnmovable(cloud, name, held, scope.moveSource?.major ?? sharedVersion, scope.moveSource?.worker);
    return prepare(seen.value.latestVersion);
  }
  const pinnedVersion = await oneRunningVersion(request, prepared.credential.version, sourceWorkload);
  const copySecret = await cloud.observeConnectionSecret(consumer, copySecretId);
  if (copySecret.state === 'unknown') throw blocked(copySecret.reason);
  if (prepared.actions.length || !prepared.credential.ready || !prepared.credential.version || !prepared.connection || copySecret.state === 'absent') return prepare(pinnedVersion);

  let reviewedNotNullLabels: string[] = [];
  if (scope.moveSource?.major === 18 && sharedVersion < 18) {
    const from = async (id: string, version: string) => {
      const stored = await cloud.readSecretVersion(consumer, id, version);
      const url = stored.state === 'present' && parseConnectionUrl(stored.value);
      if (!url || url.connectionName !== ownConnection || url.databaseName !== OWN_DATABASE) throw blocked('The staged source schema could not be identified.');
      return cloud.withSession({ connectionName: ownConnection, user: url.login, password: url.password, database: url.databaseName }, async session =>
        checkedNotNullLabels((await session.query(postgresNotNullLabelsSql)).rows.map(row => String(row.label))));
    };
    let recovered: string[] | undefined;
    try { reviewedNotNullLabels = await from(secret.id, pinnedVersion); }
    catch (error) {
      if (!refusedLogin(error)) throw error;
      if (copySecret.state === 'present' && copySecret.value.latestVersion && !copySecret.value.unrecorded) {
        try { recovered = await from(copySecretId, copySecret.value.latestVersion); }
        catch (copyError) { if (!refusedLogin(copyError)) throw copyError; }
      }
      if (recovered === undefined) {
        const saved = request.readSourcePause?.();
        const review = saved?.startsWith('{') && JSON.parse(saved);
        if (!review || review.key !== labelReviewKey(scope.moveSource, prepared.connection.connectionName, prepared.credential.version) || !Array.isArray(review.labels)) throw blocked('The original reviewed constraint names could not be recovered for this source and destination.');
        recovered = checkedNotNullLabels(review.labels);
      }
      reviewedNotNullLabels = recovered;
    }
  }
  const identity = tenantFor(environment, onShared(binding));
  const metadata: StepMetadata = { operation: SHARED_DATABASE_OPERATION, step: 'switch', pauseOnCopyFailure: true, gcpProjectId: consumer, ...(scope.host && { host: scope.host }), region: scope.region, instanceName: String(prepared.reviewed.instanceName),
    ...(reviewedNotNullLabels.length && { reviewedNotNullLabels }), databaseName: identity.names.database, tenantId: identity.tenantId, secretId: secret.id, labels: secret.labels, secretVersion: pinnedVersion,
    own: { instanceName: own, secretVersion: prepared.credential.version, majorVersion: sharedVersion } };
  return { ...base, stage: 'switch', workloads: { connection: prepared.connection, secretVersion: prepared.credential.version },
    warnings: [`${TO_SHARED(name)} This plan is step 2. While it runs, ${name}'s app cannot reach its database and will return database errors until the copy is checked and its services have restarted. ${outage}. Run hv_plan again afterwards for step 3.`],
    before: [{ id: 'shared-database:switch', type: 'update', resource, verified: true, requiresConfirm: true,
      reason: `Move ${name}'s database from its own server ${own} onto the app's shared database server: shut the app out of its own server, copy the database, check the copy against the original, then point every service at the new one. ${switchOutage}${reviewedNotNullLabels.length ? ' The older server enforces the same required columns but drops these PostgreSQL constraint names: ' + reviewedNotNullLabels.join(', ') + '.' : ''}`,
      metadata: metadata as unknown as Record<string, unknown> }] };
}

async function verifySoleDatabase(session: { query(sql: string): Promise<{ rows: unknown[] }> }) {
  const others = await session.query("SELECT FROM pg_catalog.pg_database WHERE NOT datistemplate AND datname NOT IN (current_database(),'postgres','cloudsqladmin') LIMIT 1");
  if (others.rows.length) throw blocked('The original instance contains another database and must be retained.');
}

async function hostedCopyEvidence(context: Pick<MovePlanRequest, 'scope' | 'cloud' | 'secret'>, targetVersion: string, forRetirement = false) {
  const { cloud, scope, secret } = context;
  const source = scope.moveSource;
  const target = hostedConnection(context);
  if (!target || !source) throw blocked('The recorded hosted copy is incomplete.');
  const copyId = databaseCopySecretId(secret.id);
  const observed = await cloud.observeConnectionSecret(source.project, copyId);
  const copyVersion = observed.state === 'present' && !observed.value.unrecorded && observed.value.latestVersion;
  if (!copyVersion) throw blocked('The source copy login could not be verified.');
  const checkpoint = async (connection: string, id: string, version: string, original: boolean) => {
    const stored = await cloud.readSecretVersion(source.project, id, version);
    const held = stored.state === 'present' && parseConnectionUrl(stored.value);
    if (!held || held.connectionName !== connection) throw blocked('A connection in the copy changed since review.');
    return cloud.withSession({ connectionName: connection, user: held.login, password: held.password, database: held.databaseName }, async session => {
      await session.query('SET search_path=pg_catalog');
      const identity = parsePostgresDatabaseIdentity((await session.query(POSTGRES_DATABASE_IDENTITY_SQL)).rows[0]?.identity);
      const db = (await session.query('SELECT oid::text AS oid FROM pg_database WHERE datname=current_database()')).rows[0]?.oid;
      if (!identity || !db || original && identity !== source.databaseIdentity) throw blocked('A database in the copy could not be identified.');
      if (!original) return { identity, oid: db };
      if (forRetirement) await verifySoleDatabase(session);
      const manifest = (await session.query(`SELECT (m::jsonb - 'version')::text AS contents FROM (${POSTGRES_TRANSFER_MANIFEST_SQL}) t(m)`)).rows[0]?.contents;
      if (typeof manifest !== 'string' || !manifest.length) throw blocked('The retained source data could not be verified.');
      return { identity, oid: db, tablesDigest: createHash('sha256').update(manifest).digest('hex') };
    });
  };
  return { source: await checkpoint(source.connection, copyId, copyVersion, true),
    target: await checkpoint(target.connectionName, secret.id, targetVersion, false), copyVersion, targetVersion };
}

async function verifyRetainedCopy(context: Pick<MovePlanRequest, 'scope' | 'cloud' | 'secret' | 'binding'>, version: string) {
  if (!context.scope.moveSource) return;
  const source = context.scope.moveSource;
  const stored = await context.cloud.readSecretVersion(source.project, source.secret, source.version);
  const original = stored.state === 'present' && parseConnectionUrl(stored.value);
  if (!original || original.connectionName !== source.connection) throw blocked('The old application login could not be identified.');
  try {
    await context.cloud.withSession({ connectionName: original.connectionName, user: original.login, password: original.password, database: original.databaseName }, async () => true);
    throw blocked('The original application login still works. Its server must be retained.');
  } catch (error) { if (!refusedLogin(error)) throw error; }
  const saved = context.binding?.database?.movedFrom?.verifiedCopy;
  if (!saved || !isDeepStrictEqual(saved, await hostedCopyEvidence(context, version, true))) throw blocked('The retained source or destination changed after the verified hosted copy. The original server is retained.');
}

function hostedConnection(context: Pick<MovePlanRequest, 'scope' | 'secret'>) {
  const host = context.scope.host;
  if (host && context.scope.moveSource) return { secretId: context.secret.id, connectionName: [host.gcpProjectId, host.region, host.instanceName].join(':') };
}

/** Check the actual target login (including both tenant roles) before the switch and before retiring the source. */
async function verifyHostedTarget(context: Pick<MovePlanRequest, 'environment' | 'cloud' | 'scope' | 'secret'>, binding: GcpDatabaseBinding, version: string, checkWorkerGrants = true) {
  const { scope, cloud } = context;
  if (!scope.host || !scope.moveSource) return;
  const tenant = tenantFor(context.environment, binding);
  const value = await cloud.readSecretVersion(scope.moveSource.project, context.secret.id, version);
  const held = value.state === 'present' && parseConnectionUrl(value.value);
  const hostConnection = [scope.host.gcpProjectId, scope.host.region, scope.host.instanceName].join(':');
  if (!held || held.databaseName !== tenant.names.database || held.login !== binding.database?.activeLogin || held.connectionName !== hostConnection) {
    throw blocked('The staged database connection no longer identifies the reviewed tenant.');
  }
  await cloud.withSession({ connectionName: hostConnection, user: held.login, database: held.databaseName, password: held.password }, async session => {
    await session.query('SET search_path = pg_catalog');
    const state = await session.query(`SELECT current_database() AS database, current_user AS owner, session_user AS login,
      NOT EXISTS (SELECT FROM pg_database d CROSS JOIN LATERAL aclexplode(COALESCE(d.datacl, acldefault('d',d.datdba))) a
        LEFT JOIN pg_roles r ON r.oid=a.grantee WHERE d.datname=current_database() AND a.grantee<>d.datdba
        AND (a.grantee=0 OR a.is_grantable OR NOT (
          r.rolname=$2::text AND a.privilege_type IN ('CONNECT','CREATE','TEMPORARY') OR r.rolname=ANY($1::text[]) AND a.privilege_type='CONNECT'))) AS isolated`, [
      [...tenant.names.logins, ...(scope.workerLogin ? [scope.workerLogin] : [])], tenant.names.owner,
    ]);
    const row = state.rows[0];
    if (!row || row.database !== held.databaseName || row.owner !== tenant.names.owner || row.login !== held.login || row.isolated !== true) {
      throw blocked('The selected tenant login, database owner or database access differs from the reviewed isolation.');
    }
    await verifyHostRoles(session, tenant, scope.workerLogin);
    if (checkWorkerGrants && scope.workerLogin && (await session.query(workerMoveGrants(scope.workerLogin))).rows[0]?.limited !== true) throw blocked('The destination worker cannot read every current and future table or has additional permissions.');
  });
}

/** After the switch: the record says "shared server, moved from its own". The own server is kept until every workload is seen on the shared database, then removed. */
export async function planArrived(request: MovePlanRequest & { prepared: PreparedOnShared }): Promise<DatabaseMove> {
  const { environment, binding, cloud, scope, prepared } = request;
  const name = environment.name;
  const own = (binding!.database!.movedFrom as { instanceName?: unknown }).instanceName;
  if (typeof own !== 'string' || !own) throw blocked(`The saved record of the database server ${name} left is incomplete, so Hypervibe will not plan changes to it.`);
  if (prepared.actions.length || !prepared.credential.ready || !prepared.credential.version || !prepared.connection) {
    throw blocked(`Finish moving ${name}'s database onto the app's shared database server before changing anything else about it: its own server ${own} is still there. Put the database's settings back as they were and run hv_plan again.`);
  }
  await verifyHostedTarget(request, binding!, prepared.credential.version);
  await verifyRetainedCopy(request, prepared.credential.version);
  const base = { stage: 'cleanup' as const, instanceName: own, workloads: { connection: prepared.connection, secretVersion: prepared.credential.version }, secretIds: [], after: [], reviewed: prepared.reviewed };
  const consumer = scope.moveSource?.project ?? scope.gcpProjectId;
  const listed = await cloud.listServers(consumer);
  if (listed.state === 'unknown') throw blocked(listed.reason);
  const ownServer = listed.servers.find((entry) => entry.instanceName === own);
  // A listed dedicated instance with an unreported setting still needs the separate unprotect plan.
  const needsUnprotect = ownServer !== undefined && ownServer.deletionProtection !== false;
  const waiting = await notAllOn(request, prepared.credential.version, 'the shared database server', hostedConnection(request));
  if (waiting) {
    // The server is left exactly as it is, protection included: once the move has turned that off, waiting never turns it back on.
    return { ...base, ownServer: needsUnprotect ? 'keep' : 'unprotect', before: [], warnings: [`${name}'s database now lives on the app's shared database server. Its own server ${own} stays, closed to the app, because ${waiting}. Apply this plan, then run hv_plan again to delete it.`] };
  }
  if (needsUnprotect && !scope.host) {
    return { ...base, ownServer: 'unprotect', before: [], warnings: [`Every service of ${name} now uses the shared database. Deleting its own server ${own} requires confirming that deletion protection is off. Of the two plans, this one only turns the protection off. Run hv_plan again afterwards to delete the server.`] };
  }
  const identity = tenantFor(environment, binding);
  const metadata: StepMetadata = { operation: SHARED_DATABASE_OPERATION, step: 'confirm-moved', gcpProjectId: consumer, ...(scope.host && { host: scope.host }), region: scope.region, instanceName: String(prepared.reviewed.instanceName),
    databaseName: identity.names.database, tenantId: identity.tenantId, secretVersion: prepared.credential.version };
  // Only the deletion waits for this look: what the plan saw may have changed by the time it is applied.
  const confirm: PlanAction = { id: 'shared-database:confirm-moved', type: 'update', resource, verified: true,
    reason: `Check once more that every service of ${name} runs on the shared database before its own server ${own} is deleted. Changes nothing itself.`, metadata: metadata as unknown as Record<string, unknown> };
  if (scope.workerLogin && scope.moveSource) {
    confirm.requiresConfirm = true;
    confirm.reason = `Verify every workload and the worker's read-only hosted connection, then resume the worker schedules and scale recorded before the copy. The previous source remains fenced until its separately confirmed removal.`;
  }
  if (needsUnprotect) return { ...base, ownServer: 'unprotect', before: [confirm], warnings: [`Check the hosted copy and its workloads before disabling deletion protection on the original ${own}. A later plan confirms its deletion.`] };
  return { ...base, ownServer: 'remove', before: [confirm], warnings: [`This plan is the last step of moving ${name}'s database: every service now uses the shared database, so its own server ${own} is deleted with its backups. The data on the shared server is not touched.`] };
}

/** The last look before the own server is touched. */
export async function confirmMoved(context: MoveStepContext, latest: string | undefined): Promise<ActionResult> {
  const waiting = latest && latest === context.metadata.secretVersion ? await notAllOn(context, latest, 'the shared database server', hostedConnection(context)) : 'the connection to the shared database changed since this plan';
  if (!waiting && latest && context.binding) {
    await verifyHostedTarget(context, context.binding, latest);
    await verifyRetainedCopy(context, latest);
    if (context.scope.workerLogin && context.scope.moveSource) {
      const resumed = await context.hostWakers?.('resume', { projectId: context.scope.gcpProjectId, instanceName: context.metadata.instanceName, databaseName: context.metadata.databaseName });
      if (!resumed?.success) return { success: false, status: 'pending', message: resumed?.message ?? 'The worker schedule could not be verified.' };
    }
  }
  return waiting
    ? { success: false, status: 'blocked', message: `${context.environment.name}'s own database server was not touched: ${waiting}. Run hv_plan again.` }
    : { success: true, message: `Every service of ${context.environment.name} runs on the shared database.` };
}

export async function applySwitchToShared(context: MoveStepContext & { ownPause: OwnDatabasePause | undefined }): Promise<ActionResult> {
  const { cloud, scope, environment, binding, metadata, secret } = context;
  const name = environment.name;
  const stale = (): ActionResult => ({ success: false, status: 'blocked', message: `${name}'s database or its services changed since this plan. Nothing was changed. Run hv_plan again.` });
  const record = binding?.database;
  const consumer = scope.moveSource?.project ?? scope.gcpProjectId;
  const arriving = onShared(binding);
  const made = arriving.database;
  const own = metadata.own;
  if (scope.moveSource && scope.moveSource.worker !== scope.workerLogin || !record || !made || !own || !metadata.secretVersion || !context.ownPause) return stale();
  const identity = tenantFor(environment, arriving);
  if (metadata.tenantId !== identity.tenantId || metadata.databaseName !== identity.names.database || recordedAllocation(arriving, identity) !== 'finished'
    || made.instanceName !== metadata.instanceName || record.instanceName !== own.instanceName) return stale();
  const running = await context.runningSecretVersions(scope.moveSource && { secretId: secret.id, connectionName: scope.moveSource.connection });
  if (scope.moveSource && 'unsettled' in running && running.unsettled?.length) return stale();
  if ('blocked' in running) return { success: false, status: 'blocked', message: running.blocked };
  if (!running.versions.length || running.versions.some((version) => version !== metadata.secretVersion)) return stale();
  const credential = credentialState(await cloud.observeConnectionSecret(consumer, secret.id),
    { secretId: secret.id, environmentLabel: secret.labels['hv-environment'] ?? '', instanceName: made.instanceName, names: identity.names });
  if (!credential.ready || credential.latestVersion !== own.secretVersion || credential.login !== made.activeLogin || credential.retirePending) return stale();
  await verifyHostedTarget(context, arriving, own.secretVersion, false);
  const connectionName = (instanceName: string) => `${scope.gcpProjectId}:${scope.region}:${instanceName}`;
  const target = { identity: await identityOf(cloud, consumer, secret.id, own.secretVersion, connectionName(made.instanceName)),
    secret: { secretId: secret.id, version: own.secretVersion }, connectionName: connectionName(made.instanceName) };
  const ownDatabase = { instanceName: record.instanceName, connectionName: [consumer, scope.region, record.instanceName].join(':'), databaseName: OWN_DATABASE, secret: { ...secret, version: metadata.secretVersion } };
  const pause = context.ownPause;
  const sourceQuery = { projectId: consumer, instanceName: record.instanceName, databaseName: OWN_DATABASE };
  const quiesce = async () => {
    if (scope.moveSource?.worker) {
      const quiet = await context.hostWakers?.('pause', sourceQuery);
      if (!quiet?.success) return { success: false, status: 'blocked' as const, message: quiet?.message ?? 'The source worker could not be paused.' };
    }
    return pause(ownDatabase, false);
  };
  const resume = async () => {
    const app = await pause(ownDatabase, true);
    if (app.success && scope.moveSource?.worker) {
      const workers = await context.hostWakers?.('resume', sourceQuery);
      if (!workers?.success) return { success: false, status: 'pending' as const, message: workers?.message ?? 'The original worker schedule could not be restored.' };
    }
    return app;
  };
  return switchOver(context, { from: 'on its own server', pause: quiesce, undo: resume, sourceConnection: ownDatabase.connectionName, target,
    majorVersion: own.majorVersion, blockExtensions: true,
    ...(scope.moveSource && { verifyArrival: async () => {
      if (scope.workerLogin) {
        const server = await runningServer(cloud, scope, made.instanceName);
        await withAdministrator(cloud, scope, server, tenants => grantHostWorker(tenants, identity, scope.workerLogin));
      }
      await verifyHostedTarget(context, arriving, own.secretVersion);
    } }),
    // From here the environment is one on the shared server. Its own server stays as it is, closed to the app, until clean-up.
    arrived: async () => context.record({ ...made, movedFrom: { instanceName: record.instanceName,
      ...(scope.moveSource && { verifiedCopy: await hostedCopyEvidence(context, own.secretVersion) }) } }),
    done: (counted) => `${name}'s database was copied onto the app's shared database server and checked against the original (${counted}). Its services are pointed at it next. Its own server ${record.instanceName} stays, closed to the app, until the last step deletes it.` });
}
