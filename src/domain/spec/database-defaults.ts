import type { EnvironmentSpec, ProjectSpec } from './spec.schema.js';
import { chooseVersion } from './software-versions.js';
import { nativeDatabaseConnectivity } from '../registry/database-connectivity.js';

/** Applied on a new declaration, independently of the environment's name. */
/**
 * A shared Cloud SQL server is the smallest size, which accepts about 25 connections. Each environment's
 * database gets a share; what is left over is for Google's own sessions and Hypervibe's administration.
 */
export const sharedCloudSqlConnections = { perEnvironment: 5, max: 20, serverBudget: 20 } as const;
/** No version here: Hypervibe has no default PostgreSQL version. A new server's version is chosen when it is set up. */
export const newCloudSqlSettings = { placement: 'dedicated', size: 'micro', deletionProtection: true, appAccess: 'database-only' } as const;
/** What existing Cloud SQL servers run when their setup predates recording a version. Never used for a new server. */
export const unrecordedCloudSqlMajor = 16;
/** The oldest PostgreSQL the shared server's per-environment databases work on. A capability floor, not a default. */
export const sharedServerOldestMajor = 15;
export const cloudSqlVersionsPage = 'https://cloud.google.com/sql/docs/postgres/db-versions';
/** A new Cloud SQL server with no version; the agent works it out. The general rule in software-versions.ts, for PostgreSQL on Google Cloud. */
export function chooseCloudSqlVersion(environmentName: string, listed?: number[]): string {
  return chooseVersion({ software: 'PostgreSQL', subject: `The new database server for ${environmentName}`, field: `environments.${environmentName}.database.version`,
    provider: 'Google', page: `${cloudSqlVersionsPage} (marked "default")`, ...(listed ? { listed: [...listed].sort((a, b) => b - a) } : {}) });
}
/** What existing AWS and Azure servers run when their setup predates recording a version. Never used for a new server. */
export const unrecordedAwsAzureMajor = 17;
const versionPages = {
  aws: { provider: 'AWS', page: 'https://docs.aws.amazon.com/AmazonRDS/latest/AuroraPostgreSQLReleaseNotes/aurorapostgresql-release-calendar.html (the newest major that is generally available for Aurora)' },
  azure: { provider: 'Azure', page: 'https://learn.microsoft.com/azure/postgresql/configure-maintain/concepts-supported-versions (the newest version not marked preview)' },
} as const;
/**
 * The general rule in software-versions.ts, for PostgreSQL on AWS and Azure. Asked only when the provider's own plan
 * would create the server: every environment that will use it must record a version, so nothing is ever assumed for
 * a new server. A server that exists is never asked and keeps what it runs.
 */
export function newServerVersionProblem(cloud: 'aws' | 'azure', members: Array<[name: string, version: number | undefined]>): string | undefined {
  const missing = members.filter(([, version]) => version === undefined).map(([name]) => name);
  if (!missing.length) return undefined;
  const fields = missing.map((name) => `environments.${name}.database.version`).join(' and ');
  const recorded = [...new Set(members.flatMap(([, version]) => version === undefined ? [] : [version]))];
  if (recorded.length === 1) return `${missing.join(' and ')} will use a new database server that the app's other environments record as PostgreSQL ${recorded[0]}. Save ${recorded[0]} as ${fields}.`;
  return chooseVersion({ software: 'PostgreSQL', subject: `The new database server for ${members.map(([name]) => name).join(' and ')}`, field: fields, ...versionPages[cloud] });
}
/** Added to a version mismatch on one server, so an environment that records none is not mistaken for one that chose 17. */
export function unrecordedVersionNote(members: Array<[name: string, version: number | undefined]>): string {
  const missing = members.filter(([, version]) => version === undefined).map(([name]) => name);
  return missing.length ? ` ${missing.join(' and ')} ${missing.length === 1 ? 'records' : 'record'} no version, which is read as ${unrecordedAwsAzureMajor}, what servers set up before versions were recorded run. `
    + 'If this server is new, save the same version for every environment on it.' : '';
}
export const sharedDatabaseServerDefaults = {
  aws: { minCapacity: 0, maxCapacity: 2, pauseAfterSeconds: 600, deletionProtection: false },
  azure: { skuName: 'B_Standard_B1ms', storageMb: 32768 },
} as const;

