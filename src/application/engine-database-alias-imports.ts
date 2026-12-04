import type { Environment } from '../domain/entities/environment.entity.js';
import type { ActionResult } from '../domain/plan/converge.executor.js';
import type { PlanAction } from '../domain/plan/plan.types.js';
import { BUILD_TOKEN_KEYS } from '../domain/services/runtime-env-policy.js';
import { databaseEnvAliasKeys } from '../domain/services/database-env.js';
import type { EnvironmentSpec, ProjectSpec } from '../domain/spec/spec.schema.js';
import type { CommandContext } from './context.js';
import type { EngineBinding } from './infrastructure-engine.js';

/** Preserve existing containers while permanently dropping superseded imports from runtime and transfer lists. */
export function retainDatabaseAliasImports(binding: EngineBinding, keys: Iterable<string>): EngineBinding {
  const selected = new Set([...keys, ...(binding.retainedDatabaseAliasImports ?? [])]);
  const superseded = [...(binding.importedSecrets ?? []), ...(binding.pendingImportedSecrets ?? [])].filter(key => selected.has(key));
  if (!superseded.length) return binding;
  return { ...binding,
    ...(binding.importedSecrets ? { importedSecrets: binding.importedSecrets.filter(key => !selected.has(key)) } : {}),
    ...(binding.pendingImportedSecrets ? { pendingImportedSecrets: binding.pendingImportedSecrets.filter(key => !selected.has(key)) } : {}),
    retainedDatabaseAliasImports: [...new Set([...(binding.retainedDatabaseAliasImports ?? []), ...superseded])].sort(),
  };
}

/** Record the names retired by a reviewed plan before its workloads can start using the target login. */
export function databaseAliasImportReview(environment: Environment, spec: EnvironmentSpec, scope?: { accountId: string } | { subscriptionId: string }) {
  const saved = (environment.platformBindings.engine as EngineBinding | undefined) ?? {};
  const aliases = databaseEnvAliasKeys(spec);
  const next = retainDatabaseAliasImports(saved, aliases);
  const keys = next.retainedDatabaseAliasImports ?? [];
  const actions: PlanAction[] = next === saved ? [] : [{
    id: 'database-alias-imports:retain', type: 'update', verified: true, resource: { kind: 'secret', name: 'database alias imports', provider: spec.hosting.provider },
    reason: `Stop importing ${keys.join(', ')} as runtime settings. Services that declare these database aliases will read their target database login.`,
    metadata: { operation: 'engineRetainDatabaseAliasImports', ...scope, keys },
  }];
  return { imported: next.importedSecrets, actions, ...(aliases.size || keys.length ? { databaseAliasImports: keys } : {}) };
}

export function applyDatabaseAliasImports(ctx: CommandContext, environmentId: string, spec: EnvironmentSpec, reviewedKeys: unknown): ActionResult {
  const current = ctx.repos.environments.findById(environmentId);
  if (!current || !Array.isArray(reviewedKeys) || !reviewedKeys.every(key => typeof key === 'string')) {
    return { success: false, status: 'blocked', message: 'The reviewed database alias imports are unavailable. Run hv_plan again.' };
  }
  const saved = (current.platformBindings.engine as EngineBinding | undefined) ?? {};
  const next = retainDatabaseAliasImports(saved, databaseEnvAliasKeys(spec));
  if (JSON.stringify(next.retainedDatabaseAliasImports) !== JSON.stringify(reviewedKeys)
    || !ctx.repos.environments.replacePlatformBindingsIfUnchanged(current, { ...current.platformBindings, engine: next })) {
    return { success: false, status: 'blocked', message: 'The database alias imports changed since review. Run hv_plan again.' };
  }
  ctx.repos.environments.syncRepoBindingsForId(current.id);
  return { success: true, message: 'Removed previous database alias imports from active runtime settings.' };
}

export function retainedAliasMatcher(retained: string[] | undefined, secretId: (key: string) => string = key => key): (key: string) => boolean {
  const retainedIds = new Set(retained?.map(secretId));
  return key => retainedIds.size > 0 && retainedIds.has(secretId(key));
}

export function retainedAliasConflict(retained: string[] | undefined, active: string[], secretId?: (key: string) => string): string | undefined {
  const reused = active.find(retainedAliasMatcher(retained, secretId));
  if (reused) return `Secret name ${reused} belongs to a previous database alias import. Choose a separate name for the new runtime secret.`;
}

export function reviewedDatabaseAliasesMatch(environment: Environment, spec: EnvironmentSpec, reviewed: string[] | undefined, actions: PlanAction[]): boolean {
  if (!actions.some(action => action.type !== 'noop')) return true;
  const current = databaseAliasImportReview(environment, spec);
  return JSON.stringify(current.databaseAliasImports) === JSON.stringify(reviewed)
    && current.actions.every(expected => actions.some(action => action.metadata?.operation === expected.metadata?.operation));
}

/** Validate the source and the service's runtime names before an image or login needs to exist. */
export function databaseAliasProblems(spec: ProjectSpec, environmentName: string, service: string, runtimeKeys: string[]): string[] {
  const environment = spec.environments[environmentName]!;
  const aliases = environment.services[service]!.databaseEnvAliases ?? {};
  if (!Object.keys(aliases).length) return [];
  const reserved = new Set([...BUILD_TOKEN_KEYS, ...runtimeKeys]);
  const problems = Object.keys(aliases).filter(key => reserved.has(key)).map(key =>
    `Service ${service} uses ${key} for a build or runtime setting. Choose a different database alias.`);
  for (const key of new Set(['DATABASE_URL', ...Object.values(aliases)])) {
    const secret = spec.secrets?.[key];
    const separateSecret = secret?.environments.includes(environmentName)
      && (key === 'DATABASE_URL' || !secret.services || secret.services.includes(service));
    if (key in (environment.envVars ?? {}) || environment.envFile?.include.includes(key) || separateSecret) {
      problems.push(`Service ${service} needs the managed database login for its database aliases, but ${key} is also configured separately. Remove that separate setting or choose a different name for it.`);
    }
  }
  return problems;
}
