import type { ProjectSpec } from '../spec/spec.schema.js';
import {
  resolveEnvironmentWorkloadAccess,
  WORKLOAD_ACCESS_ISOLATION_PROVIDERS,
  workloadReadersForSecret,
  workloadReceivesSecret,
} from './workload-access.js';

/**
 * Hosting providers that inject a declared secret only into its named services.
 * Every other provider gives an environment's secrets to all of its services, so
 * a secret that names services is refused there instead of reaching all of them.
 */
export const SECRET_SERVICE_SCOPE_PROVIDERS: readonly string[] = WORKLOAD_ACCESS_ISOLATION_PROVIDERS;

/** Federation supplies identity settings, not a stored application secret. */
export function secretServicesFor(spec: Pick<ProjectSpec, 'environments' | 'secrets'>, environmentName: string, key: string): string[] {
  return workloadReadersForSecret(spec, environmentName, key);
}

/** Migrated values are also app secrets, even when they were never declared in the destination spec. */
export function secretTargetsService(spec: Pick<ProjectSpec, 'environments' | 'secrets'>, environmentName: string, key: string,
  service: string, source: 'app' | 'connection' | 'federation'): boolean {
  return workloadReceivesSecret(spec, environmentName, key, service, source);
}

/** Secrets that name services in an environment whose hosting cannot limit them. Any entry must block planning. */
export function secretServiceScopeProblems(spec: Pick<ProjectSpec, 'environments' | 'secrets'>, environmentName: string): string[] {
  return resolveEnvironmentWorkloadAccess(spec, environmentName).problems
    .filter((problem) => problem.code === 'unsupported_provider')
    .map((problem) => problem.message)
    .sort();
}
