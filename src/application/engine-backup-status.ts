import type { Environment } from '../domain/entities/environment.entity.js';
import type { Project } from '../domain/entities/project.entity.js';
import type { EnvironmentSpec } from '../domain/spec/spec.schema.js';
import { dailyBackupStatus, dailyBucketNames, readCloudBucketBackup } from './cloud-bucket-backups.js';
import { readEngineDatabaseBackupPoint } from './engine-database-backup-point.js';

/** Read independently of infrastructure planning. An unreadable point cannot verify freshness or a restore. */
export async function engineBackupStatus(project: Project, environment: Environment | null, spec: EnvironmentSpec,
  observedDatabase?: Record<string, unknown>) {
  const names = dailyBucketNames(spec);
  if (!spec.database?.automatedBackups && !names.length) return;
  const [point, buckets] = await Promise.all([
    spec.database?.automatedBackups && environment
      ? readEngineDatabaseBackupPoint(project, environment, spec, observedDatabase)
      : undefined,
    Promise.all(names.map(async storageName => {
      const copy = environment ? await readCloudBucketBackup(project, environment, spec, storageName) : undefined;
      return copy ? { storageName, status: copy.status, lastBackup: copy.latestAt,
        ...(copy.startedAt && { startedAt: copy.startedAt }), archive: copy.archiveLocation ?? copy.archive, recoveryPoints: copy.recoveryPoints }
        : { storageName, status: 'unknown' };
    })),
  ]);
  const status = point ? dailyBackupStatus(point.latestAt) : 'unknown';
  const database = point && status !== 'unknown'
    ? { status, source: point.source, kind: point.kind, latestRecoveryPoint: point.latestAt, ...(point.backupRunId && { backupRunId: point.backupRunId }) }
    : { status: 'unknown' };
  return { ...(spec.database?.automatedBackups && { database: { scope: 'server or cluster', ...database,
      ...(point?.latestAutomaticBackup && { latestAutomaticBackup: point.latestAutomaticBackup }) } }),
    ...(buckets.length && { buckets }), scheduledIsolatedRestore: 'unsupported' as const };
}
