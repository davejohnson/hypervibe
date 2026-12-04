import { EMAIL_MANAGED_ENV_KEYS, type EnvironmentSpec } from '../spec/spec.schema.js';
import { recaptchaReservedNames } from '../spec/recaptcha.js';
import { CACHE_ENV_KEYS } from './cache-env.js';
import { DATABASE_ENV_KEYS, databaseEnvAliasKeys } from './database-env.js';
import { queueEnvVarSuffix } from './queue-env.js';
import { storageEnvKeys } from './storage-plan.service.js';
import { stripeManagedEnvKeys } from './stripe-env.service.js';

/** Runtime inputs owned by the environment’s declared infrastructure and integrations. */
export function declaredInfrastructureKeys(environment: EnvironmentSpec, gitRemote?: string | null): Set<string> {
  const queues = Object.keys(environment.queues ?? {});
  const storage = Object.keys(environment.storage ?? {})[0];
  return new Set([
    ...databaseEnvAliasKeys(environment),
    ...stripeManagedEnvKeys(environment),
    ...(environment.email?.enabled ? EMAIL_MANAGED_ENV_KEYS : []),
    ...(environment.database ? DATABASE_ENV_KEYS : []),
    ...(environment.cache ? CACHE_ENV_KEYS : []),
    ...(queues.length ? ['QUEUE_BACKEND', 'QUEUE_NAMES', ...queues.flatMap(name => {
      const suffix = queueEnvVarSuffix(name);
      return [`QUEUE_TOPIC_${suffix}`, `QUEUE_SUBSCRIPTION_${suffix}`];
    })] : []),
    ...(storage ? storageEnvKeys(storage) : []),
    ...(gitRemote ? ['HYPERVIBE_SOURCE_REPO_URL', 'HYPERVIBE_SOURCE_REVISION', 'HYPERVIBE_GITHUB_TOKEN'] : []),
  ]);
}

/** Names owned by infrastructure, including live credentials that can outlast their declarations. */
export function protectedRuntimeKeys(env: EnvironmentSpec): Set<string> {
  return new Set([...declaredInfrastructureKeys(env), ...recaptchaReservedNames(env)]);
}
