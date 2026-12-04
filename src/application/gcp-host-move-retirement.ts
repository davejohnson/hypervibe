import { isDeepStrictEqual } from 'node:util';
import { ENGINE_DATABASE_URL_KEY, engineSecretId } from '../domain/services/engine-secret-id.js';
import { POSTGRES_DATABASE_IDENTITY_SQL, parsePostgresDatabaseIdentity } from '../domain/services/postgres-database-identity.js';
import type { Project } from '../domain/entities/project.entity.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';
import type { CommandContext } from './context.js';
import type { SharedDatabaseCloud } from './shared-database/index.js';
import type { EngineBinding, EngineContext } from './infrastructure-engine.js';
import type { HostMoveConnection } from '../adapters/providers/gcp/gcp-host-move-workloads.js';
import { parseConnectionUrl } from './infrastructure-engine-database.js';
import { gcpDatabaseConnectionName, gcpDatabaseLocation, gcpRecordWithoutOwnInstance } from './gcp-database-location.js';
import { freshHostConsumer, resolveDatabaseHost } from './gcp-database-host.js';


interface RetirementObservation {
  ctx: CommandContext;
  project: Project;
  spec: ProjectSpec;
  context: EngineContext;
  cloud: SharedDatabaseCloud;
  pins(expected: HostMoveConnection): Promise<{ versions: string[]; unsettled?: string[] } | { blocked: string }>;
}

/** Reconcile the local binding if Google completed an approved deletion before Hypervibe recorded the result. */
export async function inspectRetiredHostSource({ ctx, project, spec, context, cloud, pins }: RetirementObservation) {
  const binding = context.environment.platformBindings.engine as EngineBinding | undefined;
  const database = binding?.database;
  const left = database?.movedFrom;
  if (!left?.removalPlanId) return;
  const blocked = { blocked: 'The submitted source removal or the serving tenant could not be verified. The original move receipt is retained.' };
  const receipt = binding?.databaseHost;
  const source = receipt?.moveSource;
  const tenant = gcpRecordWithoutOwnInstance(binding);
  const host = tenant?.hostEnvironment;
  const location = gcpDatabaseLocation(context.gcpProjectId, { database: tenant });
  if (typeof left.removalPlanId !== 'string' || !receipt || !source || !host || !location || !tenant?.activeLogin ||
    host.name !== spec.environments[context.environment.name]?.database?.hostEnvironment || !isDeepStrictEqual(host, receipt.identity) ||
    source.project !== context.gcpProjectId || receipt.consumerProjectId !== context.gcpProjectId || left.instanceName !== source.instance) return blocked;
  const listed = await cloud.listServers(source.project);
  if (listed.state !== 'listed') return blocked;
  // A present instance still goes through the ordinary source-generation and saved-plan checks.
  if (listed.servers.some(row => row.instanceName === source.instance)) return;
  if (!await freshHostConsumer(context, cloud, undefined, source.instance)) return blocked;
  const projected = { ...context, environment: { ...context.environment, platformBindings: {
    ...context.environment.platformBindings, engine: { ...binding, database: tenant },
  } } };
  const resolved = await resolveDatabaseHost(ctx, project, spec, projected, false);
  if (!resolved?.cloud || !isDeepStrictEqual(resolved.receipt, receipt)) return blocked;
  const copy = left.verifiedCopy as { target?: { identity?: string; oid?: string }; targetVersion?: string } | undefined;
  if (!parsePostgresDatabaseIdentity(copy?.target?.identity) || !copy?.target?.oid || !copy.targetVersion || !/^[1-9][0-9]*$/.test(copy.targetVersion)) return blocked;
  const secretId = engineSecretId(context.environment.name, ENGINE_DATABASE_URL_KEY);
  const connectionName = gcpDatabaseConnectionName(location, context.region);
  const workloads = await pins({ secretId, connectionName });
  if ('blocked' in workloads || workloads.unsettled?.length || !workloads.versions.length || workloads.versions.some(version => version !== copy.targetVersion)) return blocked;
  const targetCloud = resolved.cloud(cloud);
  const stored = await targetCloud.readSecretVersion(context.gcpProjectId, secretId, copy.targetVersion);
  const login = stored.state === 'present' && parseConnectionUrl(stored.value);
  if (!login || login.connectionName !== connectionName || login.databaseName !== location.databaseName || login.login !== tenant.activeLogin) return blocked;
  const observed = await targetCloud.withSession({ connectionName, database: login.databaseName, user: login.login, password: login.password },
    async session => (await session.query(`SELECT identity, oid::text AS oid FROM (${POSTGRES_DATABASE_IDENTITY_SQL}) db
        CROSS JOIN pg_catalog.pg_database WHERE datname=pg_catalog.current_database()`)).rows[0]).catch(() => undefined);
  if (!observed || observed.identity !== copy.target.identity || observed.oid !== copy.target.oid) return blocked;
  return { sourcePlan: left.removalPlanId, host };
}
