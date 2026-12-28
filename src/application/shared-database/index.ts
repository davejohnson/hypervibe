import { chooseCloudSqlVersion, sharedServerOldestMajor, sharedCloudSqlConnections } from '../../domain/spec/database-defaults.js';
import crypto from 'node:crypto';
import { removeProjectCall } from '../engine-shared.js';
import { isDeepStrictEqual } from 'node:util';
import type { GcpDatabaseConnection } from '../../adapters/providers/gcp/tofu/gcp-database-connection.js';
import type { FailureDiagnostic } from '../../domain/errors/failure-diagnostic.js';
import type { ActionResult } from '../../domain/plan/converge.executor.js';
import type { PlanAction } from '../../domain/plan/plan.types.js';
import { engineSegmentOf } from '../../domain/ports/infrastructure-engine.port.js';
import type { EnvironmentSpec } from '../../domain/spec/spec.schema.js';
import { gcpDatabaseOnSharedServer, gcpDatabasePlanBlocker, type GcpDatabaseBinding, type GcpDatabaseHost } from '../gcp-database-location.js';
import { Stop, blocked } from './administrator.js';
import type { SharedDatabaseCloud, SharedDatabaseEngine } from './ports.js';
import {
  SERVER_ENGINE_ACTION, allocationProtectionProblem, findSharedServer, serverPlanReview, newSharedServerName, sharedServerConfiguration, sharedServerCost, sharedServerProtection, sharedServerState, type SharedServerScope,
} from './server.js';
import {
  DEFAULT_CONNECTION_LIMIT, SHARED_DATABASE_OPERATION, recordedConnectionLimit, credentialState, recordedAllocation, runStep, tenantFor,
  type ReviewedServerPlan, type RunningSecretVersions, type SharedDatabaseRecord, type SharedDatabaseStep, type StepMetadata,
} from './tenancy.js';

/**
 * The one way in to the app's shared database server.
 *
 * An environment whose database spec says `placement: "app"` gets its own
 * PostgreSQL database on one server per app instead of a server of its own.
 * Everything about that server stays behind this file: its configuration and
 * saved state, Hypervibe's administrator login, which database and logins an
 * environment has, rotation and release. A planner asks three things and
 * learns nothing else: what to do (`actions`), what its services connect to
 * (`connection`, `credential`), and what to keep in the environment's binding
 * (`record`, called by a step whenever that changes).
 */
export { googleSharedDatabaseCloud } from './google.js';
export type { SharedDatabaseCloud, SharedDatabaseEngine } from './ports.js';

export interface SharedDatabaseRequest {
  /** The Hypervibe project: the app the server belongs to. */
  project: { id: string; name: string };
  environment: { id: string; name: string };
  gcpProjectId: string;
  region: string;
  /** Verified using the owner environment and its own Google connection. */
  host?: { identity: GcpDatabaseHost; administrator: string; workerLogin?: string };
  /** The environment's saved engine binding, as it is now. */
  binding: GcpDatabaseBinding | undefined;
  /** The environment's own connection secret (DATABASE_URL) and its ownership labels, worked out by the caller each time, never taken from a saved plan. */
  secret: { id: string; labels: Record<string, string> };
  /** The connection secret version each of the environment's services and jobs runs now. Asked only when a rotation is finishing. */
  runningSecretVersions: RunningSecretVersions;
  engine: SharedDatabaseEngine;
  cloud: SharedDatabaseCloud;
}

export interface SharedDatabasePlanRequest extends SharedDatabaseRequest {
  /** The environment's database spec; absent when the database is being removed or the environment torn down. */
  desired: EnvironmentSpec['database'];
  teardown?: boolean;
  /** The app's other environments, so a change to the server itself can name every database it touches. */
  others?: RecordedEnvironment[];
}

export interface SharedDatabasePlan {
  actions: PlanAction[];
  /** What workloads connect to; absent when no database remains. */
  connection?: GcpDatabaseConnection;
  /** Whether the environment's connection secret can be handed to services, and at which version. */
  credential: { ready: boolean; version?: string };
  warnings: string[];
  /** Saved with the reviewed plan and handed back, unread, to `apply`. */
  reviewed: Record<string, unknown>;
}

