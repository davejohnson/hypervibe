import type { ProjectSpec } from '../spec/spec.schema.js';
import { secretServiceScopeProblems, secretServicesFor } from './secret-service-scope.js';

export function credentialRuntimeServices(spec: ProjectSpec, environment: string, variable: string): string[] {
  const desired = spec.environments[environment];
  if (!desired) return [];
  // Callers on a provider that cannot limit a secret to named services must stop, not widen it.
  const unsupported = secretServiceScopeProblems(spec, environment).find(problem => problem.startsWith(`Secret ${variable} `));
  if (unsupported) throw new Error(unsupported);
  return secretServicesFor(spec, environment, variable);
}
