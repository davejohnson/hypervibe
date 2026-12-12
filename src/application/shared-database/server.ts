import type { GcpDatabaseHost } from '../gcp-database-location.js';
import crypto from 'node:crypto';
import { changedPaths } from '../../adapters/engine/opentofu/plan-mapping.js';
import { unrecordedCloudSqlMajor } from '../../domain/spec/database-defaults.js';
import type { EngineConfiguration, EngineStateIdentity } from '../../domain/ports/infrastructure-engine.port.js';
import { GCP_SHARED_DATABASE_LABEL as SHARED_SERVER_LABEL } from '../../domain/services/gcp-database-location.js';
import { gcpSmallestDatabaseSize } from '../gcp-database-shape.js';
import type { SeenServer } from './ports.js';

/**
 * The app's shared database server: one Cloud SQL instance per Hypervibe
 * project, Google project and region. It outlives any one environment, so it
 * never lives in an environment's saved state: it has its own, in the
 * project-shared partition. No environment's configuration names it.
 */
export interface SharedServerScope {
  /** Hypervibe project id. */
  projectId: string;
  gcpProjectId: string;
  region: string;
  host?: GcpDatabaseHost;
  administrator?: string;
  workerLogin?: string;
}

export { SHARED_SERVER_LABEL };
/** PostgreSQL 16 lets only the role that created a role manage it, so this never changes. */
export const ADMINISTRATOR_LOGIN = 'hv_admin';
/** Every administrator session uses this database: the tenant module's lock is per database. */
export const MAINTENANCE_DATABASE = 'postgres';
const SERVER_ADDRESS = 'google_sql_database_instance.shared';
/** Daily backups and days of point-in-time recovery a new server starts with: what a dedicated production database gets. */
const RETAINED_BACKUPS = 14;
const TRANSACTION_LOG_DAYS = 7;

const label = (value: string) => value.toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 63);

export function sharedServerLabels(scope: SharedServerScope): Record<string, string> {
  return { 'managed-by': 'hypervibe', [SHARED_SERVER_LABEL]: label(scope.projectId) };
}

export function sharedServerState(scope: SharedServerScope): EngineStateIdentity {
  return { provider: 'gcp', projectId: scope.projectId, environmentId: `shared_database_${scope.gcpProjectId}_${scope.region}`, partition: 'project-shared' };
}

/** Google holds a deleted instance's name back for days, so each new server gets a fresh one. */
export function newSharedServerName(projectName: string): string {
  const slug = projectName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'app';
  return `hv-${slug}-shared-${crypto.randomBytes(3).toString('hex')}`;
}

export type FoundServer = { state: 'absent' } | { state: 'present'; server: SeenServer } | { state: 'unclear'; reason: string };

/** Only the project-shared server has the two-step removal that leaves an empty, unprotected instance. */
export function allocationProtectionProblem(server: SeenServer, scope: SharedServerScope): string | undefined {
  if (scope.host || server.deletionProtection === true) return;
  if (server.deletionProtection === false) {
    return `Deletion protection is off on the app's shared database server (${server.instanceName}). Run hv_plan again to review turning protection on and adding the database together.`;
  }
  return `Google did not report whether deletion protection is enabled on the app's shared database server (${server.instanceName}). Hypervibe must confirm protection before creating a database. Run hv_plan again.`;
}

/**
 * Google's own list is the register of shared servers: the one carrying this
 * app's label in this region. A name alone proves nothing.
 */
export function findSharedServer(servers: SeenServer[], scope: SharedServerScope): FoundServer {
  if (scope.host) {
    const host = scope.host;
    const matches = servers.filter(server => server.instanceName === host.instanceName && server.region === scope.region
      && server.nativeConnectionName === [host.gcpProjectId, host.region, host.instanceName].join(':') && server.createdAt === host.createdAt
      && server.labels['managed-by'] === 'hypervibe' && server.labels['hv-environment'] === host.id.toLowerCase()
      && !Object.hasOwn(server.labels, SHARED_SERVER_LABEL) && Number(server.majorVersion) >= 15 && server.runnable);
    return matches.length === 1 ? { state: 'present', server: matches[0]! }
      : { state: 'unclear', reason: `Google could not confirm the recorded instance and its owner in ${host.name}. Check its Cloud SQL binding before planning changes.` };
  }
  const wanted = sharedServerLabels(scope);
  const ours = servers.filter((server) => server.region === scope.region && server.labels['managed-by'] === 'hypervibe' && server.labels[SHARED_SERVER_LABEL] === wanted[SHARED_SERVER_LABEL]);
  if (ours.length > 1) return { state: 'unclear', reason: `More than one shared database server for this app exists in ${scope.region} (${ours.map((server) => server.instanceName).sort().join(', ')}). Hypervibe will not choose between them.` };
  if (ours[0] && Object.hasOwn(ours[0].labels, 'hv-environment')) {
    return { state: 'unclear', reason: `Hypervibe could not confirm the owner of ${ours[0].instanceName}. Google labels it for both this app and an individual environment.` };
  }
  return ours[0] ? { state: 'present', server: ours[0] } : { state: 'absent' };
}