/** What Hypervibe has saved for one of the app's environments. */
export interface RecordedEnvironment { environment: string; binding: GcpDatabaseBinding | undefined }

/** The exact call that removes the app's shared database server once no environment uses it. */
export const sharedServerRemovalCall = (projectName: string): string => `hv_plan project=${JSON.stringify(projectName)} scope="shared-database" intent="remove"`;

export interface SharedDatabaseApplyRequest extends SharedDatabaseRequest {
  action: PlanAction;
  reviewed: unknown;
  /** The app's other environments, so a release can say when it was the last database on the server. */
  others?: RecordedEnvironment[];
  /** Saves the database part of the environment's binding at once: a record, or null to forget it. */
  record(database: SharedDatabaseRecord | null): void;
}

export type SharedServerRequest = Pick<SharedDatabaseRequest, 'project' | 'gcpProjectId' | 'region' | 'engine' | 'cloud'> & {
  /** Every environment of the app as saved now. The server is never removed while one of them still records a database on it. */
  recorded: RecordedEnvironment[];
};
export interface SharedServerRemovalPlan { instanceName: string; action: PlanAction; reviewed: Record<string, unknown> }

export interface SharedDatabaseEntry {
  /** Undefined when this environment's database is not, and is not asked to be, on the shared server: the caller carries on as before. */
  plan(request: SharedDatabasePlanRequest): Promise<SharedDatabasePlan | { blocked: string; diagnostic?: FailureDiagnostic } | undefined>;
  /** True for the actions `plan` and `planServerRemoval` return. */
  handles(action: PlanAction): boolean;
  apply(request: SharedDatabaseApplyRequest): Promise<ActionResult>;
  /**
   * Removing the server itself; never part of an environment's plan. `none` when the app has no shared server.
   * Planning reads no database: the step itself refuses, at the last moment, while any database is on the server.
   */
  planServerRemoval(request: SharedServerRequest): Promise<SharedServerRemovalPlan | { none: true } | { blocked: string; diagnostic?: FailureDiagnostic }>;
  /** Which database, owned by which role, a copy into this environment may clear and fill; or why none may run now. Reads only the saved record. */
  migrationTarget(request: Pick<SharedDatabaseRequest, 'environment' | 'gcpProjectId' | 'binding'>): { databaseName: string; owner: string } | { blocked: string };
  applyServerRemoval(request: SharedServerRequest & { action: PlanAction; reviewed: unknown }): Promise<ActionResult>;
}

interface Reviewed { instanceName: string; host?: GcpDatabaseHost; server?: ReviewedServerPlan }

const scopeOf = (request: Pick<SharedDatabaseRequest, 'project' | 'gcpProjectId' | 'region' | 'host'>): SharedServerScope =>
({
  projectId: request.project.id, gcpProjectId: request.host?.identity.gcpProjectId ?? request.gcpProjectId, region: request.region,
  ...(request.host && { host: request.host.identity, administrator: request.host.administrator, workerLogin: request.host.workerLogin })
});

const resource = { kind: 'database' as const, name: 'postgres', provider: 'gcp' };

/** The environments whose saved record puts a database on this app's shared server in this Google project and region. */
function recordedOn(scope: SharedServerScope, environments: RecordedEnvironment[]): string[] {
  return environments.filter(({ binding }) => {
    const record = gcpDatabaseOnSharedServer(binding) ? binding!.database : undefined;
    return record !== undefined && !record.hostEnvironment && (record.gcpProjectId ?? scope.gcpProjectId) === scope.gcpProjectId && (record.region ?? scope.region) === scope.region;
  }).map(({ environment }) => environment);
}
const stillRecorded = (names: string[]): string => `${names.join(', ')} still ${names.length === 1 ? 'has its' : 'have their'} database on the app's shared database server. Tear ${names.length === 1 ? 'that environment' : 'those environments'} down, or remove the database from ${names.length === 1 ? 'its' : 'their'} spec and apply, before removing the server. Nothing was changed.`;
const serverMetadata = (scope: SharedServerScope, step: SharedDatabaseStep, instanceName: string, upgradeTo?: number): Record<string, unknown> =>
  ({ operation: SHARED_DATABASE_OPERATION, step, gcpProjectId: scope.gcpProjectId, region: scope.region, instanceName, databaseName: '', tenantId: '', ...(upgradeTo && { upgradeTo }) } satisfies StepMetadata);

