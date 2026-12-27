import type { ProjectSpec } from '../spec/spec.schema.js';
import { resolveEnvironmentWorkloadAccess, workloadReadersForSecret } from './workload-access.js';

export function credentialRuntimeServices(spec: ProjectSpec, environment: string, variable: string): string[] {
  const desired = spec.environments[environment];
  if (!desired) return [];
  // Callers on a provider that cannot limit a secret to named services must stop, not widen it.
  const access = resolveEnvironmentWorkloadAccess(spec, environment);
  const unsupported = access.problems.find((problem) => problem.code === 'unsupported_provider' && problem.secretKey === variable);
  if (unsupported) throw new Error(unsupported.message);
  return access.secretReaders[variable] ? [...access.secretReaders[variable]!] : workloadReadersForSecret(spec, environment, variable);
}
