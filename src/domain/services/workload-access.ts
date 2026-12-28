import type { EnvironmentSpec, ProjectSpec } from '../spec/spec.schema.js';
import { databaseEnvAliasKeys } from './database-env.js';
import { ENGINE_DATABASE_URL_KEY } from './engine-secret-id.js';
import { gcpReleaseServiceName, S3_COMPATIBLE_SECRET_KEYS } from './gcp-runtime-env.js';
import { BUILD_TOKEN_KEYS } from './runtime-env-policy.js';

/**
 * Hosting providers that enforce per-service secret isolation at runtime.
 * Every other provider delivers an environment's secrets to all workloads, so
 * service-scoped secrets are refused there rather than silently widened.
 */
export const WORKLOAD_ACCESS_ISOLATION_PROVIDERS: readonly string[] = ['cloudrun', 'aws', 'azure'];

const MANAGED_CACHE_URL_KEY = 'REDIS_URL';
const BUILD_TOKEN_KEY_SET: ReadonlySet<string> = new Set(BUILD_TOKEN_KEYS);

export type WorkloadIdentityReason = 'explicit' | 'scoped-secret' | 'federated-credential';

export type WorkloadIdentityKind =
  | { readonly kind: 'shared' }
  | { readonly kind: 'dedicated'; readonly reasons: readonly WorkloadIdentityReason[] };

export type WorkloadIsolationMode =
  | 'shared'
  | 'gcp-project-exclusions'
  | 'gcp-per-secret'
  | 'aws-task-roles'
  | 'azure-managed-identities';

export interface WorkloadManagedConnections {
  readonly database: boolean;
  readonly cache: boolean;
  readonly s3Storage: readonly string[];
  readonly nativeStorage: readonly string[];
}

export interface WorkloadAccessEntry {
  readonly name: string;
  readonly workloadKind: 'web' | 'worker' | 'cron';
  readonly identity: WorkloadIdentityKind;
  /** Declared stored runtime app secrets (non-federated, non-build-token) reaching this workload. */
  readonly storedAppSecrets: readonly string[];
  /** Migrated/imported non-build, non-alias secrets reaching this workload. */
  readonly importedAppSecrets: readonly string[];
  /** Explicit runtime app-secret allowlist when declared (`gcpRuntimeAppSecrets`). */
  readonly appSecretSelection?: readonly string[];
  /** Declared federated credentials targeting this workload. */
  readonly federatedCredentials: readonly string[];
  /** Managed resource connections wired into this workload. */
  readonly managedConnections: WorkloadManagedConnections;
  readonly isReleaseCommandOwner: boolean;
}

export interface ReleaseJobAccessEntry {
  readonly inheritedFrom: string;
  readonly identity: WorkloadIdentityKind;
  readonly storedAppSecrets: readonly string[];
  readonly importedAppSecrets: readonly string[];
  readonly managedConnections: WorkloadManagedConnections;
}

export type WorkloadAccessProblemCode =
  | 'unsupported_provider'
  | 'mixed_gcp_grant_modes'
  | 'on_demand_worker_isolation'
  | 'dedicated_identity_constraint'
  | 'invalid_app_secret_selection'
  | 'secret_id_collision';

export interface WorkloadAccessProblem {
  readonly code: WorkloadAccessProblemCode;
  readonly message: string;
  readonly path?: readonly (string | number)[];
  readonly secretKey?: string;
}

export interface EnvironmentWorkloadAccess {
  readonly environmentName: string;
  readonly provider: string;
  readonly isolationMode: WorkloadIsolationMode;
  readonly workloads: Readonly<Record<string, WorkloadAccessEntry>>;
  readonly dedicatedWorkloads: readonly string[];
  /** Declared stored (non-federated) secrets with explicit `services` restriction: key -> sorted service names. */
  readonly scopedStoredSecrets: Readonly<Record<string, readonly string[]>>;
  /** Complete reader map for every declared secret in this environment (stored + federated). */
  readonly secretReaders: Readonly<Record<string, readonly string[]>>;
  readonly releaseJob?: ReleaseJobAccessEntry;
  readonly problems: readonly WorkloadAccessProblem[];
}

