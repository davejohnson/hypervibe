import { getDb } from '../adapters/db/sqlite.adapter.js';
import { readGcpProjectLifecycle } from '../adapters/providers/gcp/gcp-project-removal.client.js';
import { gcpEngineBackend } from '../adapters/providers/gcp/tofu/gcp-engine.backend.js';
import { openTofuEngine } from './engine-shared.js';
import { gcpDedicatedDatabaseOwner } from './gcp-database-location.js';
import { isDeepStrictEqual } from 'node:util';
import type { Project } from '../domain/entities/project.entity.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';
import { isQueueOnDemandWorker } from '../domain/spec/worker-mode.js';
import { ENGINE_DATABASE_URL_KEY, engineSecretId } from '../domain/services/engine-secret-id.js';
import { readSecretVersionValue } from '../adapters/providers/gcp/gcp-secret-manager.client.js';
import { iamDatabaseUser } from '../adapters/providers/gcp/tofu/gcp-dedicated-database.js';
import { observeDedicatedCloudSql } from './dedicated-cloud-sql-observation.js';
import { resolveEngineContext, boundEngine, type EngineContext, type EngineBinding } from './infrastructure-engine.js';
import { observeDatabaseCredential, parseConnectionUrl, setCloudSqlLoginPassword, withCloudSqlSession } from './infrastructure-engine-database.js';
import { verifyGcpAppDatabasePermissions } from './gcp-app-database-permissions.js';
import { gcpSecretScopeGate, type GcpSecretScopeGate } from './gcp-secret-scope.js';
import type { CommandContext } from './context.js';
import type { GcpDatabaseHost } from './gcp-database-location.js';
import { googleSharedDatabaseCloud, type SharedDatabaseCloud } from './shared-database/index.js';
import { hostAdministrator, planHostLogins } from './gcp-database-host-logins.js';

export interface HostReceipt {
  identity: GcpDatabaseHost;
  /** Original child scope for a retry or removal after the declaration or workloads were removed. */
  consumerProjectId: string;
  runtimeServiceAccountEmail: string;
  clientAccounts: string[];
  onDemand: boolean;
}

/**
 * Earlier Hypervibe versions recorded a retired `moveSource` block on saved
 * `databaseHost` receipts after a live Cloud SQL move. Strip only that
 * retired key when comparing against the current receipt so pre-upgrade
 * tenants keep planning and releasing while real identity, worker, or
 * unknown-field mismatches still fail closed.
 */
export function normalizeHostReceipt(saved: HostReceipt): HostReceipt {
  if (!Object.hasOwn(saved, 'moveSource')) return saved;
  const { moveSource: _retired, ...rest } = saved as HostReceipt & { moveSource?: unknown };
  return rest;
}
/** A confirmed removal holds both projects out of new attachments. After deletion only a verified restoration can use the project. */
export async function claimDatabaseHostReceipt(ctx: CommandContext, environmentId: string, receipt: HostReceipt, tokens: { consumerToken: string; hostToken: string }): Promise<boolean> {
  const asRecord = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const targets = new Map([[receipt.consumerProjectId, tokens.consumerToken], [receipt.identity.gcpProjectId, tokens.hostToken]]);
  const removalRecords = () => ctx.repos.projects.findAll().flatMap(project => [...targets.keys()].flatMap(target => {
    const removals = asRecord(project.policies.gcpProjectRemovals);
    return Object.hasOwn(removals, target) ? [{ target, source: project.id, record: asRecord(removals[target]) }] : [];
  }));
  const checked = removalRecords();
  for (const item of checked) {
    const saved = item.record;
    if (saved.stage !== 'removed') return false;
    const live = await readGcpProjectLifecycle(fetch, targets.get(item.target)!, item.target);
    if (live.state !== 'active' || live.projectNumber !== saved.projectNumber) return false;
  }
  // The remover takes this same SQLite write lock to verify dependencies and reserve its Google request.
  const claimed = getDb().transaction(() => {
    if (!isDeepStrictEqual(checked, removalRecords())) return false;
    const environment = ctx.repos.environments.findById(environmentId);
    if (!environment || environment.platformBindings.projectId !== receipt.consumerProjectId) return false;
    const engine = environment.platformBindings.engine as EngineBinding | undefined;
    if (engine?.databaseHost) return isDeepStrictEqual(normalizeHostReceipt(engine.databaseHost), receipt);
    return ctx.repos.environments.replacePlatformBindingsIfUnchanged(environment, {
      ...environment.platformBindings, engine: { ...engine, kind: 'opentofu', databaseHost: receipt },
    });
  }).immediate();
  if (claimed) ctx.repos.environments.syncRepoBindingsForId(environmentId);
  return claimed;
}

