import { awsDatabaseServerSettings, azureDatabaseServerSettings, boundDatabasePlacement, dedicatedAuroraDefaults, effectiveDatabasePlacement, newCloudSqlSettings, sharedCloudSqlMajor, sharedDatabaseServerDefaults, sharedPostgresMajor } from '../domain/spec/database-defaults.js';
import { primaryEnvironment } from '../domain/spec/environment-purpose.js';
import { proposedGcpProjectId } from '../domain/spec/gcp-project-id.js';
import { normalizeGitRemoteIdentity } from '../lib/git-remote.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';
import type { EnginePlanParams } from './cloud-engines.js';
import type { CommandContext } from './context.js';

type Bindings = Record<string, unknown>;

/** AWS environments that predate the shared cluster own their original cluster until teardown. */
export function hasDedicatedAwsCluster(bindings: Bindings | undefined): boolean {
  const aws = bindings?.aws as Bindings | undefined;
  return !aws?.databasePlacement && boundDatabasePlacement('aws', aws) === 'dedicated';
}

/** Check the actual server before interpreting a changed declaration as a new database. */
export function reviewSharedDatabasePlacements(ctx: CommandContext, { spec, project, environmentName }: EnginePlanParams) {
  const blocked: string[] = [], warnings: string[] = [];
  const selected = spec.environments[environmentName];
  const cloud = selected?.hosting.provider;
  if (cloud !== 'azure' && (cloud !== 'aws' || !selected?.database)) return { blocked, warnings };
  const selectedBinding = ctx.repos.environments.findByProjectAndName(project.id, environmentName)?.platformBindings[cloud] as Bindings | undefined;
  const plansShared = cloud === 'azure' || effectiveDatabasePlacement(selected!, selectedBinding) === 'app';
  for (const [name, env] of Object.entries(spec.environments)) {
    const requested = env.database?.placement;
    if (env.hosting.provider !== cloud || !requested) continue;
    const binding = ctx.repos.environments.findByProjectAndName(project.id, name)?.platformBindings[cloud] as Bindings | undefined;
    const actual = boundDatabasePlacement(cloud, binding);
    if (!actual || actual === requested || (name !== environmentName && (!plansShared || actual !== 'app'))) continue;
    if (actual === 'app' && !binding?.databasePlacement) {
      warnings.push(`${name} declares a dedicated server in Git. Its existing database stays on the shared server. Set environments.${name}.database.placement to "app" to match it.`);
    } else {
      blocked.push(`${name}'s existing database has placement "${actual}". Keep that placement until its data is moved to a different server.`);
    }
  }
  return { blocked, warnings };
}

function retainedDatabase(bindings: Bindings | undefined, provider: 'engine' | 'aws' | 'azure') {
  const record = bindings?.[provider] as Record<string, unknown> | undefined;
  return Boolean(record?.databasePlacement || record?.database || record?.databaseLoginAt || record?.sharedDatabase);
}