export interface WorkloadAccessOptions {
  /** Keys imported from a migration source (filtered for aliases, removals, and build tokens). */
  readonly importedSecrets?: readonly string[];
  /** Keys queued to be imported during an active migration copy. */
  readonly pendingImportedSecrets?: readonly string[];
  /**
   * Normalizes `(environmentName, key)` into a cloud secret container ID
   * (for example `engineSecretId` on GCP). When supplied, checks upfront for
   * container-ID collisions whenever workload or secret isolation is active.
   */
  readonly secretContainerId?: (environmentName: string, key: string) => string;
}

interface WorkloadServiceLike {
  readonly workloadKind?: 'web' | 'worker' | 'cron';
  readonly gcpRuntimeIdentity?: 'dedicated';
  readonly gcpRuntimeAppSecrets?: readonly string[];
  readonly onDemand?: unknown;
  readonly mode?: string;
  readonly databaseEnvAliases?: Readonly<Record<string, unknown>>;
}

interface WorkloadStorageLike {
  readonly access?: string;
  readonly injectInto?: readonly string[];
}

interface WorkloadEnvironmentLike {
  readonly hosting: {
    readonly provider: string;
    readonly gcpRuntimeSecretGrants?: string;
  };
  readonly services: Readonly<Record<string, WorkloadServiceLike | undefined>>;
  readonly database?: unknown;
  readonly cache?: unknown;
  readonly storage?: Readonly<Record<string, WorkloadStorageLike | undefined>>;
  readonly migrations?: { readonly mode?: string; readonly command?: string };
  readonly removeEnvVars?: readonly string[];
}

interface WorkloadSecretLike {
  readonly ownership?: string;
  readonly provider?: string;
  readonly environments: readonly string[];
  readonly services?: readonly string[];
}

export interface WorkloadAccessSpec {
  readonly environments: Readonly<Record<string, WorkloadEnvironmentLike | undefined>>;
  /** Absent in partial specs some callers construct; treated as empty. */
  readonly secrets?: Readonly<Record<string, WorkloadSecretLike | undefined>>;
}

function isBuildToken(key: string): boolean {
  return BUILD_TOKEN_KEY_SET.has(key);
}

/**
 * Whether a secret key from a given delivery source reaches a specific service
 * in an environment. Single source of truth used by both the environment
 * resolver and direct key-level projections (including undeclared migrated keys).
 */
export function workloadReceivesSecret(
  spec: WorkloadAccessSpec,
  environmentName: string,
  key: string,
  serviceName: string,
  source: 'app' | 'connection' | 'federation'
): boolean {
  const environment = spec.environments[environmentName];
  // On engine-managed clouds, package build tokens are mounted only into image builds, never runtime containers.
  if (source === 'app' && isBuildToken(key) && environment && WORKLOAD_ACCESS_ISOLATION_PROVIDERS.includes(environment.hosting.provider)) {
    return false;
  }
  const declared = spec.secrets?.[key];
  if (declared?.services && declared.environments.includes(environmentName) && !declared.services.includes(serviceName)) {
    return false;
  }
  const selected = environment?.services[serviceName]?.gcpRuntimeAppSecrets;
  return source !== 'app' || selected === undefined || selected.includes(key);
}

/**
 * Sorted service names in `environmentName` that receive `key`. Works for
 * declared stored secrets, federated credentials, and undeclared migrated keys.
 */
export function workloadReadersForSecret(
  spec: WorkloadAccessSpec,
  environmentName: string,
  key: string
): string[] {
  const all = Object.keys(spec.environments[environmentName]?.services ?? {});
  const source = spec.secrets?.[key]?.ownership === 'federated' ? 'federation' : 'app';
  return all.filter((service) => workloadReceivesSecret(spec, environmentName, key, service, source)).sort();
}