type ServerChange = 'create' | 'take-over' | 'protect' | 'unprotect' | 'delete' | 'upgrade';

/** A plan with nothing to do is not a wrong plan; the caller decides what an empty plan means. */
const hasNoChange = (shown: unknown): boolean => {
  const rows = (shown as { resource_changes?: Array<{ change?: { actions?: unknown[]; importing?: unknown } }> } | null)?.resource_changes;
  return Array.isArray(rows) && rows.every((row) => !row.change?.importing && row.change?.actions?.length === 1 && ['no-op', 'read'].includes(String(row.change.actions[0])));
};

function stopDiagnostic(error: Stop): FailureDiagnostic | undefined {
  const list = (error.result.data as { diagnostics?: FailureDiagnostic[] } | undefined)?.diagnostics;
  return Array.isArray(list) ? list[0] : undefined;
}

/**
 * Plans one change to the server through the engine, in the server's own saved state, and accepts the result only
 * when it is exactly that change. Anything else the engine wants to do to the server is refused, never folded in.
 */
async function planServerChange(request: Pick<SharedDatabaseRequest, 'engine'>, scope: SharedServerScope, instanceName: string, change: ServerChange,
  /** What Google reports for an existing server (so no other change ever plans a downgrade), or the version an upgrade moves it to. */
  majorVersion?: number): Promise<ReviewedServerPlan | undefined> {
  const state = sharedServerState(scope);
  const planId = crypto.randomUUID();
  // The engine's plan must be exactly this operation on exactly this server: its saved state may name another one.
  let reviewed = false;
  const review = serverPlanReview(change === 'take-over' || change === 'unprotect' ? 'update' : change, instanceName, scope, majorVersion);
  const planned = await request.engine.plan(sharedServerConfiguration({ scope, instanceName, ...(change === 'take-over' ? { adopt: true } : {}), ...(majorVersion ? { majorVersion } : {}), protect: change === 'create' || change === 'protect' || change === 'upgrade' }),
    state, planId, (shown) => { reviewed = true; return hasNoChange(shown) || review(shown); }, change === 'delete');
  if (!planned.ok) throw blocked(reviewed ? `${planned.error} The engine's plan was not exactly "${change}" on shared database server ${instanceName}, the one Google lists for this app; its saved state may describe a different server. Nothing was planned.` : planned.error, planned.diagnostic);
  if (planned.blockers.length) throw blocked(planned.blockers.join(' '));
  const changes = planned.actions.filter((action) => action.type !== 'noop');
  if (!changes.length) return undefined;
  const expected = change === 'create' ? 'create' : change === 'delete' ? 'destroy' : 'update';
  if (changes.length !== 1 || changes[0]!.id !== SERVER_ENGINE_ACTION || changes[0]!.type !== expected) {
    throw blocked(`The engine would ${changes.map((action) => action.type).join(' and ')} the app's shared database server (${instanceName}) where only "${expected}" was expected. Hypervibe will not change it.`);
  }
  return { planId, state, segment: { ...planned.segment, addresses: [...new Set(changes.flatMap((action) => engineSegmentOf(action)?.addresses ?? []))] } };
}

/**
 * For a copy into this environment's database from elsewhere (hv_migrate): the one database on the server the copy may
 * clear and fill, and the role that owns what is in it. Answered from the saved record alone, and only for a finished
 * database on the app's own shared server that is not on its way to or from another server.
 */
