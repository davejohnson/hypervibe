import { describe, expect, it } from 'vitest';
import { reviewHostWorkerSettings, workerSettingsFields } from '../gcp-database-worker-settings.js';

const scope = { projectId: 'owner-project', region: 'us-central1', instanceName: 'owned-instance', environmentId: 'owner-id' };
const retained = { name: 'log_connections', value: 'on' };
const desired = [{ name: 'cloudsql.iam_authentication', value: 'on' }, retained];
function ownerPlan() {
  const settings = {
    user_labels: { 'managed-by': 'hypervibe', 'hv-environment': scope.environmentId }, tier: 'db-custom-1-3840',
    backup_configuration: [{ enabled: true }], database_flags: [retained], data_api_access: 'DISALLOW_DATA_API',
  };
  const before = {
    project: scope.projectId, region: scope.region, name: scope.instanceName, database_version: 'POSTGRES_16',
    id: scope.instanceName, instance_type: 'CLOUD_SQL_INSTANCE', connection_name: [scope.projectId, scope.region, scope.instanceName].join(':'),
    settings: [settings],
  };
  const after = { ...before, settings: [{ ...structuredClone(settings), database_flags: desired, data_api_access: 'ALLOW_DATA_API' }] };
  const change = { actions: ['update'], before, after, after_unknown: {} as Record<string, unknown> };
  return { resource_changes: [{ address: 'google_sql_database_instance.db', type: 'google_sql_database_instance', mode: 'managed', change }] };
}

describe('approval for on-demand queries on an existing Cloud SQL host', () => {
  it('accepts enabling the Data API and IAM authentication while retaining an unrelated log flag', () => {
    expect(reviewHostWorkerSettings(ownerPlan(), scope, desired)).toBe(true);
  });
  it('refuses size, backups, PostgreSQL version and unknown settings hidden in the same in-place update', () => {
    const size = ownerPlan();
    size.resource_changes[0]!.change.after.settings[0]!.tier = 'db-custom-8-30720';
    expect(reviewHostWorkerSettings(size, scope, desired)).toBe(false);
    const backup = ownerPlan();
    backup.resource_changes[0]!.change.after.settings[0]!.backup_configuration[0]!.enabled = false;
    expect(reviewHostWorkerSettings(backup, scope, desired)).toBe(false);
    const major = ownerPlan();
    major.resource_changes[0]!.change.after.database_version = 'POSTGRES_17';
    expect(reviewHostWorkerSettings(major, scope, desired)).toBe(false);
    const concurrentFlag = ownerPlan();
    concurrentFlag.resource_changes[0]!.change.before.settings[0]!.database_flags = [retained, { name: 'log_disconnections', value: 'on' }];
    expect(reviewHostWorkerSettings(concurrentFlag, scope, desired)).toBe(false);
    const unknown = ownerPlan();
    unknown.resource_changes[0]!.change.after_unknown = { settings: [{ tier: true }] };
    expect(reviewHostWorkerSettings(unknown, scope, desired)).toBe(false);
  });
  it('lets a host created before connector enforcement gain it in the same update, and refuses turning it off', () => {
    const upgrade = ownerPlan() as any;
    upgrade.resource_changes[0].change.before.settings[0].connector_enforcement = 'NOT_REQUIRED';
    upgrade.resource_changes[0].change.after.settings[0].connector_enforcement = 'REQUIRED';
    expect(reviewHostWorkerSettings(upgrade, scope, desired)).toBe(true);
    const loosened = ownerPlan() as any;
    loosened.resource_changes[0].change.before.settings[0].connector_enforcement = 'REQUIRED';
    loosened.resource_changes[0].change.after.settings[0].connector_enforcement = 'NOT_REQUIRED';
    expect(reviewHostWorkerSettings(loosened, scope, desired)).toBe(false);
  });
  it('reads the translated plan of that older host as worker settings plus the tightening, and still sees an unrelated change', () => {
    const worker = ['google_sql_database_instance.settings.0.data_api_access', 'google_sql_database_instance.settings.0.database_flags.0.value'];
    // The translator names the setting twice: as a changed field and as an access change on the resource.
    const enforcement = ['google_sql_database_instance.settings.0.connector_enforcement', 'google_sql_database_instance.db.settings.0.connector_enforcement'];
    expect(workerSettingsFields(worker)).toEqual({ unrelated: false, refusesDirectConnections: false });
    expect(workerSettingsFields([...worker, ...enforcement])).toEqual({ unrelated: false, refusesDirectConnections: true });
    expect(workerSettingsFields([...worker, 'google_sql_database_instance.settings.0.tier']).unrelated).toBe(true);
    expect(workerSettingsFields([...worker, 'google_sql_database_instance.db.settings.0.ip_configuration.0.ipv4_enabled']).unrelated).toBe(true);
  });
});
