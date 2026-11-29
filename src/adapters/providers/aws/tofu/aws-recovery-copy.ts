import type { EngineConfiguration } from '../../../../domain/ports/infrastructure-engine.port.js';
import { addRecoveryCopy, type DatabaseRecoverySource } from '../../database-restore-copy.js';

export function addAwsRecoveryCopy(configuration: EngineConfiguration, source?: DatabaseRecoverySource): void {
  addRecoveryCopy(configuration, ['aws_rds_cluster.restore_copy', 'aws_rds_cluster_instance.restore_copy'], source, (name, recovery) => {
    if (!('at' in recovery.point)) throw new Error('Aurora restores require a recovery time.');
    const cluster = 'data.aws_rds_cluster.restore_source';
    return {
      data: { aws_rds_cluster: { restore_source: { cluster_identifier: recovery.source.split(':').at(-1) } } },
      resource: {
        aws_rds_cluster: { restore_copy: {
          cluster_identifier: name, engine: 'aurora-postgresql', engine_mode: 'provisioned',
          restore_to_point_in_time: [{ source_cluster_identifier: recovery.source, restore_to_time: recovery.point.at, restore_type: 'full-copy' }],
          db_subnet_group_name: '${data.aws_rds_cluster.restore_source.db_subnet_group_name}',
          vpc_security_group_ids: '${data.aws_rds_cluster.restore_source.vpc_security_group_ids}',
          iam_database_authentication_enabled: true, enable_http_endpoint: true,
          serverlessv2_scaling_configuration: [{ min_capacity: 0.5, max_capacity: 2 }],
          skip_final_snapshot: true,
          lifecycle: [{ create_before_destroy: true, precondition: [{ condition: '${' + cluster + '.arn == "' + recovery.source + '" && ' + cluster + '.engine == "aurora-postgresql" && lookup(' + cluster + '.tags, "managed-by", "") == "hypervibe" && lookup(' + cluster + '.tags, "hv-environment", "") == "shared-testing"}',
            error_message: 'The source must match the recorded Aurora PostgreSQL cluster.' }] }],
        } },
        aws_rds_cluster_instance: { restore_copy: { identifier: name + '-writer', cluster_identifier: '${aws_rds_cluster.restore_copy.id}',
          engine: '${aws_rds_cluster.restore_copy.engine}', engine_version: '${aws_rds_cluster.restore_copy.engine_version}',
          lifecycle: [{ create_before_destroy: true }],
          instance_class: 'db.serverless', publicly_accessible: false, db_subnet_group_name: '${data.aws_rds_cluster.restore_source.db_subnet_group_name}' } },
      },
    };
  });
}