function migrationTarget(request: Pick<SharedDatabaseRequest, 'environment' | 'gcpProjectId' | 'binding'>): { databaseName: string; owner: string } | { blocked: string } {
  const { environment, binding } = request;
  const name = environment.name;
  const record = binding?.database;
  try {
    if (!record) return { blocked: `${name}'s database on the app's shared database server is not ready yet. Run hv_migrate again.` };
    if (!gcpDatabaseOnSharedServer(binding)) {
      return { blocked: `${name} asks for the app's shared database server, but its database is on a server of its own (${record.instanceName}). Keep its current placement or create a fresh environment. Nothing was copied.` };
    }
    if (record.hostEnvironment) return { blocked: `Migration is not available yet for a database on a shared host (${name}). Nothing was changed.` };
    const problem = gcpDatabasePlanBlocker(request.gcpProjectId, binding, environment.id);
    if (problem) return { blocked: `${problem} Nothing was copied.` };
    const raw = record as Record<string, unknown>;
    if (raw.move || raw.movedFrom || raw.moveTo) return { blocked: `${name}'s database has an unfinished legacy move record (being moved between servers). Resolve it before copying data into it. Nothing was copied.` };
    const identity = tenantFor(environment, binding);
    if (recordedAllocation(binding, identity) !== 'finished') return { blocked: `${name}'s database on the app's shared database server is not ready yet. Run hv_migrate again.` };
    return { databaseName: identity.names.database, owner: identity.names.owner };
  } catch (error) {
    if (error instanceof Stop) return { blocked: `${error.result.message} Nothing was copied.` };
    throw error;
  }
}

