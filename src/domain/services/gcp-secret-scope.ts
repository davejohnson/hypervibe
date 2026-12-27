import { createHash } from 'node:crypto';
import type { ProjectSpec } from '../spec/spec.schema.js';
import { engineSecretId } from './engine-secret-id.js';

/**
 * Google Cloud access boundary for secrets limited to named services.
 *
 * Project setup gives the shared runtime identity Secret Accessor on the whole
 * project, so leaving a secret out of a service's environment does not stop that
 * service reading it through the Secret Manager API. A limited secret is a real
 * boundary only when:
 *   - every service it names runs as its own service account, and
 *   - every other identity's project-wide Secret Accessor grant carries a
 *     condition that excludes the secret.
 * Both are project IAM, which only an administrator can change, so they live in
 * one reviewed project-setup contribution. This module is its pure description.
 */
export const GCP_SECRET_SCOPE_CONTRIBUTION = 'prepare-secret-scope';

type ScopeSpec = Pick<ProjectSpec, 'environments' | 'secrets'>;

/** Declared secrets that name services in this environment: key -> sorted service names. */
export function gcpScopedSecrets(spec: ScopeSpec, environmentName: string): Record<string, string[]> {
  return Object.fromEntries(Object.entries(spec.secrets ?? {})
    .filter(([, secret]) => secret.ownership !== 'federated' && secret.services && secret.environments.includes(environmentName))
    .map(([key, secret]) => [key, [...secret.services!].sort()] as const)
    .sort(([a], [b]) => a.localeCompare(b)));
}

/** A service can own its account before an external provider binds a credential to it. */
export function gcpScopedServices(spec: ScopeSpec, environmentName: string): string[] {
  const declared = spec.environments[environmentName]?.services ?? {};
  const named = new Set([
    ...Object.values(gcpScopedSecrets(spec, environmentName)).flat(),
    ...Object.values(spec.secrets ?? {})
      .filter((secret) => secret.ownership === 'federated' && secret.services && secret.environments.includes(environmentName))
      .flatMap((secret) => secret.services ?? []),
  ]);
  return Object.keys(declared).filter(service => declared[service]?.gcpRuntimeIdentity || named.has(service)).sort();
}

/** Service account id (6-30 characters) for one service of one environment. */
export function gcpServiceIdentityAccountId(environmentName: string, service: string): string {
  const slug = `${environmentName}-${service}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 18).replace(/-+$/g, '');
  const hash = createHash('sha256').update(`${environmentName}/${service}`).digest('hex').slice(0, 8);
  return `hv-${slug || 'svc'}-${hash}`;
}

export function gcpServiceIdentityEmail(gcpProjectId: string, environmentName: string, service: string): string {
  return `${gcpServiceIdentityAccountId(environmentName, service)}@${gcpProjectId}.iam.gserviceaccount.com`;
}

/** Limited-secret shapes the Google Cloud boundary cannot cover. Any entry must block planning. */
export function gcpSecretScopeProblems(spec: ScopeSpec, environmentName: string): string[] {
  const environment = spec.environments[environmentName];
  if (!environment || environment.hosting.provider !== 'cloudrun') return [];
  const scoped = gcpScopedSecrets(spec, environmentName);
  const scopedServices = gcpScopedServices(spec, environmentName);
  if (!Object.keys(scoped).length && !scopedServices.length) return [];
  const problems: string[] = [];
  const allScopedEntries = Object.entries(spec.secrets ?? {})
    .filter(([, secret]) => secret.services && secret.environments.includes(environmentName))
    .map(([key, secret]) => [key, secret.services!] as const)
    .sort(([a], [b]) => a.localeCompare(b));
  if (environment.hosting.gcpRuntimeSecretGrants && (Object.keys(scoped).length || scopedServices.some(service => !environment.services[service]?.gcpRuntimeIdentity))) {
    const keys = allScopedEntries.map(([key]) => key);
    problems.push(`${environmentName} sets gcpRuntimeSecretGrants, which grants each secret to the shared runtime identity. It cannot be combined with secrets limited to named services (${keys.join(', ')}). Remove one of the two.`);
  }
  for (const service of scopedServices) {
    const declared = environment.services[service] as { workloadKind?: string; onDemand?: unknown } | undefined;
    if (declared?.workloadKind === 'worker' && declared.onDemand) {
      const keys = allScopedEntries.filter(([, services]) => services.includes(service)).map(([key]) => key);
      problems.push(`${keys.join(', ')} ${keys.length === 1 ? 'is' : 'are'} limited to ${service}, an on-demand worker. Its waker must act as the worker's identity, which Hypervibe cannot isolate yet. Remove ${service} from "services" or remove its onDemand setting.`);
    }
  }
  return problems.sort();
}

/** What one workload was last known to run as and to reference, read from a refreshed plan or a completed apply. */
export interface GcpAppliedWorkload { identity: string; secretIds: string[] }

export interface GcpSecretScopeEnvironment {
  name: string;
  /** Workloads bound in this environment (services, workers, jobs and the release command). */
  boundWorkloads: string[];
  /** Local evidence per workload; a bound workload without it may hold any secret the environment has created. */
  applied: Record<string, GcpAppliedWorkload>;
  /**
   * Secret containers the environment's engine has created or attempted (recorded before each create).
   * A secret outside this list has never existed here, so no workload can hold it. Undefined: not known.
   */
  trackedSecretIds?: string[];
}