/**
 * The server, and nothing else: no login, password or database is ever in this
 * configuration. Same network posture as an environment's own instance;
 * deletion protection is on because other environments' data may be on it.
 *
 * `adopt` takes over a server Hypervibe itself began creating that saved state
 * does not track: OpenTofu reads the import from its own file.
 */
export function sharedServerConfiguration(params: { scope: SharedServerScope; instanceName: string; adopt?: boolean;
  /** The version chosen for a new server, the one Google reports for an existing server, or the one an upgrade moves it to. */
  majorVersion?: number;
  /** False only while an empty server is being removed. */
  protect?: boolean }): EngineConfiguration {
  const { scope, instanceName } = params;
  if (!/^[a-z][a-z0-9-]{0,96}[a-z0-9]$/.test(instanceName)) throw new Error('The shared database server name is invalid.');
  const imports = params.adopt ? { [SERVER_ADDRESS]: `projects/${scope.gcpProjectId}/instances/${instanceName}` } : undefined;
  return {
    files: {
      'shared-database.tf.json': {
        resource: {
          google_sql_database_instance: { shared: {
            name: instanceName, project: scope.gcpProjectId, region: scope.region,
            database_version: `POSTGRES_${params.majorVersion ?? unrecordedCloudSqlMajor}`,
            deletion_protection: params.protect !== false,
            // Backup policy and edition are preserved once set, as for an environment's own instance. So is connector
            // enforcement: the reviewed protect, upgrade and removal steps on an existing server change nothing else.
            lifecycle: [{ ignore_changes: ['settings[0].backup_configuration', 'settings[0].edition', 'settings[0].connector_enforcement'] }],
            settings: [{
              deletion_protection_enabled: params.protect !== false,
              edition: 'ENTERPRISE',
              tier: gcpSmallestDatabaseSize().tier,
              availability_type: 'ZONAL',
              ip_configuration: [{ ipv4_enabled: true }],
              // As for an environment's own instance: the public address accepts Google's connector and nothing else.
              // Set when the server is created; see ignore_changes above for one that already exists.
              connector_enforcement: 'REQUIRED',
              backup_configuration: [{ enabled: true, point_in_time_recovery_enabled: true, transaction_log_retention_days: TRANSACTION_LOG_DAYS,
                backup_retention_settings: [{ retained_backups: RETAINED_BACKUPS, retention_unit: 'COUNT' }] }],
              user_labels: sharedServerLabels(scope),
            }],
          } },
        },
      },
      ...(imports ? { 'imports.tf.json': { import: Object.entries(imports).map(([to, id]) => ({ to, id })) } } : {}),
    },
    resources: {
      [SERVER_ADDRESS]: { actionId: SERVER_ENGINE_ACTION, kind: 'database', name: instanceName, dataBearing: true, billable: true,
        costAttributes: ['settings.*.tier', 'settings.*.disk_size', 'settings.*.disk_type', 'settings.*.availability_type', 'settings.*.edition'] },
    },
    ...(imports ? { imports } : {}),
  };
}

export const SERVER_ENGINE_ACTION = 'shared-database-server:instance';

/** The server's price, said once for the whole app. The figure is the same approximate list price quoted for the smallest dedicated database. */
export function sharedServerCost(): string {
  const size = gcpSmallestDatabaseSize();
  return `${size.label}, about US$${size.monthlyUsd} a month plus storage, charged once however many of the app's environments use it`;
}

