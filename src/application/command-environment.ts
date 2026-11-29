import { githubActionsCanonicalEnvironment } from '../domain/spec/devops-selection.js';
import { githubCanonicalEnvironment } from '../domain/services/github-infrastructure.service.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';

/** Select the same environment for a plan and for checking its production source. */
export function commandEnvironment(spec: ProjectSpec, requested?: string, scope?: string): string {
  const selected = requested?.trim() || (scope === 'repository' && githubCanonicalEnvironment(spec));
  if (selected) return selected;
  return Object.keys(spec.environments).length === 0 ? githubActionsCanonicalEnvironment(spec) ?? 'staging' : 'staging';
}