const changed = 'The recorded database host or consumer identity changed. Restore the reviewed binding before changing either database.';

export function hostDependants(ctx: CommandContext, project: Project, spec: ProjectSpec, owner: { name: string; id: string }): string[] {
  const recorded = ctx.repos.environments.findByProjectId(project.id).filter(environment => {
    const binding = environment.platformBindings.engine as EngineBinding | undefined;
    return binding?.databaseHost?.identity?.id === owner.id || binding?.database?.hostEnvironment?.id === owner.id;
  }).map(env => env.name);
  return [...new Set([...recorded, ...Object.entries(spec.environments).filter(([, env]) => env.database?.hostEnvironment === owner.name).map(([name]) => name)])].sort();
}

export async function freshHostConsumer(context: EngineContext, cloud: SharedDatabaseCloud): Promise<boolean> {
  const engine = await openTofuEngine();
  if ('blocked' in engine) return false;
  const own = await engine.inspectState({
    backend: gcpEngineBackend, state: context.state, auth: context.auth,
    configuration: gcpEngineBackend.buildAuthenticationProbe({ projectId: context.gcpProjectId }),
    project: state => {
      if (isDeepStrictEqual(state, { format_version: '1.0' })) return true;
      const root = (state as { values?: { root_module?: { resources?: Array<{ type?: string }>; child_modules?: unknown[] } } }).values?.root_module;
      if (!root || typeof root !== 'object' || root.child_modules?.length || root.resources !== undefined && !Array.isArray(root.resources)) return false;
      return !(root.resources ?? []).some(resource =>
        typeof resource?.type !== 'string' || ['google_sql_database_instance', 'google_sql_database', 'google_sql_user'].includes(resource.type));
    },
  });
  const native = await cloud.listServers(context.gcpProjectId);
  return own.ok && (!own.present || own.value) && native.state === 'listed'
    && !native.servers.some(server => server.labels['hv-environment'] === context.environment.id.toLowerCase());
}

/**
 * Resolves the hosted-database SQL-waker state for a tenant environment.
 * Preserves recorded SQL-waker host grants while a tenant transitions from
 * pendingWorkQuery to a queue-triggered on-demand worker, keeping the tenant DB,
 * credentials, and rollback path intact without blocking the worker cutover.
 */
export function resolveHostSqlWakerState(input: {
  savedOnDemand?: boolean;
  removing: boolean;
  services: ProjectSpec['environments'][string]['services'];
}): { onDemand: boolean; legacySqlWakerRetained: boolean } {
  const sqlOnDemand = Object.values(input.services).some(service => service.workloadKind === 'worker' && Boolean(service.onDemand));
  const legacySqlWakerRetained = Boolean(!input.removing && input.savedOnDemand && !sqlOnDemand && Object.values(input.services).some(isQueueOnDemandWorker));
  const onDemand = input.removing && input.savedOnDemand !== undefined ? input.savedOnDemand : legacySqlWakerRetained ? true : sqlOnDemand;
  return { onDemand, legacySqlWakerRetained };
}