async function plan(request: SharedDatabasePlanRequest): Promise<SharedDatabasePlan | { blocked: string; diagnostic?: FailureDiagnostic } | undefined> {
  const { environment, binding, desired, cloud } = request;
  const bound = gcpDatabaseOnSharedServer(binding);
  const wanted = desired?.placement === 'app' || Boolean(desired?.hostEnvironment);
  if (request.host || desired?.hostEnvironment || binding?.database?.hostEnvironment) {
    const host = request.host?.identity;
    const current = binding?.database;
    if (!host || (desired && desired.hostEnvironment !== host.name) || (current && !isDeepStrictEqual(current.hostEnvironment, host))) {
      return { blocked: 'A database host can only be chosen for a new database. Use a fresh environment, or keep the existing database on its recorded host.' };
    }
  }
  const record = binding?.database;
  if (!bound && record && wanted) {
    return { blocked: `${environment.name} already owns a dedicated database (${record.instanceName}). Moving an existing database onto a shared server is not supported; keep its current placement or provision a fresh environment.` };
  }
  if (bound && desired && !wanted) {
    return { blocked: `${environment.name}'s database is on a shared server (${record!.instanceName}). Moving an existing database off a shared server in place is not supported; keep "placement": "app" or provision a fresh environment.` };
  }
  if (!bound && !wanted) return undefined;
  const name = environment.name;
  try {
    const scope = scopeOf(request);
    const identity = tenantFor(environment, binding);
    const recorded = recordedAllocation(binding, identity);
    const metadata = (step: SharedDatabaseStep, instanceName: string, more: Partial<StepMetadata> = {}): Record<string, unknown> => ({
      operation: SHARED_DATABASE_OPERATION, step, gcpProjectId: request.gcpProjectId, region: scope.region, instanceName, ...(scope.host && { host: scope.host }),
      databaseName: identity.names.database, tenantId: identity.tenantId, ...more } satisfies StepMetadata);

    if (!desired) {
      const instanceName = binding!.database!.instanceName;
      return {
        credential: { ready: false }, reviewed: { instanceName, ...(scope.host && { host: scope.host }) } satisfies Reviewed,
        warnings: [`${name}'s database (${identity.names.database}) is deleted from the app's shared database server; export it first if you need the data. The server and the other environments' databases on it stay.`],
        actions: [{ id: 'shared-database:release', type: 'destroy', resource, verified: true, dataBearing: true, requiresConfirm: true,
          reason: `Permanently delete ${name}'s database (${identity.names.database}) and its logins from the app's shared database server. The server itself and every other environment's database stay.`,
          metadata: metadata('release', instanceName) }],
      };
    }

    const listed = await cloud.listServers(scope.gcpProjectId);
    if (listed.state === 'unknown') return { blocked: listed.reason };
    const found = findSharedServer(listed.servers, scope);
    if (found.state === 'unclear') return { blocked: found.reason };
    if (bound && (found.state !== 'present' || found.server.instanceName !== binding!.database!.instanceName)) {
      return { blocked: `${name}'s database is recorded on shared database server ${binding!.database!.instanceName}, which was not found in ${scope.gcpProjectId}. Hypervibe will not create another server or an empty database in its place.` };
    }
    if (scope.host && (found.state !== 'present' || (desired.version && found.server.majorVersion !== desired.version))) {
      return { blocked: `The requested PostgreSQL version differs from the verified instance in ${scope.host.name}. Select the host's version.` };
    }
    if (desired.automatedBackups && found.state === 'present' && found.server.automatedBackups !== true) {
      const target = `the app's shared database server ${found.server.instanceName}`;
      return { blocked: found.server.automatedBackups === false
        ? `Cloud SQL reports that automated backups on ${target} are disabled. Enabling them for every database on that server needs a project-level change. Hypervibe currently supports enabling backups on a dedicated instance.`
        : `Hypervibe could not confirm a standard automated backup schedule on ${target}. Check the server's backup policy and run hv_plan again. An enhanced backup schedule is managed separately by Google Cloud Backup and DR.` };
    }
    // An allocation may restore deletion protection on an existing project-shared server.
    const instanceName = found.state === 'present' ? found.server.instanceName : newSharedServerName(request.project.name);
    const actions: PlanAction[] = [];
    let server: ReviewedServerPlan | undefined;
    const restoreProtection = found.state === 'present' && !scope.host && recorded !== 'finished' && found.server.deletionProtection !== true;
    const runs = found.state === 'present' ? found.server.majorVersion : undefined;
    // On the shared server a version means "at least this": the server has one version for every environment and it never goes down.
    // Which versions exist is Google's to say, asked only when a server is about to be created or upgraded.
    if (!scope.host && (found.state === 'absent' || (desired.version !== undefined && runs !== undefined && desired.version > runs))) {
      const listed = (await cloud.listedVersions())?.filter((major) => major >= sharedServerOldestMajor);
      if (desired.version === undefined) return { blocked: chooseCloudSqlVersion(name, listed) };
      if (listed && !listed.includes(desired.version)) return { blocked: `Google does not accept PostgreSQL ${desired.version} for Cloud SQL. It currently accepts ${[...listed].sort((a, b) => b - a).join(', ')}.` };
    }
    const upgradeTo = !scope.host && found.state === 'present' && desired.version !== undefined && runs !== undefined && desired.version > runs ? desired.version : undefined;
    if (found.state === 'present' && !scope.host && desired.version !== undefined && runs === undefined) {
      return { blocked: `Google did not report which PostgreSQL version the app's shared database server (${instanceName}) runs. Run hv_plan again.` };
    }
    if (found.state === 'absent') {
      server = await planServerChange(request, scope, instanceName, 'create', desired.version);
      if (!server) return { blocked: `Hypervibe's saved state says the app's shared database server exists, but Google lists none in ${scope.gcpProjectId} (${scope.region}). Nothing was planned.` };
      actions.push({ id: 'shared-database:server', type: 'create', resource, verified: true, billable: true, requiresConfirm: true,
        reason: `Create the app's shared database server (${sharedServerCost()}). ${sharedServerProtection()} Each environment that uses it gets its own database on it.`,
        metadata: serverMetadata(scope, 'server', instanceName) });
    } else if (restoreProtection) {
      server = await planServerChange(request, scope, instanceName, 'protect', runs);
      if (!server) return { blocked: allocationProtectionProblem(found.server, scope)! };
    } else if (upgradeTo) {
      if (!found.server.runnable) return { blocked: `The app's shared database server (${instanceName}) is busy with another change. Run hv_plan again when it is ready.` };
      server = await planServerChange(request, scope, instanceName, 'upgrade', upgradeTo);
      if (!server) return { blocked: `Google lists the app's shared database server (${instanceName}) on PostgreSQL ${runs}, but Hypervibe's saved state already says ${upgradeTo}. Run hv_plan again.` };
      const sharing = recordedOn(scope, request.others ?? []);
      const everyone = [...new Set([...(bound ? [name] : []), ...sharing])].sort();
      actions.push({ id: 'shared-database:upgrade-server', type: 'update', resource, verified: true, requiresConfirm: true, dataBearing: true,
        reason: `Upgrade the app's shared database server (${instanceName}) from PostgreSQL ${runs} to ${upgradeTo}, in place. `
          + `${everyone.length ? `Every database on it is upgraded with it (${everyone.join(', ')}) and is unavailable while Google does this, which took about 45 minutes on the smallest server.` : 'No environment has a database on it yet.'} `
          + 'Google takes a backup first. This cannot be undone: a server\'s version never goes down.',
        metadata: serverMetadata(scope, 'upgrade-server', instanceName, upgradeTo) });
    }

    const credential = credentialState(await cloud.observeConnectionSecret(request.gcpProjectId, request.secret.id),
      { secretId: request.secret.id, environmentLabel: request.secret.labels['hv-environment'] ?? '', instanceName, names: identity.names });
    const secret = { secretId: request.secret.id, labels: request.secret.labels };
    const finished = recorded === 'finished';
    const limit = desired.connections ?? DEFAULT_CONNECTION_LIMIT;
    if (!finished || !credential.ready) {
      actions.push({ id: 'shared-database:allocate', type: finished ? 'update' : 'create', resource, verified: true,
        ...(found.state === 'absent' && { dependsOn: ['shared-database:server'] }), ...(actions.some((action) => action.id === 'shared-database:upgrade-server') && { dependsOn: ['shared-database:upgrade-server'] }), ...((scope.host || restoreProtection) && { requiresConfirm: true }),
        reason: restoreProtection
          ? `Keep the existing shared database server, turn on deletion protection, and create the database for ${name}. The other environments keep their data and connections.`
          : finished ? `Give ${name}'s database on the app's shared database server a working login again and store its connection URL in Secret Manager (${request.secret.id}). Its data is not touched.`
          : `Create ${name}'s own database on ${scope.host ? `${scope.host.name}'s existing instance ${instanceName}` : "the app's shared database server"} (up to ${limit} connections), with two logins that take turns, and store its connection URL in Secret Manager (${request.secret.id}). No extra server charge. Passwords never enter OpenTofu.`,
        metadata: metadata('allocate', instanceName, { ...secret, generation: Math.max(1, credential.generation), ...(restoreProtection && { restoreProtection: true }), ...(!finished && { connectionLimit: limit }) }) });
    } else if (credential.retirePending) {
      const running = await request.runningSecretVersions();
      if ('blocked' in running) return running;
      // Only once every service and job runs the published version; until then the rollout is still under way.
      if (credential.latestVersion && running.versions.every((version) => version === credential.latestVersion)) {
        actions.push({ id: 'shared-database:retire', type: 'update', resource, verified: true,
          reason: `Every service now uses ${name}'s new database password; Hypervibe will switch off the previous login. Other environments' logins are not touched.`,
          metadata: metadata('retire', instanceName, { ...secret, secretVersion: credential.latestVersion }) });
      }
    }
    // An interrupted change is finished or undone here: the record cannot say which cap the server holds.
    if (!scope.host && finished && credential.ready && (recordedConnectionLimit(binding) !== limit || binding?.database?.connectionLimitPending)) {
      const before = recordedConnectionLimit(binding);
      actions.push({ id: 'shared-database:connections', type: 'update', resource, verified: true,
        reason: `${limit === before ? `Finish setting the number of connections ${name}'s database on the app's shared database server accepts to ${limit}.` : `${limit > before ? 'Raise' : 'Lower'} the number of connections ${name}'s database on the app's shared database server accepts from ${before} to ${limit}.`} Connections already open stay open, and the app does not restart. Other environments' databases are not touched.`,
        metadata: metadata('connections', instanceName, { ...secret, connectionLimit: limit }) });
    }
    const ready = finished && credential.ready;
    return {
      actions,
      connection: {
        connectionName: `${scope.gcpProjectId}:${scope.region}:${instanceName}`, wireServices: ready, ...(scope.host && { hostEnvironment: scope.host }),
        workerQuery: { projectId: scope.gcpProjectId, instanceName, databaseName: identity.names.database } },
      credential: { ready, ...(ready && credential.latestVersion ? { version: credential.latestVersion } : {}) },
      warnings: [...(!scope.host && desired.version !== undefined && runs !== undefined && desired.version < runs
        ? [`${name}'s setup names PostgreSQL ${desired.version}; its database is on the app's shared database server, which runs PostgreSQL ${runs}.`] : []), ...(actions.some((action) => action.id === 'shared-database:allocate' && action.type === 'create')
        ? scope.host ? [`${name} shares CPU, storage and the backup schedule of ${scope.host.name}'s instance. Removing this tenant deletes its own database and logins.`] : [`${name}'s database shares one server with this app's other environments that use "placement": "app". Their data is separate, but they share the machine: a heavy load or a full disk in one can slow the others, and a restore or a PostgreSQL upgrade covers the whole server. Remove "placement" to give ${name} a server of its own.`]
        : [])],
      reviewed: { instanceName, ...(scope.host && { host: scope.host }), ...(server ? { server } : {}) } satisfies Reviewed,
    };
  } catch (error) {
    if (error instanceof Stop) {
      const diagnostic = stopDiagnostic(error);
      return { blocked: error.result.message, ...(diagnostic ? { diagnostic } : {}) };
    }
    throw error;
  }
}

