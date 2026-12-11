import { unrecordedCloudSqlMajor } from '../../../../domain/spec/database-defaults.js';
import type { EngineResourceMapping } from '../../../../domain/ports/infrastructure-engine.port.js';
import { gcpDedicatedDatabaseOwner } from '../../../../domain/services/gcp-database-location.js';
import type { GcpDatabaseConnection } from './gcp-database-connection.js';

/**
 * A Cloud SQL instance that one environment creates, sizes, protects and
 * deletes in its own OpenTofu configuration. Every Cloud SQL resource,
 * address, cost attribute and adoption rule for that case lives here. The
 * workload generator (`gcp-engine.backend.ts`) places what this returns and
 * hands workloads only a `GcpDatabaseConnection`.
 */
export interface GcpCloudSqlInput {
  /** Physical instance name; unique per project for a week after deletion, so Hypervibe picks and records it. */
  instanceName: string;
  databaseName: string;
  tier?: string;
  /** Old declarations left these unset. Retain what the bound instance actually uses. */
  preserveTier?: boolean;
  preserveProtection?: boolean;
  /** Refuse deletion, both in the engine and on Google's side, until turned off in a reviewed change. */
  deletionProtection?: boolean;
  /** Creation-only backup/PITR defaults; ordinary plans preserve existing native policy. */
  retainedBackups?: number;
  transactionLogDays?: number;
  /** Keep native automated backups enabled on this instance, including after creation. */
  automatedBackups?: true;
  /** The engine owns a separate setup login for this scoped installation. */
  setupLogin?: boolean;
  /** Exact native flags with IAM authentication enabled for workers that query the host. */
  workerQueryFlags?: Array<{ name: string; value: string }>;
  /** PostgreSQL major version (default 16). */
  majorVersion?: number;
  /** Zonal uses one zone; regional provisions a synchronous standby in a second zone. */
  availability?: 'zonal' | 'regional';
  /** Asynchronous Cloud SQL read replicas (same-region or cross-region). */
  replicas?: Array<{ name: string; region?: string; tier?: string }>;
  /**
   * Wire services to the database (socket volume + CLOUD_SQL_CONNECTION_NAME).
   * False until Hypervibe's credential exists, so a first deployment never
   * points services at a database they cannot log in to.
   */
  wireServices: boolean;
}

export const GCP_DATABASE_SETUP_ADDRESS = 'google_sql_user.app_setup';
export const GCP_DATABASE_SETUP_LOGIN = 'hv_app_setup';

export const DATABASE_ENGINE_ADDRESSES = ['google_sql_database_instance.db', 'google_sql_database.app', 'google_sql_user.worker_waker'] as const;

// All writable siblings of `enabled` in the pinned google 8.9.0 backup block. `backup_tier` is computed.
const backupBlock = 'settings[0].backup_configuration';
const preserveBackupSettings = [
  'binary_log_enabled', 'start_time', 'location', 'point_in_time_recovery_enabled', 'transaction_log_retention_days', 'backup_retention_settings',
].map(field => `${backupBlock}[0].${field}`);

/** The Cloud SQL IAM database user for a service account email. */
export function iamDatabaseUser(serviceAccountEmail: string): string {
  return serviceAccountEmail.replace(/\.gserviceaccount\.com$/, '');
}

/** What workloads see of an environment's own database: references into the same configuration. */
export function dedicatedDatabaseConnection(projectId: string, database: GcpCloudSqlInput | undefined): GcpDatabaseConnection | undefined {
  if (!database) return undefined;
  return {
    connectionName: '${google_sql_database_instance.db.connection_name}',
    wireServices: database.wireServices === true,
    workerQuery: { projectId, instanceName: database.instanceName, databaseName: database.databaseName },
  };
}