export function sharedServerProtection(): string {
  return `It starts with ${RETAINED_BACKUPS} daily backups and ${TRANSACTION_LOG_DAYS} days of point-in-time recovery, and deletion protection is on.`;
}

/** What Google itself recomputes when the version changes; none of it is a setting Hypervibe chose. */
const UPGRADE_PATHS = new Set<string>(['database_version', 'settings.0.version', 'maintenance_version', 'available_maintenance_versions', 'upgradable_database_versions']);

export type ServerOperation = 'create' | 'update' | 'protect' | 'delete' | 'upgrade';

/**
 * Checks the engine's own plan: it changes the shared server and nothing else, does exactly `operation` to it, and the
 * server it names (in its saved state for an update or delete, in the configuration for a create) is `instanceName`,
 * the one found by its label in Google's list. A plan that only takes the server over counts as an update.
 */
export function serverPlanReview(operation: ServerOperation, instanceName: string, scope: SharedServerScope, upgradeTo?: number): (shownPlan: unknown) => boolean {
  return (shownPlan) => {
    const rows = (shownPlan as { resource_changes?: unknown } | null)?.resource_changes;
    if (!Array.isArray(rows)) return false;
    type Instance = { name?: unknown; project?: unknown; region?: unknown; database_version?: unknown; deletion_protection?: boolean; settings?: Array<{ deletion_protection_enabled?: boolean }> };
    type Change = { actions?: unknown; before?: Instance | null; after?: Instance | null; importing?: unknown; after_unknown?: unknown };
    const changing = (rows as Array<{ address?: unknown; change?: Change }>).filter((row) => {
      const actions = row.change?.actions;
      return !(Array.isArray(actions) && actions.length === 1 && (actions[0] === 'no-op' || actions[0] === 'read')) || Boolean(row.change?.importing);
    });
    if (changing.length !== 1 || changing[0]!.address !== SERVER_ADDRESS) return false;
    const change = changing[0]!.change!;
    const actions = Array.isArray(change.actions) ? change.actions.join(',') : '';
    const takeover = Boolean(change.importing) && (actions === 'no-op' || actions === 'update');
    if (operation === 'protect') {
      return actions === 'update' && !change.importing && change.before?.name === instanceName && change.after?.name === instanceName
        && change.after.project === scope.gcpProjectId && change.after.region === scope.region
        && change.after.deletion_protection === true && change.after.settings?.length === 1 && change.after.settings[0]?.deletion_protection_enabled === true
        // The provider computes settings.version when it updates the instance.
        && changedPaths(change.after, change.after, change.after_unknown).every(path => path.join('.') === 'settings.0.version')
        && changedPaths(change.before, change.after, undefined).every(path =>
          ['deletion_protection', 'settings.0.deletion_protection_enabled', 'settings.0.version'].includes(path.join('.')));
    }
    if (operation === 'upgrade') {
      // In place only: a replacement would be a new, empty server. Nothing but the version may differ.
      const major = (side: Instance | null | undefined) => Number(/^POSTGRES_(\d+)$/.exec(String(side?.database_version))?.[1]);
      return actions === 'update' && !change.importing && change.before?.name === instanceName && change.after?.name === instanceName
        && change.after.project === scope.gcpProjectId && change.after.region === scope.region
        && change.after.deletion_protection === true && change.after.settings?.length === 1 && change.after.settings[0]?.deletion_protection_enabled === true
        && upgradeTo !== undefined && major(change.after) === upgradeTo && major(change.before) < upgradeTo
        // Unknown-after-apply values count as changes too, so nothing unreviewed rides along.
        && changedPaths(change.before, change.after, change.after_unknown).every(path => UPGRADE_PATHS.has(path.join('.')) || UPGRADE_PATHS.has(String(path[0])) && path[0] !== 'settings');
    }
    if (!(actions === operation || (operation === 'update' && takeover))) return false;
    const named = (side: { name?: unknown } | null | undefined) => side?.name === instanceName;
    // Only the upgrade may change the version; no other change to an existing server carries one along.
    if (operation === 'update' && change.before?.database_version !== undefined && change.before.database_version !== change.after?.database_version) return false;
    return operation === 'create' ? named(change.after) && change.before == null
      : operation === 'delete' ? named(change.before) && change.after == null
        : named(change.before) && named(change.after);
  };
}
