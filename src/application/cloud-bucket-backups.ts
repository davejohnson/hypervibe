import type { Project } from '../domain/entities/project.entity.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import type { EnvironmentSpec } from '../domain/spec/spec.schema.js';
import { cloudEngines } from './cloud-engines.js';

export function dailyBucketNames(environment: EnvironmentSpec): string[] {
  return Object.entries(environment.storage ?? {}).filter(([, bucket]) => bucket.automatedBackups).map(([name]) => name).sort();
}

export function dailyBucketBackupGuidance(environment: EnvironmentSpec): string | undefined {
  const names = dailyBucketNames(environment);
  if (!names.length) return;
  return `Use hv_status after deployment to check the latest daily file backups for ${names.join(', ')}. If a copy is overdue or unverified, review the schedule and archive with hv_plan scope="backups". Changes need separate approval.`;
}

// Daily provider jobs may finish at a different time each day.
export function dailyBackupStatus(timestamp: string) {
  const age = Date.now() - Date.parse(timestamp);
  if (!Number.isFinite(age) || age < 0) return 'unknown';
  return age <= 26 * 60 * 60 * 1000 ? 'current' : 'overdue';
}

/** Report retained copies even if another daily backup is overdue. */
export async function readCloudBucketBackup(project: Project, environment: Environment, spec: EnvironmentSpec, storageName: string) {
  if (!spec.storage?.[storageName]?.automatedBackups || environment.projectId !== project.id) return;
  const cloud = cloudEngines.find(engine => engine.hostingProvider === spec.hosting.provider);
  const proof = await cloud?.observeBucketBackup?.(project, environment, spec, storageName).catch(() => undefined);
  if (!proof?.source || !proof.archive || proof.source === proof.archive) return;
  const status = dailyBackupStatus(proof.latestAt);
  if (status !== 'unknown') return { ...proof, status };
}