/**
 * Validate service-level `gcpRuntimeIdentity` constraints for one environment
 * (shared between `resolveEnvironmentWorkloadAccess` and `spec.schema.ts`).
 */
export function gcpDedicatedIdentitySchemaProblems(
  environment: WorkloadEnvironmentLike
): WorkloadAccessProblem[] {
  const releaseOwner = gcpReleaseServiceName(environment as EnvironmentSpec);
  const problems: WorkloadAccessProblem[] = [];
  for (const [serviceName, service] of Object.entries(environment.services)) {
    if (!service?.gcpRuntimeIdentity) continue;
    if (
      environment.hosting.provider !== 'cloudrun'
      || !environment.hosting.gcpRuntimeSecretGrants
      || service.onDemand
      || service.mode === 'on-demand'
      || releaseOwner === serviceName
    ) {
      problems.push({
        code: 'dedicated_identity_constraint',
        path: ['services', serviceName, 'gcpRuntimeIdentity'],
        message: 'A dedicated Google identity requires per-secret grants and a Cloud Run workload that neither runs on demand nor shares its identity with the release job.',
      });
    }
  }
  return problems;
}

/**
 * Validate `gcpRuntimeAppSecrets` declarations for one environment
 * (shared between `resolveEnvironmentWorkloadAccess` and `spec.schema.ts`).
 */
export function gcpAppSecretSelectionSchemaProblems(
  spec: WorkloadAccessSpec,
  environmentName: string
): WorkloadAccessProblem[] {
  const environment = spec.environments[environmentName];
  if (!environment) return [];
  const secrets = spec.secrets ?? {};
  const problems: WorkloadAccessProblem[] = [];
  for (const [serviceName, service] of Object.entries(environment.services)) {
    if (service?.gcpRuntimeAppSecrets === undefined) continue;
    const basePath: readonly (string | number)[] = ['environments', environmentName, 'services', serviceName, 'gcpRuntimeAppSecrets'];
    if (!service.gcpRuntimeIdentity) {
      problems.push({
        code: 'invalid_app_secret_selection',
        path: basePath,
        message: 'Selecting app secrets requires a dedicated Google service account.',
      });
    }
    for (const [index, key] of service.gcpRuntimeAppSecrets.entries()) {
      const secret = Object.hasOwn(secrets, key) ? secrets[key] : undefined;
      if (!secret || secret.ownership === 'federated' || !secret.environments.includes(environmentName) || isBuildToken(key)) {
        problems.push({
          code: 'invalid_app_secret_selection',
          path: [...basePath, index],
          secretKey: key,
          message: `Select a stored runtime secret declared for ${environmentName}. Build tokens and federated credentials are separate.`,
        });
      }
    }
  }
  return problems;
}

/**
 * Validate service-scoped federated credential constraints on Cloud Run
 * (shared with `spec.schema.ts`).
 */
export function gcpFederatedServiceScopeProblems(
  environment: WorkloadEnvironmentLike,
  environmentName: string,
  secretKey: string,
  services: readonly string[]
): WorkloadAccessProblem[] {
  if (environment.hosting.provider !== 'cloudrun') return [];
  const problems: WorkloadAccessProblem[] = [];
  if (environment.hosting.gcpRuntimeSecretGrants && services.some((name) => !environment.services[name]?.gcpRuntimeIdentity)) {
    problems.push({
      code: 'mixed_gcp_grant_modes',
      path: ['secrets', secretKey, 'services'],
      secretKey,
      message: `Federated credential "${secretKey}" cannot be combined with gcpRuntimeSecretGrants in "${environmentName}" until each named service declares gcpRuntimeIdentity="dedicated".`,
    });
  }
  for (const serviceName of services) {
    const service = environment.services[serviceName];
    if (service?.workloadKind === 'worker' && service.onDemand) {
      problems.push({
        code: 'on_demand_worker_isolation',
        path: ['secrets', secretKey, 'services'],
        secretKey,
        message: `federated credential "${secretKey}" names "${serviceName}", an on-demand worker in "${environmentName}". Its waker must act as the worker's identity, which Hypervibe cannot isolate yet. Name another service or remove onDemand`,
      });
    }
  }
  return problems;
}