export const dedicatedAuroraDefaults = { minCapacity: 0.5, maxCapacity: 2, deletionProtection: false } as const;

type DatabaseBinding = { databasePlacement?: unknown; database?: unknown; databaseLoginAt?: unknown; sharedDatabase?: unknown };
export function boundDatabasePlacement(cloud: string, binding?: DatabaseBinding): 'app' | 'dedicated' | undefined {
  if (binding?.databasePlacement === 'app' || binding?.databasePlacement === 'dedicated') return binding.databasePlacement;
  if (cloud === 'aws' && binding?.databaseLoginAt && !binding.sharedDatabase) return 'dedicated';
  const database = binding?.database as { serverId?: string; clusterArn?: string; name?: string } | undefined;
  if (binding?.sharedDatabase === true || binding?.databaseLoginAt || (database?.name && (database.serverId || database.clusterArn))) return 'app';
  return undefined;
}

export function requestedDatabasePlacement(database?: EnvironmentSpec['database']) {
  return database?.placement ?? (database?.server ? 'dedicated' : undefined);
}

/** Bindings identify the resource we own across retries, including projects created before placement was recorded. */
export function effectiveDatabasePlacement(env: Pick<EnvironmentSpec, 'hosting' | 'database'>, binding?: DatabaseBinding) {
  return boundDatabasePlacement(env.hosting.provider, binding) ?? requestedDatabasePlacement(env.database) ?? 'app';
}

/** A saved tenant still shares the cluster after its declaration is removed from Git. */
export function awsAppDatabaseMembers(spec: ProjectSpec, records: ReadonlyMap<string, Record<string, unknown>>): string[] {
  const members = new Set<string>();
  for (const [name, record] of records) {
    const binding = record.aws as (DatabaseBinding & { tornDownAt?: unknown }) | undefined;
    if (!binding?.tornDownAt && boundDatabasePlacement('aws', binding) === 'app') members.add(name);
  }
  for (const [name, env] of Object.entries(spec.environments)) {
    if (env.hosting.provider === 'aws' && env.database &&
      effectiveDatabasePlacement(env, records.get(name)?.aws as DatabaseBinding | undefined) === 'app') members.add(name);
  }
  return [...members].sort();
}

type Servers = NonNullable<ProjectSpec['databaseServers']>;
export function awsDatabaseServerSettings(env: EnvironmentSpec): Servers['aws'] { return env.database?.server as Servers['aws']; }
export function azureDatabaseServerSettings(env: EnvironmentSpec): Servers['azure'] { return env.database?.server as Servers['azure']; }

export function nativeDatabaseProvider(host: string): string | undefined {
  const matches = Object.entries(nativeDatabaseConnectivity).filter(([, connectivity]) =>
    connectivity.compatibleHostingProviders.includes(host));
  return matches.length === 1 ? matches[0]![0] : undefined;
}

/**
 * Fill an omitted `database.provider` with the hosting platform's own database
 * before validation. An explicit provider is never replaced; a host without a
 * single native database is left for schema validation to report.
 */
export function withDefaultDatabaseProvider(environment: unknown): unknown {
  if (!environment || typeof environment !== 'object' || Array.isArray(environment)) return environment;
  const { database, hosting } = environment as { database?: unknown; hosting?: unknown };
  if (!database || typeof database !== 'object' || Array.isArray(database)) return environment;
  if ((database as { provider?: unknown }).provider !== undefined) return environment;
  const host = hosting && typeof hosting === 'object' ? (hosting as { provider?: unknown }).provider : undefined;
  const provider = typeof host === 'string'
    ? (nativeDatabaseProvider(host) ?? (host === 'railway' ? 'railway' : undefined))
    : undefined;
  return provider ? { ...environment, database: { ...database, provider } } : environment;
}

/**
 * Older specs carried `hosting.engine: "opentofu"`. The engine is no longer a
 * choice (cloud hosting always uses it), so the field is dropped on read and
 * never written back.
 */
export function withoutEngineFlag(environment: unknown): unknown {
  if (!environment || typeof environment !== 'object' || Array.isArray(environment)) return environment;
  const { hosting } = environment as { hosting?: unknown };
  if (!hosting || typeof hosting !== 'object' || Array.isArray(hosting) || !('engine' in hosting)) return environment;
  const { engine: _engine, ...rest } = hosting as Record<string, unknown>;
  return { ...environment, hosting: rest };
}