export function dedicatedDatabase(params: {
  projectId: string;
  region: string;
  environmentId?: string;
  database?: GcpCloudSqlInput;
  adoptInstance?: string;
  /** A database this environment previously created that is no longer desired. */
  retired?: boolean | 'with-setup-login';
  /** Read replicas previously provisioned in engine state that are being removed. */
  retiredReplicas?: string[];
  /** Set when an on-demand worker counts pending work: the runtime identity that gets a read-only login ('' when unknown). */
  workerLoginEmail?: string;
}): { resource: Record<string, Record<string, unknown>>; mappings: Record<string, EngineResourceMapping>; outputs: Record<string, unknown> } {
  const onDemand = params.workerLoginEmail !== undefined;
  const sql: Record<string, Record<string, unknown>> = {};
  const automatedBackups = params.database?.automatedBackups === true;
  const explicitAvailability = params.database?.availability;
  // The public import action confirms ownership only. No setting may change on that same import.
  const adoptOnly = automatedBackups && params.adoptInstance === params.database?.instanceName;
  const databaseMapping: EngineResourceMapping = { actionId: 'database:postgres', kind: 'database', name: 'postgres', dataBearing: true, billable: true,
    costAttributes: ['settings.*.tier', 'settings.*.disk_size', 'settings.*.disk_type', 'settings.*.availability_type', 'settings.*.edition',
      ...(automatedBackups ? ['settings.*.backup_configuration.*.enabled'] : [])] };
  if (params.database) {
    if (!/^[a-z][a-z0-9-]{0,96}[a-z0-9]$/.test(params.database.instanceName)) throw new Error('Cloud SQL instance name is invalid.');
    if (!/^[a-z][a-z0-9_]{0,62}$/.test(params.database.databaseName)) throw new Error('Database name is invalid.');
    sql.google_sql_database_instance = { db: {
      name: params.database.instanceName,
      project: params.projectId,
      region: params.region,
      database_version: `POSTGRES_${params.database.majorVersion ?? unrecordedCloudSqlMajor}`,
      // Hypervibe's confirmation gate always governs deletion. A protected database also refuses
      // deletion here and in the Google console until protection is turned off in its own change.
      deletion_protection: params.database.deletionProtection === true,
      lifecycle: [{
        // An opted-in environment owns only the on/off switch. Keep the existing policy on updates and adoption,
        // including location, final backups, backups retained after deletion and the edition supporting longer PITR.
        ignore_changes: adoptOnly ? 'all' : [...(params.database.preserveTier ? ['settings[0].tier'] : []),
          ...(params.database.preserveProtection ? ['deletion_protection', 'settings[0].deletion_protection_enabled'] : []),
          ...(automatedBackups ? [...preserveBackupSettings, 'settings[0].retain_backups_on_delete',
          'settings[0].final_backup_config', ...(explicitAvailability === undefined ? ['settings[0].availability_type'] : [])] : [backupBlock]), 'settings[0].edition'],
        // Enterprise-only defaults cannot resize a retained Plus instance.
        // Evaluate the effective plan values, after ignore_changes preserves its
        // edition, instead of hiding all tier drift (which would disable sizing).
        // https://cloud.google.com/sql/docs/postgres/machine-series-overview
        postcondition: [{
          condition: '${self.settings[0].edition != "ENTERPRISE_PLUS" || !(startswith(self.settings[0].tier, "db-custom-") || contains(["db-f1-micro", "db-g1-small"], self.settings[0].tier))}',
          error_message: 'This database uses Cloud SQL Enterprise Plus, but the requested size is only available on Enterprise. Hypervibe cannot apply this size change while preserving the database recovery settings.',
        }],
      }],
      settings: [{
        deletion_protection_enabled: params.database.deletionProtection === true,
        // Shared-core tiers require the Enterprise edition.
        edition: 'ENTERPRISE',
        tier: params.database.tier ?? 'db-f1-micro',
        availability_type: explicitAvailability === 'regional' ? 'REGIONAL' : 'ZONAL',
        ip_configuration: [{ ipv4_enabled: true }],
        // On-demand workers count pending work through the Data API as an IAM database user.
        ...(onDemand || params.database.workerQueryFlags ? {
          data_api_access: 'ALLOW_DATA_API',
          database_flags: params.database.workerQueryFlags ?? [{ name: 'cloudsql.iam_authentication', value: 'on' }],
        } : {}),
        backup_configuration: [{
          enabled: true, point_in_time_recovery_enabled: true,
          ...(params.database.transactionLogDays ? { transaction_log_retention_days: params.database.transactionLogDays } : {}),
          ...(params.database.retainedBackups ? { backup_retention_settings: [{ retained_backups: params.database.retainedBackups, retention_unit: 'COUNT' }] } : {}),
        }],
        user_labels: { 'managed-by': 'hypervibe', ...(params.environmentId ? { 'hv-environment': params.environmentId.toLowerCase() } : {}) },
      }],
    } };
    sql.google_sql_database = { app: {
      name: params.database.databaseName,
      project: params.projectId,
      instance: '${google_sql_database_instance.db.name}',
      // Deleting the instance removes its databases; dropping one first fails while connections exist.
      deletion_policy: 'ABANDON',
    } };
    if (params.database.setupLogin) {
      sql.google_sql_user = { app_setup: {
        name: GCP_DATABASE_SETUP_LOGIN, project: params.projectId, instance: params.database.instanceName,
        type: 'BUILT_IN', depends_on: ['google_sql_database_instance.db'],
        // OpenTofu's uuid() draws 16 bytes from crypto/rand at apply. The write-only field never enters state.
        // Keep this version constant: later control-plane operations supply and discard their own passwords.
        password_wo: 'Hv4!${uuid()}', password_wo_version: 1,
        // This user administers the non-login owner. Removing the instance removes both together.
        deletion_policy: 'ABANDON',
      } };
    }
    if (onDemand) {
      if (!params.workerLoginEmail) throw new Error('On-demand workers require the runtime identity.');
      sql.google_sql_user = { ...sql.google_sql_user, worker_waker: {
        name: iamDatabaseUser(params.workerLoginEmail),
        project: params.projectId,
        instance: '${google_sql_database_instance.db.name}',
        type: 'CLOUD_IAM_SERVICE_ACCOUNT',
        // Google cannot delete a PostgreSQL login that holds grants, and this one is granted read access.
        // It is left in place when it leaves the plan and goes with the instance when the database is removed.
        deletion_policy: 'ABANDON',
      } };
    }
  }
  const mappings: Record<string, EngineResourceMapping> = {};
  const outputs: Record<string, unknown> = {};
  if (params.database || params.retired) {
    for (const address of DATABASE_ENGINE_ADDRESSES) mappings[address] = databaseMapping;
  }
  if (params.database?.setupLogin || params.retired === 'with-setup-login') mappings[GCP_DATABASE_SETUP_ADDRESS] = databaseMapping;
  const replicaMapping = (name: string, retiring = false): EngineResourceMapping => ({
    actionId: `database:replica:${name}`,
    kind: 'database',
    name: `postgres replica ${name}`,
    dataBearing: false,
    billable: true,
    ...(retiring ? { requiresConfirm: true } : {}),
    costAttributes: ['settings.*.tier', 'region'],
  });
  if (params.database?.replicas?.length) {
    const instances = sql.google_sql_database_instance as Record<string, Record<string, unknown>>;
    for (const replica of params.database.replicas) {
      if (!/^[a-z][a-z0-9-]{0,30}$/.test(replica.name)) throw new Error(`Cloud SQL replica name "${replica.name}" is invalid.`);
      const replicaRegion = replica.region ?? params.region;
      if (!/^[a-z]+-[a-z]+[0-9]$/.test(replicaRegion)) throw new Error(`Cloud SQL replica "${replica.name}" region "${replicaRegion}" is invalid.`);
      const replicaTier = replica.tier ?? params.database.tier ?? 'db-f1-micro';
      if (!/^(db-f1-micro|db-g1-small|db-(?:perf-)?(?:custom|n1-standard|n1-highmem|c4a?-[a-z]+)-[a-z0-9-]+)$/.test(replicaTier)) {
        throw new Error(`Cloud SQL replica "${replica.name}" tier "${replicaTier}" is invalid.`);
      }
      const key = `replica_${replica.name.replace(/-/g, '_')}`;
      const replicaInstanceName = `${params.database.instanceName}-${replica.name}`.slice(0, 98).replace(/-+$/, '');
      instances[key] = {
        name: replicaInstanceName,
        project: params.projectId,
        region: replicaRegion,
        master_instance_name: '${google_sql_database_instance.db.name}',
        database_version: `POSTGRES_${params.database.majorVersion ?? unrecordedCloudSqlMajor}`,
        deletion_protection: false,
        lifecycle: [{ ignore_changes: ['settings[0].edition'] }],
        settings: [{
          edition: 'ENTERPRISE',
          tier: replicaTier,
          availability_type: 'ZONAL',
          ip_configuration: [{ ipv4_enabled: true }],
          user_labels: { 'managed-by': 'hypervibe', ...(params.environmentId ? { 'hv-environment': params.environmentId.toLowerCase() } : {}) },
        }],
      };
      mappings[`google_sql_database_instance.${key}`] = replicaMapping(replica.name);
      outputs[`${key}_connection_name`] = { value: `\${google_sql_database_instance.${key}.connection_name}` };
    }
  }
  for (const retiredName of params.retiredReplicas ?? []) {
    if (!/^[a-z][a-z0-9-]{0,30}$/.test(retiredName)) continue;
    const address = `google_sql_database_instance.replica_${retiredName.replace(/-/g, '_')}`;
    if (!(address in mappings)) mappings[address] = replicaMapping(retiredName, true);
  }
  return { resource: sql, mappings, outputs };
}

