import { newCloudSqlSettings } from '../domain/spec/database-defaults.js';
import type { EnvironmentSpec } from '../domain/spec/spec.schema.js';

/**
 * New declarations record their capacity and protection in the spec. Older
 * declarations retain the original interpretation of their omitted fields.
 * Existing native backup policy and PITR are preserved by the engine lifecycle.
 *
 * Monthly ballparks cover US compute. Storage and backups cost extra.
 */
export interface GcpDatabaseShape {
  tier: string;
  monthlyUsd: number;
  deletionProtection: boolean;
  preserveTier: boolean;
  preserveProtection: boolean;
  retainedBackups: number;
  transactionLogDays: number;
  /** One sentence for the plan: size, monthly cost and protection. */
  summary: string;
  /** Reader-facing database cost and protection notice for standard single-instance plans. */
  displayCostSummary?: string;
}

const SIZES = {
  micro: { tier: 'db-f1-micro', label: 'shared CPU, 0.6 GB', monthlyUsd: 10 },
  small: { tier: 'db-custom-1-3840', label: '1 vCPU, 3.75 GB', monthlyUsd: 50 },
  medium: { tier: 'db-custom-2-7680', label: '2 vCPU, 7.5 GB', monthlyUsd: 100 },
  large: { tier: 'db-custom-4-15360', label: '4 vCPU, 15 GB', monthlyUsd: 200 },
} as const;

/** Shared servers and dedicated micro instances use the same compute estimate. */
export function gcpSmallestDatabaseSize(): { tier: string; label: string; monthlyUsd: number } {
  return SIZES.micro;
}

export function gcpDatabaseShape(database: NonNullable<EnvironmentSpec['database']>): GcpDatabaseShape {
  const size = SIZES[database.size ?? newCloudSqlSettings.size];
  const regional = database.resilience?.availability === 'regional';
  const monthlyUsd = size.monthlyUsd * (regional ? 2 : 1);
  const deletionProtection = database.deletionProtection ?? newCloudSqlSettings.deletionProtection;
  const retainedBackups = 14;
  const transactionLogDays = 7;
  const displayCostSummary = !regional && !database.automatedBackups
    ? `${size.label}, about US$${monthlyUsd} a month plus storage. New databases start with ${retainedBackups} daily backups and ${transactionLogDays} days of point-in-time recovery. Existing backup and recovery settings are preserved. Deletion protection is ${deletionProtection ? 'on' : 'off'}.`
    : undefined;
  return {
    tier: size.tier, monthlyUsd, deletionProtection, retainedBackups, transactionLogDays,
    preserveTier: database.size === undefined, preserveProtection: database.deletionProtection === undefined,
    ...(displayCostSummary ? { displayCostSummary } : {}),
    summary: `Database: ${size.label}, about US$${monthlyUsd} a month${regional ? ' for the primary and standby' : ''} plus storage. `
      + (database.automatedBackups
        ? `New databases start with ${retainedBackups} daily backups and ${transactionLogDays} days of point-in-time recovery. Automated backups stay enabled. Existing backup retention, location and point-in-time recovery settings are preserved. `
        : `New databases start with ${retainedBackups} daily backups and ${transactionLogDays} days of point-in-time recovery; existing backup and recovery settings are preserved. `)
      + `Deletion protection is ${deletionProtection ? 'on' : 'off'}.`,
  };
}

const PROTECTED_DATABASE_BLOCKER = 'This database has deletion protection on, so Hypervibe will not plan its deletion. '
  + 'To delete it, keep the database in the spec with "deletionProtection": false, plan and apply that change, then remove the database and plan again.';

/**
 * Removing a database from the spec deletes it. Returns why that plan must stop, or
 * undefined only after Google confirms the instance is unprotected or already gone.
 */
export async function databaseRemovalBlocker(instanceName: string, readInstance: () => Promise<Response>): Promise<string | undefined> {
  const response = await readInstance();
  if (response.status === 404) return undefined;
  if (!response.ok) return `Cloud SQL returned HTTP ${response.status} while checking deletion protection on ${instanceName}.`;
  const instance = await response.json() as { settings?: { deletionProtectionEnabled?: boolean } };
  return instance.settings?.deletionProtectionEnabled ? PROTECTED_DATABASE_BLOCKER : undefined;
}