async function planServerRemoval(request: SharedServerRequest): Promise<SharedServerRemovalPlan | { none: true } | { blocked: string; diagnostic?: FailureDiagnostic }> {
  try {
    const scope = scopeOf(request);
    const users = recordedOn(scope, request.recorded);
    if (users.length) return { blocked: stillRecorded(users) };
    const listed = await request.cloud.listServers(scope.gcpProjectId);
    if (listed.state === 'unknown') return { blocked: listed.reason };
    const found = findSharedServer(listed.servers, scope);
    if (found.state === 'unclear') return { blocked: found.reason };
    if (found.state === 'absent') return { none: true };
    const { instanceName } = found.server;
    const only = 'It is changed only if its own list shows no database on it at that moment; otherwise nothing happens.';
    const step = (name: SharedDatabaseStep, server: ReviewedServerPlan, type: 'update' | 'destroy', reason: string): SharedServerRemovalPlan => ({
      instanceName, reviewed: { instanceName, server } satisfies Reviewed,
      action: { id: `shared-database:${name}`, type, resource, verified: true, requiresConfirm: true, ...(type === 'destroy' ? { dataBearing: true } : {}), reason, metadata: serverMetadata(scope, name, instanceName) },
    });
    // Google refuses to delete a protected server, so removal is two reviewed steps: protection off, then delete.
    if (found.server.deletionProtection === false) {
      const removal = await planServerChange(request, scope, instanceName, 'delete', found.server.majorVersion);
      if (removal) return step('remove-server', removal, 'destroy', `Delete ${request.project.name}'s shared database server (${instanceName}) and its backups. ${only} This cannot be undone.`);
    }
    // Either still protected, or saved state lost track of the server (an interrupted create): the first step puts both right.
    const prepare = await planServerChange(request, scope, instanceName, 'unprotect', found.server.majorVersion).catch(async (error: unknown) => {
      if (!(error instanceof Stop)) throw error;
      return planServerChange(request, scope, instanceName, 'take-over', found.server.majorVersion);
    });
    if (!prepare) return { blocked: 'The engine found nothing to change on the shared database server, yet could not plan its deletion. Run the removal again.' };
    return step('unprotect-server', prepare, 'update', `Turn off deletion protection on ${request.project.name}'s shared database server (${instanceName}) so it can be deleted in a second step. ${only}`);
  } catch (error) {
    if (error instanceof Stop) {
      const diagnostic = stopDiagnostic(error);
      return { blocked: error.result.message, ...(diagnostic ? { diagnostic } : {}) };
    }
    throw error;
  }
}

