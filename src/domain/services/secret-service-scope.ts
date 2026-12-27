import type { ProjectSpec } from '../spec/spec.schema.js';

/**
 * Hosting providers that inject a declared secret only into its named services.
 * Every other provider gives an environment's secrets to all of its services, so
 * a secret that names services is refused there instead of reaching all of them.
 */
export const SECRET_SERVICE_SCOPE_PROVIDERS: readonly string[] = ['cloudrun', 'aws', 'azure'];

type ScopeSpec = {
  environments: Record<string, { hosting: { provider: string }; services: Record<string, unknown> } | undefined>;
  /** Absent in partial specs some callers build; treated as no declarations. */
  secrets?: Record<string, { environments: string[]; services?: string[] } | undefined>;
};

/** Federation supplies identity settings, not a stored application secret. */
export function secretServicesFor(spec: Pick<ProjectSpec, 'environments' | 'secrets'>, environmentName: string, key: string): string[] {
  const all = Object.keys(spec.environments[environmentName]?.services ?? {});
  const source = spec.secrets?.[key]?.ownership === 'federated' ? 'federation' : 'app';
  return all.filter(service => secretTargetsService(spec, environmentName, key, service, source)).sort();
}

/** Migrated values are also app secrets, even when they were never declared in the destination spec. */
export function secretTargetsService(spec: Pick<ProjectSpec, 'environments' | 'secrets'>, environmentName: string, key: string,
  service: string, source: 'app' | 'connection' | 'federation'): boolean {
  const declared = spec.secrets?.[key];
  if (declared?.services && declared.environments.includes(environmentName) && !declared.services.includes(service)) return false;
  const selected = spec.environments[environmentName]?.services[service]?.gcpRuntimeAppSecrets;
  return source !== 'app' || selected === undefined || selected.includes(key);
}

/** Secrets that name services in an environment whose hosting cannot limit them. Any entry must block planning. */
export function secretServiceScopeProblems(spec: Pick<ProjectSpec, 'environments' | 'secrets'>, environmentName: string): string[] {
  const scope = spec as ScopeSpec;
  const provider = scope.environments[environmentName]?.hosting.provider;
  if (provider === undefined || SECRET_SERVICE_SCOPE_PROVIDERS.includes(provider)) return [];
  return Object.entries(scope.secrets ?? {})
    .filter(([, secret]) => secret?.services && secret.environments.includes(environmentName))
    .map(([key]) => `Secret ${key} is limited to named services, which hosting provider "${provider}" does not support yet: every service in ${environmentName} would receive it. Remove "services" from the secret or host ${environmentName} on Google Cloud, AWS or Azure.`)
    .sort();
}
