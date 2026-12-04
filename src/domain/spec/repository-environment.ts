import { primaryEnvironment } from './environment-purpose.js';
import type { Environment } from '../entities/environment.entity.js';
import type { ProjectSpec } from './spec.schema.js';

type Authority = { canonicalEnvironment?: string };
type RepositoryProject = {
  devops?: Authority;
  github?: Authority;
  collaboration?: Authority;
  primaryEnvironment?: string;
  environments: Record<string, { production?: boolean; database?: { resilience?: { restoreDrill?: unknown } } }>;
};

export const repositoryEnvironmentGuidance = 'Select the environment that owns repository settings with devops.canonicalEnvironment or github.canonicalEnvironment in hv_spec.';

function authority(spec: RepositoryProject) {
  return spec.devops ?? spec.github ?? spec.collaboration;
}

/** A scheduled restore drill also declares exactly which environment owns its repository workflow. */
export function repositoryEnvironment(spec: RepositoryProject): string | undefined {
  const declared = authority(spec)?.canonicalEnvironment;
  if (declared) return declared;
  const entries = Object.entries(spec.environments);
  if (!entries.length) return 'repository';
  const drills = entries.filter(([, env]) => env.database?.resilience?.restoreDrill);
  return primaryEnvironment(spec) ?? (drills.length === 1 ? drills[0]![0] : undefined);
}

export function collaborationCanonicalEnvironment(spec: ProjectSpec): string | undefined {
  if (!spec.collaboration || spec.collaboration.enabled === false) return undefined;
  return spec.collaboration.canonicalEnvironment ?? repositoryEnvironment(spec);
}

function ownsRepositoryState(environment: Environment): boolean {
  const bindings = environment.platformBindings;
  const github = bindings.github;
  return bindings.repositoryVariableOwnership !== undefined
    || Boolean(github && typeof github === 'object' && 'delegatedActionsBindings' in github
      && (!Array.isArray(github.delegatedActionsBindings) || github.delegatedActionsBindings.length));
}

/** Local receipts are the evidence for repository ownership. Cloud bindings alone cannot establish it. */
export function repositoryOwnershipIssue(spec: ProjectSpec, installed: Environment[], requestedOwner?: string): string | undefined {
  const owners = installed.filter(ownsRepositoryState);
  if (owners.length > 1) return 'Several environments hold repository ownership records. Resolve the conflicting records before managing repository settings.';
  const owner = owners[0]?.name;
  const declared = authority(spec)?.canonicalEnvironment;
  if (!owner && !declared && installed.length && Object.keys(spec.environments).length > 1) return repositoryEnvironmentGuidance;
  if (owner && (declared && declared !== owner || requestedOwner && requestedOwner !== owner || owner !== 'repository' && !Object.hasOwn(spec.environments, owner)
    || Object.entries(spec.environments).some(([name, env]) => env.database?.resilience?.restoreDrill && name !== owner))) {
    return `Repository ownership is recorded in "${owner}". Keep that environment and its canonicalEnvironment setting.`;
  }
}

/** Reads preserve conflicting specs for inspection and repair. Writes pin the owner before journaling. */
export function retainRepositoryEnvironment(spec: ProjectSpec, installed: Environment[], previous?: ProjectSpec): string | undefined {
  const target = authority(spec);
  if (!target) return;
  const owner = installed.find(ownsRepositoryState)?.name;
  const previousTarget = previous && authority(previous) ? repositoryEnvironment(previous) : undefined;
  const conflict = repositoryOwnershipIssue(spec, installed);
  if (conflict && conflict !== repositoryEnvironmentGuidance) {
    if (previous && target.canonicalEnvironment !== authority(previous)?.canonicalEnvironment) return conflict;
    return;
  }
  if (conflict && previous && authority(previous) && !previousTarget && repositoryEnvironment(spec)) {
    return repositoryEnvironmentGuidance;
  }
  if (!target.canonicalEnvironment) {
    if (owner) target.canonicalEnvironment = owner;
    else if (previousTarget && (previousTarget === 'repository' || Object.hasOwn(spec.environments, previousTarget))) target.canonicalEnvironment = previousTarget;
    else if (!installed.length) target.canonicalEnvironment = repositoryEnvironment(spec) ?? 'repository';
  }
}