type Applying = Pick<SharedDatabaseApplyRequest, 'action' | 'reviewed' | 'project' | 'gcpProjectId' | 'region' | 'engine' | 'cloud'>
  & Partial<Pick<SharedDatabaseApplyRequest, 'host' | 'environment' | 'binding' | 'record' | 'runningSecretVersions' | 'secret'>>;

async function run(request: Applying, serverSteps: boolean): Promise<ActionResult> {
  const metadata = request.action.metadata as unknown as StepMetadata | undefined;
  const reviewed = request.reviewed as Reviewed | undefined;
  const scope = scopeOf(request);
  const current = request.binding?.database;
  const removal = metadata?.step === 'unprotect-server' || metadata?.step === 'remove-server';
  if (metadata?.operation !== SHARED_DATABASE_OPERATION || metadata.gcpProjectId !== request.gcpProjectId || metadata.region !== scope.region
    || (metadata.restoreProtection && (metadata.step !== 'allocate' || scope.host || request.action.type !== 'create' || !request.action.requiresConfirm || !reviewed?.server))
    || !isDeepStrictEqual(reviewed?.host, scope.host) || !isDeepStrictEqual(metadata.host, scope.host)
    || (scope.host && (serverSteps || !['allocate', 'retire', 'release'].includes(metadata.step)
      || metadata.step === 'allocate' && request.action.requiresConfirm !== true
      || metadata.step !== 'allocate' && !request.binding?.database
      || metadata.instanceName !== scope.host.instanceName || (current && !isDeepStrictEqual(current.hostEnvironment, scope.host))))
    || !reviewed || typeof reviewed !== 'object' || reviewed.instanceName !== metadata.instanceName || removal !== serverSteps) {
    return { success: false, status: 'blocked', message: 'The shared database target changed since this plan. Run hv_plan again.' };
  }
  // Where a login is published is decided now, from the environment itself. A saved action that names another secret or owner is refused.
  if (metadata.secretId !== undefined || metadata.labels !== undefined) {
    if (!request.secret || metadata.secretId !== request.secret.id || !isDeepStrictEqual(metadata.labels, request.secret.labels)) {
      return { success: false, status: 'blocked', message: 'The secret this plan would publish to is not this environment\'s own. Nothing was changed. Run hv_plan again.' };
    }
    metadata.secretId = request.secret.id;
    metadata.labels = request.secret.labels;
  }
  if (metadata.connectionLimit !== undefined ? !Number.isInteger(metadata.connectionLimit) || metadata.connectionLimit < 1 || metadata.connectionLimit > sharedCloudSqlConnections.max || scope.host && metadata.step === 'connections'
    : metadata.step === 'connections') {
    return { success: false, status: 'blocked', message: 'The connection cap in this plan is not one the setup can ask for. Nothing was changed. Run hv_plan again.' };
  }
  if (current && !gcpDatabaseOnSharedServer(request.binding)) {
    return { success: false, status: 'blocked', message: 'This environment\'s database is on a server of its own. Nothing was changed. Run hv_plan again.' };
  }
  return runStep({ cloud: request.cloud, engine: request.engine, scope, environment: request.environment ?? { id: '', name: '' }, binding: request.binding,
    record: request.record ?? (() => {}), runningSecretVersions: request.runningSecretVersions ?? (async () => ({ blocked: 'No workloads to check.' })),
    metadata, ...(reviewed.server ? { server: reviewed.server } : {}) });
}