export interface GcpSecretScopeIdentity {
  environment: string;
  service: string;
  accountId: string;
  email: string;
  /** Secret ids this identity's project-wide Secret Accessor grant excludes. */
  excludedSecretIds: string[];
}

/** The reviewed content of the project-setup contribution, without Google's project number. */
export interface GcpSecretScopeDescriptor {
  /** The environment owns the individual grants. Project setup owns only the service accounts. */
  perSecret?: true;
  gcpProjectId: string;
  runtimeServiceAccountEmail: string;
  identities: GcpSecretScopeIdentity[];
  /** Secret ids the shared runtime identity's project-wide Secret Accessor grant excludes. */
  runtimeExcludedSecretIds: string[];
}

/**
 * The setup this spec needs in one Google Cloud project.
 *
 * An identity is excluded from a limited secret only when no workload known to
 * run as that identity still references it: excluding earlier would stop a
 * running service from starting. `retained` keeps identities an earlier setup
 * created, so a service keeps its identity until the environment stops using it.
 */
export function gcpSecretScopeDescriptor(params: {
  spec: ScopeSpec; gcpProjectId: string; runtimeServiceAccountEmail: string;
  environments: GcpSecretScopeEnvironment[];
  retained?: Array<Pick<GcpSecretScopeIdentity, 'environment' | 'service'>>;
  /** The setup already saved. A missing workload record never widens an exclusion it holds. */
  previous?: Pick<GcpSecretScopeDescriptor, 'identities' | 'runtimeExcludedSecretIds' | 'perSecret'>;
}): GcpSecretScopeDescriptor {
  const { spec, gcpProjectId, runtimeServiceAccountEmail } = params;
  const pairs = new Map<string, { environment: string; service: string }>();
  const modes = new Set<boolean>();
  if (params.previous) modes.add(Boolean(params.previous.perSecret));
  for (const entry of params.retained ?? []) pairs.set(`${entry.environment}/${entry.service}`, { environment: entry.environment, service: entry.service });
  for (const environment of params.environments) {
    for (const service of gcpScopedServices(spec, environment.name)) {
      modes.add(Boolean(spec.environments[environment.name]?.services[service]?.gcpRuntimeIdentity));
      pairs.set(`${environment.name}/${service}`, { environment: environment.name, service });
    }
  }
  if (modes.size > 1) throw new Error('This Google project cannot mix service accounts using individual secret grants with accounts using project-wide secret conditions.');
  const limited = params.environments.flatMap((environment) => Object.entries(gcpScopedSecrets(spec, environment.name))
    .map(([key, services]) => ({ environment, secretId: engineSecretId(environment.name, key), services })));
  /** No workload that runs (or may run) as this identity still references the secret. */
  const alreadyExcluded = (identity: string, shared: boolean, secretId: string) => (shared ? params.previous?.runtimeExcludedSecretIds
    : params.previous?.identities.find((entry) => entry.email === identity)?.excludedSecretIds)?.includes(secretId) === true;
  const released = (identity: string, shared: boolean, secret: typeof limited[number]) => secret.environment.boundWorkloads.every((workload) => {
    const known = secret.environment.applied[workload];
    if (known) return known.identity !== identity || !known.secretIds.includes(secret.secretId);
    // No record for this workload. It may run as the shared identity and hold every secret the environment
    // has created, so the shared identity keeps access to those. Two cases are still certain:
    //  - a secret the environment never created cannot be held by anything;
    //  - an exclusion the saved setup already has was made when nothing held the secret, and no plan
    //    could hand it out since. Lost records must never reopen it.
    if (!shared) return true;
    return secret.environment.trackedSecretIds?.includes(secret.secretId) === false || alreadyExcluded(identity, shared, secret.secretId);
  });
  const identities = [...pairs.values()].map(({ environment, service }) => {
    const email = gcpServiceIdentityEmail(gcpProjectId, environment, service);
    return {
      environment, service, accountId: gcpServiceIdentityAccountId(environment, service), email,
      excludedSecretIds: limited
        .filter((secret) => !(secret.environment.name === environment && secret.services.includes(service)) && released(email, false, secret))
        .map((secret) => secret.secretId).sort(),
    };
  }).sort((a, b) => a.email.localeCompare(b.email));
  if (new Set(identities.map((identity) => identity.accountId)).size !== identities.length) {
    throw new Error('Two services resolve to the same service identity name. Rename one of them.');
  }
  return {
    gcpProjectId, runtimeServiceAccountEmail, identities, ...(modes.has(true) ? { perSecret: true as const } : {}),
    runtimeExcludedSecretIds: limited.filter((secret) => released(runtimeServiceAccountEmail, true, secret)).map((secret) => secret.secretId).sort(),
  };
}

/** Limited secrets whose boundary is not in force under the verified setup, with the reason. */
export function gcpUnlockedSecrets(spec: ScopeSpec, environmentName: string, verified: GcpSecretScopeDescriptor | undefined): string[] {
  return Object.entries(gcpScopedSecrets(spec, environmentName)).filter(([key, services]) => {
    const secretId = engineSecretId(environmentName, key);
    if (!verified?.runtimeExcludedSecretIds.includes(secretId)) return true;
    return verified.identities.some((identity) => !(identity.environment === environmentName && services.includes(identity.service))
      && !identity.excludedSecretIds.includes(secretId));
  }).map(([key]) => key).sort();
}
