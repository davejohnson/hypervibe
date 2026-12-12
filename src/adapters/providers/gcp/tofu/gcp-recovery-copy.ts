import type { EngineConfiguration } from '../../../../domain/ports/infrastructure-engine.port.js';
import { addRecoveryCopy, type DatabaseRecoverySource } from '../../database-restore-copy.js';

export interface GoogleRecoverySource extends DatabaseRecoverySource {
  owner: { tag: 'hv-shared-database' | 'hv-environment'; value: string };
}

export function addGoogleRecoveryCopy(configuration: EngineConfiguration, source?: GoogleRecoverySource): void {
  addRecoveryCopy(configuration, ['google_sql_database_instance.restore_copy'], source, (name, recovery) => {
    const [project, region, instance] = recovery.source.split(':');
    const at = 'at' in recovery.point;
    const data = 'data.google_sql_database_instance.restore_source';
    const labels = data + '.settings[0].user_labels';
    const ownership = 'lookup(' + labels + ', "managed-by", "") == "hypervibe" && lookup(' + labels + ', '
      + JSON.stringify(recovery.owner.tag) + ', "") == ' + JSON.stringify(recovery.owner.value)
      + (recovery.owner.tag === 'hv-environment' ? ' && !contains(keys(' + labels + '), "hv-shared-database")' : '');
    return {
      data: { google_sql_database_instance: { restore_source: { project, name: instance } } },
      resource: { google_sql_database_instance: { restore_copy: {
        project, region, name, database_version: '${data.google_sql_database_instance.restore_source.database_version}',
        deletion_protection: false,
        ...('at' in recovery.point ? { clone: [{ source_instance_name: instance, point_in_time: recovery.point.at }] }
          : { restore_backup_context: [{ project, instance_id: instance, backup_run_id: recovery.point.backupRunId }] }),
        settings: [{ tier: '${data.google_sql_database_instance.restore_source.settings[0].tier}',
          edition: '${data.google_sql_database_instance.restore_source.settings[0].edition}',
          ip_configuration: [{ ipv4_enabled: '${data.google_sql_database_instance.restore_source.settings[0].ip_configuration[0].ipv4_enabled}',
            private_network: '${try(data.google_sql_database_instance.restore_source.settings[0].ip_configuration[0].private_network, null)}' }],
          // A copy of real data gets the same posture as the instance it was taken from: Google's connector only.
          connector_enforcement: 'REQUIRED',
          user_labels: { 'managed-by': 'hypervibe', 'hv-purpose': 'recovery-copy' },
        }],
        lifecycle: [{ create_before_destroy: true, precondition: [{ condition: '${' + data + '.connection_name == "' + recovery.source + '" && startswith(' + data + '.database_version, "POSTGRES_")'
          + ' && ' + ownership + (at ? ' && try(' + data + '.settings[0].backup_configuration[0].point_in_time_recovery_enabled, false)' : '') + '}',
          error_message: at ? 'Check the source database and its point-in-time recovery setting. A standard backup run can also be selected by ID.'
            : 'The backup must belong to the recorded Cloud SQL PostgreSQL instance.' }] }],
      } } },
    };
  });
}