export const sharedDatabase: SharedDatabaseEntry = {
  plan,
  handles: (action) => action.metadata?.operation === SHARED_DATABASE_OPERATION,
  // An environment's plan can never carry a step that removes the server, and the removal can never carry an environment's.
  async apply(request) {
    const result = await run(request, false);
    const metadata = request.action.metadata as unknown as StepMetadata;
    // The last database is gone and the server is not: say so, with the one call that removes it.
    if (result.success && metadata.step === 'release' && !request.host && request.others && !recordedOn(scopeOf(request), request.others).length) {
      return { ...result, message: `${result.message} No other environment of ${request.project.name} is recorded on that server; it is still running and still billed. To remove it: ${sharedServerRemovalCall(request.project.name)}.` };
    }
    return result;
  },
  planServerRemoval,
  migrationTarget,
  async applyServerRemoval(request) {
    const users = recordedOn(scopeOf(request), request.recorded);
    if (users.length) return { success: false, status: 'blocked', message: stillRecorded(users) };
    const result = await run(request, true);
    const metadata = request.action.metadata as unknown as StepMetadata;
    if (result.success && metadata.step === 'remove-server') {
      return {
        ...result,
        message: `${result.message} If no environments remain in ${request.gcpProjectId}, remove a Hypervibe-created Google project and its remaining setup (image repository, build storage, logs) with ${removeProjectCall({ provider: 'cloudrun', projectName: request.project.name, gcpProjectId: request.gcpProjectId })}.`,
      };
    }
    return result;
  },
};
