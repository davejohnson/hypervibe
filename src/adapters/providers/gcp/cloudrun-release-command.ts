import { hashEnvValue } from '../../../domain/ports/observe.port.js';

/** Versioned provider metadata key for the non-secret release-command digest. */
export const CLOUD_RUN_RELEASE_COMMAND_HASH_ANNOTATION = 'hypervibe.dev/release-command-sha256-v1';

/** Cloud Logging labels use the short execution id; the receipt retains its full job scope. */
export function cloudRunExecutionId(jobResource: string, name: unknown): string | undefined {
  const prefix = `${jobResource}/executions/`;
  if (typeof name !== 'string' || !name.startsWith(prefix)) return undefined;
  const id = name.slice(prefix.length);
  return /^[a-z0-9][a-z0-9-]*$/.test(id) ? id : undefined;
}

/** Deterministic Cloud Run Job id that remains collision-safe after the 63-character limit. */
export function cloudRunMigrationJobName(serviceName: string): string {
  const normalized = serviceName
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  if (!normalized) throw new Error('Cloud Run migration jobs require a service name');

  const suffix = '-migration';
  if (`${normalized}${suffix}`.length <= 63) return `${normalized}${suffix}`;

  const hashSuffix = `-${hashEnvValue(normalized).slice(0, 10)}${suffix}`;
  const prefix = normalized
    .slice(0, 63 - hashSuffix.length)
    .replace(/-+$/g, '');
  return `${prefix}${hashSuffix}`;
}
