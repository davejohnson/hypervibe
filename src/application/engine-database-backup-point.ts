import type { Environment } from '../domain/entities/environment.entity.js';
import type { Project } from '../domain/entities/project.entity.js';
import { engineDatabaseIdentity, observeManagedEngineDatabase } from '../domain/services/engine-database-access.service.js';
import { nativeRecoveryTime } from '../domain/services/native-recovery-time.js';
import { nativeDatabaseProvider } from '../domain/spec/database-defaults.js';
import type { EnvironmentSpec } from '../domain/spec/spec.schema.js';
import { readCloudSqlBackupRun } from '../adapters/providers/gcp/cloud-sql-backup-run.js';
import { observeDedicatedCloudSql } from './dedicated-cloud-sql-observation.js';

interface NativeBackupPoint {
  source: string;
  kind: 'point-in-time' | 'automatic-full-backup' | 'automatic-backup';
  latestAt: string;
  backupRunId?: string;
  latestAutomaticBackup?: { location: string; allowed?: boolean };
}

async function readCloudSqlBackupPoint(project: Project, environment: Environment, spec: EnvironmentSpec): Promise<NativeBackupPoint | undefined> {
  const instance = await observeDedicatedCloudSql(project, environment, spec);
  if (!instance) return;
  const { database, read } = instance;
  const result = await read('/getLatestRecoveryTime', new URLSearchParams({ fields: 'kind,latestRecoveryTime,earliestRecoveryTime' })).catch(() => undefined);
  let pitr: string | undefined;
  if (result?.status === 200) {
    const window = await result.json().catch(() => undefined) as { kind?: string; latestRecoveryTime?: string; earliestRecoveryTime?: string } | undefined;
    const latest = nativeRecoveryTime(window?.latestRecoveryTime);
    const earliest = nativeRecoveryTime(window?.earliestRecoveryTime);
    const created = nativeRecoveryTime(instance.createdAt);
    if (window?.kind === 'sql#getLatestRecoveryTime' && latest && (instance.createdAt === undefined || (created && created <= latest))
      && (window.earliestRecoveryTime === undefined || (earliest && earliest <= latest))) pitr = latest;
  }
  const allowed = spec.hosting.allowedRegions;
  const backup = await readCloudSqlBackupRun(read, database.gcpProjectId, database.instanceName, instance.createdAt, !!allowed).catch(() => undefined);
  const source = database.connectionName;
  // Recovery time and placement answer different questions. A newer PITR point says nothing about the last full backup.
  const placement = allowed && backup ? { latestAutomaticBackup: backup.location
    ? { location: backup.location, allowed: allowed.some(region => region.toLowerCase() === backup.location) }
    : { location: 'unknown' } } : {};
  if (backup && (!pitr || backup.at > pitr)) return { source, kind: 'automatic-backup', latestAt: backup.at, backupRunId: backup.id, ...placement };
  if (pitr) return { source, kind: 'point-in-time', latestAt: pitr, ...placement };
}

/** Provider evidence applies to the physical instance, server or cluster. The optional observation must come from this same status read. */
export async function readEngineDatabaseBackupPoint(project: Project, environment: Environment, spec: EnvironmentSpec,
  observedDatabase?: Record<string, unknown>): Promise<NativeBackupPoint | undefined> {
  const provider = spec.hosting.provider;
  if (environment.projectId !== project.id || !spec.database || nativeDatabaseProvider(provider) !== spec.database.provider
    || (environment.platformBindings.provider && environment.platformBindings.provider !== provider)) return;
  try {
    if (provider === 'cloudrun') return await readCloudSqlBackupPoint(project, environment, spec);
    if (provider !== 'aws' && provider !== 'azure') return;
    const observed = observedDatabase ?? await observeManagedEngineDatabase(project, environment, { recoveryPoint: true });
    const latestAt = nativeRecoveryTime(observed.serverRecoveryPointAt);
    if (observed.provider !== provider || observed.state !== 'present' || typeof observed.externalId !== 'string' || !latestAt) return;
    // Some historical environments recover the accepted identity from private engine state on the observation itself.
    const binding = environment.platformBindings[provider] as { database?: unknown } | undefined;
    if (binding?.database !== undefined) {
      const identity = engineDatabaseIdentity(environment);
      if (!identity || identity.provider !== provider) return;
      const source = identity.provider === 'aws' ? identity.database.clusterArn : identity.database.serverId;
      if (source !== observed.externalId) return;
    }
    return { source: observed.externalId, kind: provider === 'aws' ? 'point-in-time' : 'automatic-full-backup', latestAt };
  } catch {
    return;
  }
}
