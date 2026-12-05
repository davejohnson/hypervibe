import { awsDatabaseServerSettings, azureDatabaseServerSettings, boundDatabasePlacement, dedicatedAuroraDefaults, effectiveDatabasePlacement, nativeDatabaseProvider, newCloudSqlSettings, requestedDatabasePlacement, sharedDatabaseServerDefaults } from '../domain/spec/database-defaults.js';
import { HvError } from './results.js';
import { versionTheAppRuns } from '../domain/spec/software-versions.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';
import type { EnginePlanParams } from './cloud-engines.js';
import type { CommandContext } from './context.js';
import { primaryCloudSqlHost, proposedGcpProjectId } from '../domain/spec/gcp-environment-defaults.js';
import { normalizeGitRemoteIdentity } from '../lib/git-remote.js';

type Bindings = Record<string, unknown>;

/** AWS environments that predate the shared cluster own their original cluster until teardown. */
export function hasDedicatedAwsCluster(bindings: Bindings | undefined): boolean {
  const aws = bindings?.aws as Bindings | undefined;
  return !aws?.databasePlacement && boundDatabasePlacement('aws', aws) === 'dedicated';
}

/** A tenant cannot join a server owned by another environment. Require a choice before introducing a second server. */
function separateServerProblem(cloud: 'aws' | 'azure', spec: ProjectSpec, bindings: Record<string, Bindings>, previous?: ProjectSpec, selected?: string) {
  const provider = nativeDatabaseProvider(cloud);
  let dedicated: string | undefined;
  let implicit: string | undefined;
  for (const name of new Set([...Object.keys(spec.environments), ...Object.keys(bindings)])) {
    const env = spec.environments[name];
    const binding = bindings[name]?.[cloud] as Bindings | undefined;
    const actual = boundDatabasePlacement(cloud, binding);
    const database = env?.hosting.provider === cloud && env.database?.provider === provider ? env.database : undefined;
    if (!actual && !database) continue;
    const placement = actual ?? requestedDatabasePlacement(database);
    const earlier = previous?.environments[name];
    if (placement === 'app' || (!placement && earlier?.hosting.provider === cloud && earlier.database?.provider === provider
      && effectiveDatabasePlacement(earlier) === 'app')) return;
    if (placement === 'dedicated') dedicated ??= name;
    else if (!selected || name === selected) implicit ??= name;
  }
  if (dedicated && implicit) {
    return `${dedicated} has a dedicated PostgreSQL server. Hypervibe cannot put ${implicit}'s database on that server. To provision a separate billable server, set environments.${implicit}.database.placement to "app" for a server future environments can share, or "dedicated" for its own server.`;
  }
}