export async function resolveDatabaseHost(ctx: CommandContext, project: Project, spec: ProjectSpec, child: EngineContext, removing: boolean, verifiedScope?: GcpSecretScopeGate) {
  const env = spec.environments[child.environment.name]!;
  const binding = child.environment.platformBindings.engine as EngineBinding | undefined;
  const saved = binding?.databaseHost;
  const recorded = binding?.database?.hostEnvironment;
  const desired = !removing && env.database?.hostEnvironment;
  const name = desired || saved?.identity?.name || recorded?.name;
  if (!name) return saved || recorded ? { blocked: changed } : undefined;
  const owner = ctx.repos.environments.findByProjectAndName(project.id, name);
  const declaration = Object.hasOwn(spec.environments, name) ? spec.environments[name] : undefined;
  if ((!removing && !desired) || child.environment.projectId !== project.id || !owner || owner.projectId !== project.id || owner.id === child.environment.id
    || declaration?.database?.appAccess !== 'database-only' || !owner.platformBindings.projectId || declaration.database.hostEnvironment
    || (binding?.database && !recorded)) {
    return { blocked: 'Choose a fresh consumer and a dedicated database-only Cloud SQL host in this app. Existing databases keep their current bindings.' };
  }
  const ownerContext = await resolveEngineContext(ctx, project, spec, name);
  if ('blocked' in ownerContext) return ownerContext;
  if (ownerContext.region !== child.region || ownerContext.gcpProjectId === child.gcpProjectId
    || ownerContext.runtimeServiceAccountEmail === child.runtimeServiceAccountEmail) {
    return { blocked: 'Choose a separate Google project and runtime identity for the consumer in the same region as its database host.' };
  }
  const observed = await observeDedicatedCloudSql(project, owner, declaration, ownerContext.adapter);
  if (!observed || !observed.createdAt || !Number.isFinite(Date.parse(observed.createdAt)) || observed.majorVersion < 15
    || desired && env.database?.version && env.database.version !== observed.majorVersion) {
    return {
      blocked: `Hypervibe could not confirm the dedicated host's identity, creation time and compatible PostgreSQL version in ${name}.`
        + (observed ? ` The instance runs PostgreSQL ${observed.majorVersion}. Omit the consumer version or select that major version.` : '')
    };
  }
  const { database: location } = observed;
  const identity: GcpDatabaseHost = {
    id: owner.id, name, gcpProjectId: ownerContext.gcpProjectId, region: ownerContext.region,
    instanceName: location.instanceName, createdAt: observed.createdAt
  };
  if (saved && !isDeepStrictEqual(saved.identity, identity) || recorded && !isDeepStrictEqual(recorded, identity)) return { blocked: changed };
  const runtime = await openTofuEngine();
  if ('blocked' in runtime) return { blocked: runtime.blocked };
  const owned = await runtime.inspectState({
    backend: gcpEngineBackend, state: ownerContext.state, auth: ownerContext.auth,
    configuration: gcpEngineBackend.buildAuthenticationProbe({ projectId: identity.gcpProjectId }),
    project: raw => {
      type Row = {
        address?: string; mode?: string; type?: string; tainted?: boolean; deposed?: unknown; values?: {
          name?: string; id?: string; project?: string; region?: string; connection_name?: string; instance_type?: string; settings?: Array<{ user_labels?: Record<string, string> }>
        }
      };
      const rows = (raw as { values?: { root_module?: { resources?: Row[] } } }).values?.root_module?.resources?.filter(r => r.address === 'google_sql_database_instance.db');
      const row = rows?.[0], v = row?.values;
      return rows?.length === 1 && row?.mode === 'managed' && row.type === 'google_sql_database_instance' && !row.tainted && !row.deposed
        && v?.project === identity.gcpProjectId && v.region === identity.region && v.name === identity.instanceName && v.id === v.name
        && v.connection_name === observed.database.connectionName && v.instance_type === 'CLOUD_SQL_INSTANCE' && gcpDedicatedDatabaseOwner(v.settings?.[0]?.user_labels, owner.id);
    }
  });
  if (!owned.ok || !owned.present || !owned.value) return { blocked: 'The owner OpenTofu state does not identify this exact Cloud SQL instance. Recover the original state before attaching another environment.' };
  const token = await ownerContext.adapter.engineAccessToken();
  const auth = ownerContext.adapter.engineConnection();
  const credentials = () => JSON.parse(auth.credentials) as Record<string, unknown>;
  const secretId = engineSecretId(name, ENGINE_DATABASE_URL_KEY);
  const rights = await observeDatabaseCredential(token, identity.gcpProjectId, secretId, identity.instanceName, owner.id.toLowerCase());
  const denied = { blocked: `Verify database-only access for both logins and remove PUBLIC access to the application database in ${name} before hosting another environment.` };
  if ('blocked' in rights || !rights.ready || !rights.latestVersion || rights.appAccess !== 'database-only') return denied;
  // Read in the owner's context. The owner credential is never exported, saved, or handed to a child runtime.
  const secret = await readSecretVersionValue(token, identity.gcpProjectId, secretId, rights.latestVersion);
  const login = secret.state === 'present' && parseConnectionUrl(secret.value);
  if (!login || login.login !== rights.login || login.databaseName !== observed.database.databaseName || login.connectionName !== observed.database.connectionName) return denied;
  try {
    await withCloudSqlSession(credentials(), login.connectionName, login.login, login.password, login.databaseName,
      async client => {
        await verifyGcpAppDatabasePermissions(client, login.databaseName);
        // An IAM database user can immediately use any grant to PUBLIC. Check before even proposing its host permissions.
        const publicDatabase = await client.query(`SELECT 1 FROM pg_catalog.pg_database d
          CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(d.datacl,pg_catalog.acldefault('d',d.datdba))) a
          WHERE NOT d.datistemplate AND d.datname NOT IN ('postgres','cloudsqladmin') AND a.grantee=0 AND a.privilege_type='CONNECT' LIMIT 1`);
        if (publicDatabase.rows.length) throw new Error('unrestricted database');
      }, auth.operatorToken);
  } catch { return denied; }

  const scope = verifiedScope ?? await gcpSecretScopeGate(ctx, project, spec, child.environment.name, {
    gcpProjectId: child.gcpProjectId, runtimeServiceAccountEmail: child.runtimeServiceAccountEmail, accessToken: () => child.adapter.engineAccessToken(),
  });
  if ('blocked' in scope && !removing) return { blocked: String(scope.blocked) };
  const accounts = 'identities' in scope ? scope.identities : {};
  const { onDemand, legacySqlWakerRetained } = resolveHostSqlWakerState({ savedOnDemand: saved?.onDemand, removing, services: env.services });
  // The release job borrows one of these services' identities.
  const clientAccounts = [...new Set(Object.keys(env.services).map(key => accounts[key] ?? child.runtimeServiceAccountEmail))].sort();
  const receipt: HostReceipt = {
    identity, consumerProjectId: child.gcpProjectId, runtimeServiceAccountEmail: child.runtimeServiceAccountEmail,
    clientAccounts: removing && saved ? saved.clientAccounts : clientAccounts, onDemand,
  };
  if (saved && !isDeepStrictEqual(receipt, normalizeHostReceipt(saved))) return { blocked: 'The hosted database has a different set of runtime identities or on-demand workers. Keep its recorded identities until the tenant is released.' };
  const accessTarget = {
    projectId: project.id, environmentId: child.environment.id, consumerProjectId: child.gcpProjectId, region: child.region,
    hostEnvironment: identity, runtimeServiceAccountEmail: child.runtimeServiceAccountEmail, clientAccounts: receipt.clientAccounts, onDemand: receipt.onDemand
  };
  const loginTarget = { projectId: project.id, childId: child.environment.id, host: identity, ...(receipt.onDemand && { workerEmail: child.runtimeServiceAccountEmail }) };
  const administrator = hostAdministrator(child.environment.id);
  const engine = boundEngine(ownerContext.auth);
  const ownerCloud = googleSharedDatabaseCloud({ token, credentials, operatorToken: auth.operatorToken });
  const attachment = { identity, administrator, ...(loginTarget.workerEmail && { workerLogin: iamDatabaseUser(loginTarget.workerEmail) }) };
  const cloud = (childCloud: SharedDatabaseCloud): SharedDatabaseCloud => ({
    ...childCloud,
    listServers: async projectId => {
      if (projectId === identity.gcpProjectId) return ownerCloud.listServers(projectId);
      return { state: 'unknown', reason: changed };
    },
    withSession: (target, work) => {
      if (target.connectionName === location.connectionName) return ownerCloud.withSession(target, work);
      throw new Error(changed);
    },
    async setServerLogin(projectId, instanceName, user, password) {
      if (projectId !== identity.gcpProjectId || instanceName !== identity.instanceName || user !== administrator
        || await planHostLogins(loginTarget, token, engine, false) !== undefined) {
        return { success: false, status: 'blocked', message: 'The engine and Cloud SQL must both confirm the exact setup login for this tenant.' };
      }
      const set = await setCloudSqlLoginPassword(token, projectId, instanceName, user, password, true);
      return set === 'done' ? undefined : set;
    },
  });
  return { receipt, loginTarget, accessTarget, engine, ownerToken: token, attachment, cloud, ...(legacySqlWakerRetained ? { legacySqlWakerRetained: true as const } : {}) };
}

