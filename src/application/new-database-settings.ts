import { environmentProfile } from '../domain/services/infrastructure-engine-selection.js';
import { newCloudSqlSettings, sharedCloudSqlMajor, sharedDatabaseServerDefaults, sharedPostgresMajor } from '../domain/spec/database-defaults.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';
import { HvError } from './results.js';
import type { EnginePlanParams } from './cloud-engines.js';
import type { CommandContext } from './context.js';

type Bindings = Record<string, unknown>;
type SharedCloud = 'aws' | 'azure';

/** AWS environments that predate the shared cluster own their original cluster until teardown. */
export function hasDedicatedAwsCluster(bindings: Bindings | undefined): boolean {
  const aws = bindings?.aws as Bindings | undefined;
  return Boolean(aws?.databaseLoginAt && !aws.sharedDatabase);
}

function sharedTestingDatabases(spec: ProjectSpec, cloud: SharedCloud) {
  const native = cloud === 'aws' ? 'rds' : 'azure-postgres';
  return Object.entries(spec.environments).filter(([name, env]) => env.hosting.provider === cloud
    && env.database?.provider === native && environmentProfile(name) === 'testing');
}

function dedicatedPlacementProblem(name: string, cloud: SharedCloud) {
  const server = cloud === 'aws' ? 'Aurora' : 'Azure PostgreSQL';
  return `${name} requests a dedicated database server. Testing environments use the project's shared ${server} server. Set environments.${name}.database.placement to "app" in the project spec.`;
}

/** All tenants contribute to a shared server plan, including when a sibling is selected. */
export function reviewSharedDatabasePlacements(ctx: CommandContext, { spec, project, environmentName }: EnginePlanParams) {
  const blocked: string[] = [];
  const warnings: string[] = [];
  const selected = spec.environments[environmentName];
  const cloud = selected?.hosting.provider;
  if (cloud !== 'azure' && (cloud !== 'aws' || !selected?.database)) return { blocked, warnings };
  for (const [name, { database }] of sharedTestingDatabases(spec, cloud)) {
    if (database?.placement !== 'dedicated') continue;
    const tenant = ctx.repos.environments.findByProjectAndName(project.id, name);
    const binding = tenant?.platformBindings[cloud] as Bindings | undefined;
    if (cloud === 'aws' && hasDedicatedAwsCluster(tenant?.platformBindings)) continue;
    const recorded = binding?.database as Bindings | undefined;
    const serverId = recorded?.[cloud === 'aws' ? 'clusterArn' : 'serverId'];
    const hasTenant = typeof binding?.databaseLoginAt === 'string' && Boolean(binding.databaseLoginAt)
      || typeof serverId === 'string' && Boolean(serverId) && typeof recorded?.name === 'string' && Boolean(recorded.name);
    if (hasTenant && (cloud === 'azure' || binding?.sharedDatabase === true)) {
      warnings.push(`${name} declares a dedicated server in Git. Its database already runs on the project's shared server. Set environments.${name}.database.placement to "app" in the project spec to match the existing database.`);
    } else {
      blocked.push(dedicatedPlacementProblem(name, cloud));
    }
  }
  return { blocked, warnings };
}

function retainedDatabase(bindings: Bindings | undefined, provider: 'engine' | 'aws' | 'azure') {
  const record = bindings?.[provider] as Record<string, unknown> | undefined;
  return Boolean(record?.database || record?.databaseLoginAt || record?.sharedDatabase);
}

/** Write provisioning choices only when a database is first requested. Reading a spec never fills these in. */
export function recordNewDatabaseSettings(spec: ProjectSpec, previous: ProjectSpec | undefined, bindings: Record<string, Bindings>) {
  const environments = Object.entries(spec.environments);
  for (const [name, { hosting, database }] of environments) {
    if (hosting.provider !== 'cloudrun' || database?.provider !== 'cloudsql'
      || previous?.environments[name]?.database || retainedDatabase(bindings[name], 'engine')) continue;
    database.placement ??= newCloudSqlSettings.placement;
    database.version ??= database.placement === 'app' ? sharedCloudSqlMajor : newCloudSqlSettings.version;
    if (database.placement === 'dedicated') {
      database.size ??= newCloudSqlSettings.size;
      database.deletionProtection ??= newCloudSqlSettings.deletionProtection;
    }
  }

  for (const cloud of ['aws', 'azure'] as const) {
    const usesSharedServer = (name: string) => cloud !== 'aws' || !hasDedicatedAwsCluster(bindings[name]);
    const tenants = sharedTestingDatabases(spec, cloud).filter(([name]) => usesSharedServer(name));
    const newTenants = tenants.filter(([name]) => !previous?.environments[name]?.database && !retainedDatabase(bindings[name], cloud));
    for (const [name, env] of tenants) {
      if (env.database?.placement === 'dedicated' && previous?.environments[name]?.database?.placement !== 'dedicated') {
        throw new HvError('VALIDATION', dedicatedPlacementProblem(name, cloud));
      }
    }
    if (!newTenants.length) continue;
    const versions = new Set(tenants.flatMap(([name, { database }]) =>
      database?.version !== undefined ? [database.version] : previous?.environments[name]?.database ? [sharedPostgresMajor] : []));
    const version = versions.size === 1 ? [...versions][0]! : sharedPostgresMajor;
    for (const [, { database }] of newTenants) {
      database!.placement ??= 'app';
      database!.version ??= version;
    }
    const hadServer = previous && sharedTestingDatabases(previous, cloud).some(([name]) => usesSharedServer(name))
      || Object.entries(bindings).some(([name, binding]) => usesSharedServer(name) && retainedDatabase(binding, cloud));
    if (hadServer) continue;
    const servers = spec.databaseServers ??= {};
    if (cloud === 'aws') servers.aws = { ...sharedDatabaseServerDefaults.aws, ...servers.aws };
    else servers.azure = { ...sharedDatabaseServerDefaults.azure, ...servers.azure };
  }
}