/** Takes over an instance Hypervibe itself attempted to create that engine state does not track yet. */
export function dedicatedDatabaseImports(projectId: string, database: GcpCloudSqlInput | undefined, adoptInstance: string | undefined): Record<string, string> {
  if (!adoptInstance) return {};
  if (adoptInstance !== database?.instanceName) throw new Error('Only the desired database instance can be adopted.');
  return { 'google_sql_database_instance.db': `projects/${projectId}/instances/${adoptInstance}` };
}

interface PlannedInstance {
  id?: string; name?: string; project?: string; region?: string; database_version?: string; instance_type?: string; connection_name?: string;
  settings?: Array<{ user_labels?: Record<string, string>; backup_configuration?: Array<{ enabled?: boolean; backup_tier?: string }> }>;
}

/** Read refreshed provider values before saving the plan. Google Backup and DR owns enhanced schedules. */
export function reviewDedicatedBackupPlan(shown: unknown, instanceName: string, scope: { projectId: string; region: string; environmentId: string }): { blocked: string } | { instance: 'create' | 'adopt' | 'existing' } {
  type Row = { address?: string; deposed?: unknown; change?: { before?: PlannedInstance | null; after?: PlannedInstance | null; actions?: string[]; importing?: { id?: string } } };
  const rows = (shown as { resource_changes?: Row[] } | null)?.resource_changes;
  const instances = Array.isArray(rows) ? rows.filter(row => row.address === 'google_sql_database_instance.db' && !row.deposed) : [];
  const change = instances.length === 1 ? instances[0]?.change : undefined;
  const id = `projects/${scope.projectId}/instances/${instanceName}`;
  const matchesScope = (instance?: PlannedInstance | null) => {
    return instance?.name === instanceName && instance.project === scope.projectId && instance.region === scope.region
      && /^POSTGRES_\d+$/.test(instance.database_version ?? '') && gcpDedicatedDatabaseOwner(instance.settings?.[0]?.user_labels, scope.environmentId);
  };
  // The pinned provider uses the name alone as its refreshed state ID. Google's connection name independently supplies project and region.
  if (!change?.after || !matchesScope(change.after) || (change.before !== null && (!matchesScope(change.before)
    || change.before?.id !== instanceName || change.before.instance_type !== 'CLOUD_SQL_INSTANCE'
    || change.before.connection_name !== `${scope.projectId}:${scope.region}:${instanceName}`))) {
    return { blocked: 'Hypervibe could not verify ownership of the dedicated Cloud SQL instance in this environment, project and region. Check its binding and labels before planning automated backups.' };
  }
  if (change.before && change.before.settings?.[0]?.backup_configuration?.[0]?.backup_tier !== 'STANDARD') {
    return { blocked: `Hypervibe could not confirm the standard backup tier on Cloud SQL instance ${instanceName}. Check its backup policy. Enhanced schedules are managed separately by Google Cloud Backup and DR.` };
  }
  if (change.importing) {
    if (!change.before || change.importing.id !== id || change.actions?.length !== 1 || change.actions[0] !== 'no-op') {
      return { blocked: 'The plan would change an existing Cloud SQL instance during adoption. Adopting it and enabling automated backups need separate reviewed plans.' };
    }
    return { instance: 'adopt' };
  }
  if (change.before === null && (change.actions?.length !== 1 || change.actions[0] !== 'create')) {
    return { blocked: 'Hypervibe could not verify creation of the Cloud SQL instance in this backup plan. Run hv_plan again.' };
  }
  if (change.after.settings?.[0]?.backup_configuration?.[0]?.enabled !== true) {
    return { blocked: `The provider's plan did not confirm that automated backups would be enabled on Cloud SQL instance ${instanceName}. Check the instance's backup policy and run hv_plan again.` };
  }
  return { instance: change.before === null ? 'create' : 'existing' };
}