export type ResolvedHost = Exclude<Awaited<ReturnType<typeof resolveDatabaseHost>>, undefined | { blocked: string }>;
/** Reconcile host resources separately so failed or interrupted setup/release is reachable even without a tenant database. */
export async function hostPrerequisite(host: ResolvedHost, childToken: string, removing: boolean, hasDatabase: boolean) {
  const { planDatabaseHostAccess } = await import('./gcp-database-host-access.js');
  if (removing && hasDatabase) return;
  const tokens = { hostToken: host.ownerToken, consumerToken: childToken };
  const access = () => planDatabaseHostAccess(host.accessTarget, tokens, removing);
  const logins = () => planHostLogins(host.loginTarget, host.ownerToken, host.engine, removing);
  const loginPlan = await logins();
  if (loginPlan && 'blocked' in loginPlan) return loginPlan;
  if (hasDatabase && loginPlan) return { blocked: 'The setup or worker login disappeared after allocation. Recover its original ownership before resuming the tenant.' };
  if (removing && loginPlan) return loginPlan;
  const accessPlan = await access();
  if (accessPlan && 'blocked' in accessPlan) return accessPlan;
  // Verify existing IAM first. Create the owned SQL users before granting the runtime access to the instance.
  return loginPlan ?? accessPlan;
}