/**
 * Resolve the complete workload identity, secret delivery, managed connection,
 * federation, release-job inheritance, and secret-container collision policy
 * for one environment.
 *
 * Pure domain function: makes no network, database, or filesystem calls and
 * delegates provider-specific IAM/role/vault syntax to provider adapters.
 */
export function resolveEnvironmentWorkloadAccess(
  spec: Pick<ProjectSpec, 'environments' | 'secrets'> | WorkloadAccessSpec,
  environmentName: string,
  options?: WorkloadAccessOptions
): EnvironmentWorkloadAccess {
  const environment = spec.environments[environmentName];
  if (!environment) {
    return {
      environmentName,
      provider: '',
      isolationMode: 'shared',
      workloads: {},
      dedicatedWorkloads: [],
      scopedStoredSecrets: {},
      secretReaders: {},
      problems: [],
    };
  }

  const provider = environment.hosting.provider;
  const serviceNames = Object.keys(environment.services).sort((a, b) => a.localeCompare(b));
  const declaredSecrets = Object.entries(spec.secrets ?? {})
    .filter((entry): entry is [string, WorkloadSecretLike] => Boolean(entry[1] && entry[1].environments.includes(environmentName)))
    .sort(([a], [b]) => a.localeCompare(b));

  const scopedStoredSecretsEntries: Array<[string, string[]]> = [];
  const storedNamedServices = new Set<string>();
  const federatedNamedServices = new Set<string>();
  const allScopedEntries: Array<[string, readonly string[]]> = [];

  for (const [key, secret] of declaredSecrets) {
    if (!secret.services) continue;
    allScopedEntries.push([key, secret.services]);
    if (secret.ownership === 'federated') {
      // AWS cannot host native Gemini Vertex AI federation; ignore Gemini for AWS role isolation.
      if (provider !== 'aws' || secret.provider !== 'gemini') {
        for (const service of secret.services) federatedNamedServices.add(service);
      }
    } else {
      const sorted = [...secret.services].sort((a, b) => a.localeCompare(b));
      scopedStoredSecretsEntries.push([key, sorted]);
      for (const service of sorted) storedNamedServices.add(service);
    }
  }
  const scopedStoredSecrets: Record<string, readonly string[]> = Object.fromEntries(scopedStoredSecretsEntries);

  const aliasKeys = WORKLOAD_ACCESS_ISOLATION_PROVIDERS.includes(provider)
    ? databaseEnvAliasKeys(environment as Pick<EnvironmentSpec, 'services'>)
    : new Set<string>();
  const removedVars = new Set(environment.removeEnvVars ?? []);
  // A migrated value must not reappear as an app secret after its slot switches to federation.
  const declaredKeys = new Set(declaredSecrets.map(([key]) => key));
  const declaredStoredRuntimeKeys = declaredSecrets
    .filter(([key, secret]) => secret.ownership !== 'federated' && !isBuildToken(key))
    .map(([key]) => key);
  const declaredFederatedSecrets = declaredSecrets.filter(([, secret]) => secret.ownership === 'federated');
  const filteredImportedKeys = [...new Set(
    (options?.importedSecrets ?? []).filter((key) =>
      !isBuildToken(key) && !aliasKeys.has(key) && !removedVars.has(key) && !declaredKeys.has(key)
    )
  )].sort((a, b) => a.localeCompare(b));

  const releaseOwner = gcpReleaseServiceName(environment as EnvironmentSpec);
  const workloads: Record<string, WorkloadAccessEntry> = {};
  const dedicatedWorkloads: string[] = [];

  for (const serviceName of serviceNames) {
    const service = environment.services[serviceName]!;
    const reasons: WorkloadIdentityReason[] = [];
    if (service.gcpRuntimeIdentity) reasons.push('explicit');
    if (storedNamedServices.has(serviceName)) reasons.push('scoped-secret');
    if (federatedNamedServices.has(serviceName)) reasons.push('federated-credential');

    const identity: WorkloadIdentityKind = reasons.length
      ? { kind: 'dedicated', reasons }
      : { kind: 'shared' };
    if (identity.kind === 'dedicated') dedicatedWorkloads.push(serviceName);

    const storedAppSecrets = declaredStoredRuntimeKeys.filter((key) =>
      workloadReceivesSecret(spec, environmentName, key, serviceName, 'app')
    );
    const importedAppSecrets = filteredImportedKeys.filter((key) =>
      workloadReceivesSecret(spec, environmentName, key, serviceName, 'app')
    );
    const federatedCredentials = declaredFederatedSecrets
      .filter(([, secret]) => !secret.services || secret.services.includes(serviceName))
      .map(([key]) => key);

    const s3Storage: string[] = [];
    const nativeStorage: string[] = [];
    for (const [storageName, storage] of Object.entries(environment.storage ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
      if (!storage?.injectInto?.includes(serviceName)) continue;
      if (storage.access === 's3') s3Storage.push(storageName);
      else nativeStorage.push(storageName);
    }

    workloads[serviceName] = {
      name: serviceName,
      workloadKind: service.workloadKind ?? 'web',
      identity,
      storedAppSecrets,
      importedAppSecrets,
      ...(service.gcpRuntimeAppSecrets !== undefined ? { appSecretSelection: [...service.gcpRuntimeAppSecrets] } : {}),
      federatedCredentials,
      managedConnections: {
        database: Boolean(environment.database),
        cache: Boolean(environment.cache),
        s3Storage,
        nativeStorage,
      },
      isReleaseCommandOwner: releaseOwner === serviceName,
    };
  }

  const secretReaders: Record<string, readonly string[]> = Object.fromEntries(
    declaredSecrets.map(([key]) => [key, workloadReadersForSecret(spec, environmentName, key)] as const)
  );

  const ownerWorkload = releaseOwner ? workloads[releaseOwner] : undefined;
  const releaseJob: ReleaseJobAccessEntry | undefined = ownerWorkload
    ? {
      inheritedFrom: ownerWorkload.name,
      identity: ownerWorkload.identity,
      storedAppSecrets: ownerWorkload.storedAppSecrets,
      importedAppSecrets: ownerWorkload.importedAppSecrets,
      managedConnections: ownerWorkload.managedConnections,
    }
    : undefined;

  const hasScopedSecrets = scopedStoredSecretsEntries.length > 0;
  let isolationMode: WorkloadIsolationMode = 'shared';
  if (provider === 'cloudrun') {
    if (dedicatedWorkloads.length > 0 || hasScopedSecrets) {
      const usesPerSecret = Boolean(environment.hosting.gcpRuntimeSecretGrants)
        || dedicatedWorkloads.some((name) => Boolean(environment.services[name]?.gcpRuntimeIdentity));
      isolationMode = usesPerSecret ? 'gcp-per-secret' : 'gcp-project-exclusions';
    }
  } else if (provider === 'aws' && dedicatedWorkloads.length > 0) {
    isolationMode = 'aws-task-roles';
  } else if (provider === 'azure' && dedicatedWorkloads.length > 0) {
    isolationMode = 'azure-managed-identities';
  }

  const problems: WorkloadAccessProblem[] = [];

  if (!WORKLOAD_ACCESS_ISOLATION_PROVIDERS.includes(provider)) {
    for (const [key] of allScopedEntries) {
      problems.push({
        code: 'unsupported_provider',
        secretKey: key,
        message: `Secret ${key} is limited to named services, which hosting provider "${provider}" does not support yet: every service in ${environmentName} would receive it. Remove "services" from the secret or host ${environmentName} on Google Cloud, AWS or Azure.`,
      });
    }
  }

  if (provider === 'cloudrun' && (hasScopedSecrets || dedicatedWorkloads.length > 0)) {
    if (
      environment.hosting.gcpRuntimeSecretGrants
      && (hasScopedSecrets || dedicatedWorkloads.some((service) => !environment.services[service]?.gcpRuntimeIdentity))
    ) {
      const keys = allScopedEntries.map(([key]) => key);
      problems.push({
        code: 'mixed_gcp_grant_modes',
        message: `${environmentName} sets gcpRuntimeSecretGrants, which grants each secret to the shared runtime identity. It cannot be combined with secrets limited to named services (${keys.join(', ')}). Remove one of the two.`,
      });
    }
    for (const service of dedicatedWorkloads) {
      const declared = environment.services[service];
      if (declared?.workloadKind === 'worker' && declared.onDemand) {
        const keys = allScopedEntries.filter(([, services]) => services.includes(service)).map(([key]) => key);
        if (keys.length) {
          problems.push({
            code: 'on_demand_worker_isolation',
            message: `${keys.join(', ')} ${keys.length === 1 ? 'is' : 'are'} limited to ${service}, an on-demand worker. Its waker must act as the worker's identity, which Hypervibe cannot isolate yet. Remove ${service} from "services" or remove its onDemand setting.`,
          });
        }
      }
    }
  }

  problems.push(...gcpDedicatedIdentitySchemaProblems(environment));
  problems.push(...gcpAppSecretSelectionSchemaProblems(spec, environmentName));

  // Upfront secret container ID collision check whenever workload/secret isolation,
  // per-secret runtime grants, or build-only package tokens are present.
  const hasAppSecretSelection = Object.values(environment.services).some((service) => service?.gcpRuntimeAppSecrets !== undefined);
  if (options?.secretContainerId) {
    const importedForCollision = (options.importedSecrets ?? []).filter((key) => !aliasKeys.has(key) && !removedVars.has(key));
    const appKeys = new Set<string>([
      ...declaredSecrets
        .filter(([, secret]) => secret.ownership !== 'federated')
        .map(([key]) => key),
      ...importedForCollision,
      ...(options.pendingImportedSecrets ?? []),
    ]);
    const hasBuildToken = [...appKeys].some(isBuildToken);
    const requiresCollisionCheck =
      hasAppSecretSelection
      || dedicatedWorkloads.length > 0
      || hasScopedSecrets
      || Boolean(environment.hosting.gcpRuntimeSecretGrants)
      || hasBuildToken;
    if (requiresCollisionCheck) {
      const keys = [...appKeys];
      if (environment.database) keys.push(ENGINE_DATABASE_URL_KEY);
      if (environment.cache) keys.push(MANAGED_CACHE_URL_KEY);
      for (const [name, storage] of Object.entries(environment.storage ?? {})) {
        if (storage?.access === 's3') {
          keys.push(...S3_COMPATIBLE_SECRET_KEYS.map((key) => `${name}_${key}`));
        }
      }
      const seen = new Map<string, string>();
      const secretLabel = provider === 'cloudrun' ? 'Google secret' : 'cloud secret';
      for (const key of keys) {
        const id = options.secretContainerId(environmentName, key);
        const other = seen.get(id);
        if (other) {
          const involvesBuildToken = isBuildToken(other) || isBuildToken(key);
          const pair = other === key ? `The app setting ${key} and a managed connection` : `${other} and ${key}`;
          problems.push({
            code: 'secret_id_collision',
            secretKey: key,
            message: involvesBuildToken
              ? `${pair} use the same ${secretLabel}, which would expose a build-only package token to running services. Rename the conflicting runtime secret.`
              : `${pair} use the same ${secretLabel}. Give each app secret a distinct name before limiting service access.`,
          });
          break;
        }
        seen.set(id, key);
      }
    }
  }

  return {
    environmentName,
    provider,
    isolationMode,
    workloads,
    dedicatedWorkloads,
    scopedStoredSecrets,
    secretReaders,
    ...(releaseJob ? { releaseJob } : {}),
    problems,
  };
}