/** Write provisioning choices only when a database is first requested. Reading a spec never fills these in. */
export function recordNewDatabaseSettings(spec: ProjectSpec, previous: ProjectSpec | undefined, bindings: Record<string, Bindings>, gitRemoteUrl?: string) {
  const environments = Object.entries(spec.environments);
  const primary = primaryEnvironment(spec);
  const owner = primary ? spec.environments[primary] : undefined;
  const newOwner = primary && !previous?.environments[primary]?.database && !retainedDatabase(bindings[primary], 'engine');
  const ownerVersion = owner?.database?.version ?? (newOwner ? newCloudSqlSettings.version : undefined);
  for (const [name, env] of environments) {
    const { hosting, database } = env;
    if (hosting.provider !== 'cloudrun' || database?.provider !== 'cloudsql'
      || previous?.environments[name]?.database || retainedDatabase(bindings[name], 'engine')) continue;
    if (database.hostEnvironment) continue;
    if (primary && primary !== name && env.production === false && owner?.production !== false
      && owner?.hosting.provider === 'cloudrun' && owner.database?.provider === 'cloudsql'
      && owner.database.placement !== 'app' && !owner.database.hostEnvironment
      && (!hosting.region || hosting.region === (owner.hosting.region ?? 'us-central1'))
      && (!database.version || !ownerVersion || database.version === ownerVersion)
      && !database.placement && !database.size && !database.server && !database.restoreCopy
      && !database.allowWorkerQueries && database.deletionProtection === undefined && !database.appAccess) {
      const boundOwner = bindings[primary]?.projectId;
      const ownerProject = owner.hosting.gcpProjectId ?? (typeof boundOwner === 'string' ? boundOwner : undefined);
      const scope = ownerProject ?? normalizeGitRemoteIdentity(spec.gitRemoteUrl ?? gitRemoteUrl);
      if (!hosting.gcpProjectId && scope && !previous?.environments[name] && !bindings[name]) {
        hosting.gcpProjectId = proposedGcpProjectId(`${spec.project}-${name}`, JSON.stringify([scope, name]));
      }
      database.hostEnvironment = primary;
      database.placement = 'app';
      hosting.region ??= owner.hosting.region;
      database.version ??= ownerVersion;
      continue;
    }
    database.placement ??= newCloudSqlSettings.placement;
    database.version ??= database.placement === 'app' ? sharedCloudSqlMajor : newCloudSqlSettings.version;
    if (database.placement === 'dedicated') {
      database.size ??= newCloudSqlSettings.size;
      database.deletionProtection ??= newCloudSqlSettings.deletionProtection;
      database.appAccess ??= newCloudSqlSettings.appAccess;
    }
  }

  for (const cloud of ['aws', 'azure'] as const) {
    const provider = cloud === 'aws' ? 'rds' : 'azure-postgres';
    const databases = environments.filter(([, env]) => env.hosting.provider === cloud && env.database?.provider === provider);
    const isNew = (name: string) => !previous?.environments[name]?.database && !retainedDatabase(bindings[name], cloud);
    for (const [name, env] of databases) {
      if (!isNew(name)) continue;
      const db = env.database!;
      const live = env.production ?? name === primary;
      db.placement ??= live || db.server ? 'dedicated' : 'app';
      if (db.placement === 'dedicated') {
        db.version ??= sharedPostgresMajor;
        db.server = cloud === 'aws' ? { ...dedicatedAuroraDefaults, ...awsDatabaseServerSettings(env) }
          : { ...sharedDatabaseServerDefaults.azure, ...azureDatabaseServerSettings(env) };
      }
    }
    const shared = databases.filter(([name, env]) => effectiveDatabasePlacement(env, bindings[name]?.[cloud] as Bindings) === 'app');
    const added = shared.filter(([name]) => isNew(name));
    if (!added.length) continue;
    const versions = new Set(shared.flatMap(([name, env]) => env.database?.version !== undefined
      ? [env.database.version] : !isNew(name) ? [sharedPostgresMajor] : []));
    for (const [, env] of added) env.database!.version ??= versions.size === 1 ? [...versions][0]! : sharedPostgresMajor;
    const hadServer = Object.entries(previous?.environments ?? {}).some(([name, env]) => env.hosting.provider === cloud
      && env.database?.provider === provider && effectiveDatabasePlacement(env, bindings[name]?.[cloud] as Bindings) === 'app')
      || Object.values(bindings).some(binding => boundDatabasePlacement(cloud, binding[cloud] as Bindings) === 'app');
    if (hadServer) continue;
    const servers = spec.databaseServers ??= {};
    if (cloud === 'aws') servers.aws = { ...sharedDatabaseServerDefaults.aws, ...servers.aws };
    else servers.azure = { ...sharedDatabaseServerDefaults.azure, ...servers.azure };
  }
}