interface SetupScope { projectId: string; instanceName: string }

function matchesSetupScope(value: unknown, scope: SetupScope): boolean {
  const user = value as Record<string, unknown> | null;
  return user?.name === GCP_DATABASE_SETUP_LOGIN && user.project === scope.projectId && user.instance === scope.instanceName
    // google 8.9.0 suppresses the BUILT_IN default, representing it as an explicit null in a fresh plan.
    && (user.type === 'BUILT_IN' || user.type === '' || user.type === null) && (user.host === undefined || user.host === '' || user.host === null);
}

/** The pinned Google provider refreshes PostgreSQL user IDs as name//instance (PostgreSQL users have no host). */
export function matchesDedicatedSetupLogin(value: unknown, scope: SetupScope): boolean {
  return matchesSetupScope(value, scope)
    && (value as Record<string, unknown>).id === GCP_DATABASE_SETUP_LOGIN + '//' + scope.instanceName;
}

/** The exact native login may be newly created or retained. Importing, replacing or updating it is outside this authorization. */
export function reviewDedicatedSetupLogin(shown: unknown, scope: SetupScope): 'create' | 'present' | undefined {
  type Row = { address?: string; mode?: string; type?: string; tainted?: boolean; deposed?: unknown; change?: { before?: unknown; after?: unknown; after_unknown?: { type?: boolean }; actions?: string[]; importing?: unknown } };
  const rows = (shown as { resource_changes?: Row[] } | null)?.resource_changes;
  if (!Array.isArray(rows)) return undefined;
  const found = rows.filter(row => row.address === GCP_DATABASE_SETUP_ADDRESS);
  if (found.length !== 1 || found[0]?.deposed || found[0]?.tainted || found[0]?.mode !== 'managed' || found[0]?.type !== 'google_sql_user') return undefined;
  const change = found[0]?.change;
  if (!change || change.importing || change.after_unknown?.type || change.actions?.length !== 1 || !matchesSetupScope(change.after, scope)) return undefined;
  if (change.actions[0] === 'create' && change.before === null) return 'create';
  if (change.actions[0] === 'no-op' && matchesDedicatedSetupLogin(change.before, scope) && matchesDedicatedSetupLogin(change.after, scope)) return 'present';
  return undefined;
}