/** Check the actual server before interpreting a changed declaration as a new database. */
export function reviewSharedDatabasePlacements(ctx: CommandContext, { spec, project, environmentName }: EnginePlanParams) {
  const blocked: string[] = [], warnings: string[] = [];
  const selected = spec.environments[environmentName];
  const cloud = selected?.hosting.provider;
  if (cloud !== 'azure' && (cloud !== 'aws' || !selected?.database)) return { blocked, warnings };
  // A spec edited directly in Git can reach the planner without the first-write defaults.
  if (Object.values(spec.environments).some(env => env.hosting.provider === cloud && env.database && !env.database.placement && !env.database.server)) {
    const bindings = Object.fromEntries(ctx.repos.environments.findByProjectId(project.id).map(env => [env.name, env.platformBindings]));
    const problem = separateServerProblem(cloud, spec, bindings, undefined, cloud === 'aws' ? environmentName : undefined);
    if (problem) blocked.push(problem);
  }
  const selectedBinding = ctx.repos.environments.findByProjectAndName(project.id, environmentName)?.platformBindings[cloud] as Bindings | undefined;
  const plansShared = cloud === 'azure' || effectiveDatabasePlacement(selected!, selectedBinding) === 'app';
  for (const [name, env] of Object.entries(spec.environments)) {
    const requested = requestedDatabasePlacement(env.database);
    if (env.hosting.provider !== cloud || !requested) continue;
    const binding = ctx.repos.environments.findByProjectAndName(project.id, name)?.platformBindings[cloud] as Bindings | undefined;
    const actual = boundDatabasePlacement(cloud, binding);
    if (!actual || actual === requested || (name !== environmentName && (!plansShared || actual !== 'app'))) continue;
    if (actual === 'app' && env.database?.server && !env.database.placement) {
      warnings.push(`${name} uses the shared PostgreSQL server. Its per-environment database.server settings have no effect. To change shared capacity, set databaseServers.${cloud}.`);
    } else if (actual === 'app' && !binding?.databasePlacement) {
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

/** A new Google cache follows the app: the one Redis version its existing Google caches all record. Otherwise nothing is assumed. */
export function recordNewCacheVersion(spec: ProjectSpec, previous: ProjectSpec | undefined) {
  const environments = Object.entries(spec.environments);
  for (const [name, { cache }] of environments) {
    if (cache?.provider !== 'memorystore' || previous?.environments[name]?.cache) continue;
    const running = environments.filter(([other, env]) => env.cache?.provider === 'memorystore' && previous?.environments[other]?.cache).map(([, env]) => env.cache!.version);
    if (running.length) cache.version ??= versionTheAppRuns(running);
    if (cache.version === undefined) delete cache.version;
  }
}

/** Write provisioning choices only when a database is first requested. Reading a spec never fills these in. */
export function recordNewDatabaseSettings(spec: ProjectSpec, previous: ProjectSpec | undefined, bindings: Record<string, Bindings>, gitRemoteUrl?: string) {
  const owner = primaryCloudSqlHost(spec);
  const ownerVersion = owner?.database.version;
  const environments = Object.entries(spec.environments);
  for (const [name, { hosting, database }] of environments) {
    if (hosting.provider !== 'cloudrun' || database?.provider !== 'cloudsql'
      || previous?.environments[name]?.database || retainedDatabase(bindings[name], 'engine')) continue;
    if (database.hostEnvironment) continue;
    if (owner && owner.name !== name && spec.environments[name]!.production === false
      && (!hosting.region || hosting.region === (owner.hosting.region ?? 'us-central1'))
      && (!database.version || database.version === ownerVersion)
      && !database.placement && !database.size && !database.server && !database.restoreCopy
      && !database.allowWorkerQueries && database.deletionProtection === undefined && !database.appAccess) {
      const boundOwner = bindings[owner.name]?.projectId;
      const ownerProject = owner.hosting.gcpProjectId ?? (typeof boundOwner === 'string' ? boundOwner : undefined);
      const scope = ownerProject ?? normalizeGitRemoteIdentity(spec.gitRemoteUrl ?? gitRemoteUrl);
      if (!hosting.gcpProjectId && scope && !previous?.environments[name] && !bindings[name]) {
        hosting.gcpProjectId = proposedGcpProjectId(`${spec.project}-${name}`, JSON.stringify([scope, name]));
      }
      database.hostEnvironment = owner.name;
      database.placement = 'app';
      hosting.region ??= owner.hosting.region;
      database.version ??= ownerVersion;
      continue;
    }
    database.placement ??= newCloudSqlSettings.placement;
    // A new environment follows the app: the one version every existing database in the same Google project and region records.
    // One that exists without a recorded version, or two that disagree, means nothing is assumed.
    const place = (other: string, env: (typeof environments)[number][1]) => [env.hosting.gcpProjectId ?? bindings[other]?.projectId, env.hosting.region ?? 'us-central1'].join('|');
    const existing = environments.filter(([other, env]) => other !== name && env.hosting.provider === 'cloudrun' && env.database?.provider === 'cloudsql' && !env.database.hostEnvironment
      && (previous?.environments[other]?.database || retainedDatabase(bindings[other], 'engine'))
      && place(other, env) === [hosting.gcpProjectId ?? bindings[name]?.projectId ?? bindings[other]?.projectId, hosting.region ?? 'us-central1'].join('|'));
    database.version ??= versionTheAppRuns(existing.map(([, env]) => env.database!.version));
    if (database.version === undefined) delete database.version;
    if (database.placement === 'dedicated') {
      database.size ??= newCloudSqlSettings.size;
      database.deletionProtection ??= newCloudSqlSettings.deletionProtection;
      database.appAccess ??= newCloudSqlSettings.appAccess;
    }
  }

  for (const cloud of ['aws', 'azure'] as const) {
    const problem = separateServerProblem(cloud, spec, bindings, previous);
    if (problem) throw new HvError('VALIDATION', problem);
    const provider = nativeDatabaseProvider(cloud);
    const databases = environments.filter(([, env]) => env.hosting.provider === cloud && env.database?.provider === provider);
    const isNew = (name: string) => !previous?.environments[name]?.database && !retainedDatabase(bindings[name], cloud);
    // A new database follows the app: the one version its existing databases on this cloud all record. Otherwise nothing is assumed.
    const running = databases.filter(([name]) => !isNew(name)).map(([, env]) => env.database!.version);
    for (const [name, env] of databases) {
      if (!isNew(name)) continue;
      const db = env.database!;
      db.placement = effectiveDatabasePlacement(env);
      if (db.placement === 'dedicated' && running.length) db.version ??= versionTheAppRuns(running);
      if (db.version === undefined) delete db.version;
      if (db.placement === 'dedicated') {
        db.server = cloud === 'aws' ? { ...dedicatedAuroraDefaults, ...awsDatabaseServerSettings(env) }
          : { ...sharedDatabaseServerDefaults.azure, ...azureDatabaseServerSettings(env) };
      }
    }
    const shared = databases.filter(([name, env]) => effectiveDatabasePlacement(env, bindings[name]?.[cloud] as Bindings) === 'app');
    const added = shared.filter(([name]) => isNew(name));
    if (!added.length) continue;
    // On the app's server: what its existing environments all record. With none there yet, what the ones added together
    // record, and failing that what the app's other databases on this cloud record.
    const members = shared.filter(([name]) => !isNew(name)).map(([, env]) => env.database!.version);
    const chosen = added.flatMap(([, env]) => env.database!.version === undefined ? [] : [env.database!.version]);
    const follow = members.length ? versionTheAppRuns(members) : chosen.length ? versionTheAppRuns(chosen) : running.length ? versionTheAppRuns(running) : undefined;
    if (follow !== undefined) for (const [, env] of added) env.database!.version ??= follow;
    const hadServer = Object.entries(previous?.environments ?? {}).some(([name, env]) => env.hosting.provider === cloud
      && env.database?.provider === provider && effectiveDatabasePlacement(env, bindings[name]?.[cloud] as Bindings) === 'app')
      || Object.values(bindings).some(binding => boundDatabasePlacement(cloud, binding[cloud] as Bindings) === 'app');
    if (hadServer) continue;
    const servers = spec.databaseServers ??= {};
    if (cloud === 'aws') servers.aws = { ...sharedDatabaseServerDefaults.aws, ...servers.aws };
    else servers.azure = { ...sharedDatabaseServerDefaults.azure, ...servers.azure };
  }
}