/** A server may have tenants created from a different checkout. Confirm Google's inventory before any owner destruction. */
export async function hostDeletionBlocker(token: string, project: string, instance: string): Promise<string | undefined> {
  const { sqlAdmin } = await import('../adapters/providers/gcp/gcp-data.client.js');
  const prefix = 'instances/' + encodeURIComponent(instance);
  const current = await sqlAdmin(token, project, prefix);
  if (current.status === 404) return;
  const blocked = 'Cloud SQL could not confirm that this server is free of hosted tenants. Its instance was preserved.';
  if (!current.ok) return blocked;
  for (const [suffix, pattern] of [['databases', /^app_[a-z0-9]+_[0-9a-f]{12}$/], ['users', /^hv_tenant_[0-9a-f]{24}$/]] as const) {
    const response = await sqlAdmin(token, project, prefix + '/' + suffix);
    if (!response.ok) return blocked;
    const list = await response.json() as { items?: Array<{ name?: string; instance?: string; project?: string }>; warnings?: unknown[]; nextPageToken?: string };
    if (list.nextPageToken || list.warnings?.length || list.items !== undefined && !Array.isArray(list.items)) return blocked;
    for (const item of list.items ?? []) {
      if (typeof item.name !== 'string' || item.project !== project || item.instance !== instance) return blocked;
      if (pattern.test(item.name)) return 'Cloud SQL still lists a tenant database or its setup login on this instance. Release the tenant and its host permissions before deleting the server.';
    }
  }
}