/** The Cloud SQL instance which will host a privileged setup login must also belong to the reviewed environment. */
export function reviewDedicatedSetupInstance(shown: unknown, scope: SetupScope & { region: string; environmentId: string }): 'create' | 'present' | undefined {
  type Row = { address?: string; mode?: string; type?: string; deposed?: unknown; tainted?: boolean; change?: {
    actions?: string[]; before?: PlannedInstance | null; after?: PlannedInstance | null; importing?: { id?: string };
  } };
  const rows = (shown as { resource_changes?: Row[] } | null)?.resource_changes;
  if (!Array.isArray(rows)) return undefined;
  const found = rows.filter(row => row.address === 'google_sql_database_instance.db');
  if (found.length !== 1 || found[0]?.mode !== 'managed' || found[0]?.type !== 'google_sql_database_instance' || found[0]?.deposed || found[0]?.tainted) return undefined;
  const change = found[0].change;
  const scoped = (value?: PlannedInstance | null) => value?.name === scope.instanceName && value.project === scope.projectId && value.region === scope.region
    && /^POSTGRES_\d+$/.test(value.database_version ?? '') && gcpDedicatedDatabaseOwner(value.settings?.[0]?.user_labels, scope.environmentId);
  if (!change || change.actions?.length !== 1 || !scoped(change.after)) return undefined;
  if (change.actions[0] === 'create') return change.before === null && !change.importing ? 'create' : undefined;
  const native = (value?: PlannedInstance | null) => scoped(value) && value?.id === scope.instanceName && value.instance_type === 'CLOUD_SQL_INSTANCE'
    && value.connection_name === [scope.projectId, scope.region, scope.instanceName].join(':');
  if (!native(change.before) || !native(change.after)) return undefined;
  if (change.importing && (change.actions[0] !== 'no-op' || change.importing.id !== 'projects/' + scope.projectId + '/instances/' + scope.instanceName)) return undefined;
  return change.actions[0] === 'no-op' || change.actions[0] === 'update' ? 'present' : undefined;
}
