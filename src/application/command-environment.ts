import { primaryEnvironment } from '../domain/spec/environment-purpose.js';
import { environmentName } from '../domain/spec/environment-names.js';
import { githubActionsCanonicalEnvironment } from '../domain/spec/devops-selection.js';
import { collaborationCanonicalEnvironment, repositoryEnvironment, repositoryEnvironmentGuidance } from '../domain/spec/repository-environment.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';
import { HvError, type SafeNextCall } from './results.js';

/** Start a new review for this destination without carrying over any approvals. */
export function infrastructurePlanCall(project: string, spec: ProjectSpec, key: string): SafeNextCall {
  const env = environmentName(spec.environmentNames, key);
  return { command: 'hv_plan', input: { project, env, scope: 'infrastructure' },
    doing: `preparing a plan for ${env} to review` };
}

/** Launch, release and their checkout checks must choose the same target. */
export function commandEnvironment(spec: ProjectSpec, requested?: string, scope?: string): string {
  if (requested?.trim()) return requested.trim();
  if (scope === 'repository') {
    const owner = collaborationCanonicalEnvironment(spec) ?? repositoryEnvironment(spec);
    if (!owner) throw new HvError('VALIDATION', repositoryEnvironmentGuidance);
    return owner;
  }
  const selected = primaryEnvironment(spec);
  if (selected) return selected;
  if (!Object.keys(spec.environments).length) return githubActionsCanonicalEnvironment(spec) ?? 'repository';
  throw new HvError('VALIDATION', 'This project has several environments and no primary site selected.', {
    details: { environments: Object.keys(spec.environments) },
    hint: 'Use env for this command or save the normal site as primaryEnvironment in the project spec.',
    agentInstruction: { action: 'continue', message: 'Identify the site from the request and existing routes. Retry with its exact environment. Ask which site the user means only if more than one still fits.' },
  });
}
