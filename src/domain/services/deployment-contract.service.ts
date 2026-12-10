import { canonicalJsonSha256 } from '../../lib/canonical-json.js';
import { readRepoSpecFile } from '../spec/repo-spec-file.js';
import type { ProjectSpec } from '../spec/spec.schema.js';

export const APPLIED_SPEC_HASH_VARIABLE = 'HYPERVIBE_APPLIED_SPEC_HASH';
export const APPLIED_SPEC_HASH_OPERATION = 'githubActionsAppliedSpecHash';

type DeploymentContractSpec = {
  version?: unknown;
  project?: unknown;
  gitRemoteUrl?: unknown;
  runtime?: unknown;
  secrets?: unknown;
  environments?: unknown;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function projectSecretForEnvironment(
  value: unknown,
  environmentName: string
): unknown {
  const secret = asRecord(value);
  if (!secret) return value;
  const projected: Record<string, unknown> = {
    ...secret,
    environments: [environmentName],
  };
  const githubActions = asRecord(secret.githubActions);
  if (githubActions) {
    const repository = githubActions.repository === true;
    const environmentTargeted = Array.isArray(githubActions.environments)
      && githubActions.environments.includes(environmentName);
    if (repository || environmentTargeted) {
      projected.githubActions = {
        ...(repository ? { repository: true } : {}),
        ...(environmentTargeted ? { environments: [environmentName] } : {}),
      };
    } else {
      delete projected.githubActions;
    }
  }
  return projected;
}

function buildEnvironmentDeploymentContract(
  spec: DeploymentContractSpec,
  environmentName: string,
  projectSecrets: boolean
): Record<string, unknown> {
  const environments = asRecord(spec.environments) ?? {};
  const environment = environments[environmentName];
  if (!asRecord(environment)) {
    throw new Error(`Spec has no environment "${environmentName}".`);
  }

  const applicableSecrets = Object.fromEntries(
    Object.entries(asRecord(spec.secrets) ?? {})
      .filter(([, value]) => {
        const environmentsForSecret = asRecord(value)?.environments;
        return Array.isArray(environmentsForSecret) && environmentsForSecret.includes(environmentName);
      })
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, value]) => [key, projectSecrets ? projectSecretForEnvironment(value, environmentName) : value])
  );

  return {
    version: spec.version,
    project: spec.project,
    gitRemoteUrl: spec.gitRemoteUrl ?? null,
    ...(spec.runtime !== undefined ? { runtime: spec.runtime } : {}),
    environmentName,
    environment,
    secrets: applicableSecrets,
  };
}

export function environmentDeploymentContract(
  spec: DeploymentContractSpec,
  environmentName: string
): Record<string, unknown> {
  return buildEnvironmentDeploymentContract(spec, environmentName, true);
}

/** Previous (unprojected) contract kept for upgrade and historical-evidence compatibility. */
export function legacyEnvironmentDeploymentContract(
  spec: DeploymentContractSpec,
  environmentName: string
): Record<string, unknown> {
  return buildEnvironmentDeploymentContract(spec, environmentName, false);
}

export function environmentDeploymentContractHash(
  spec: DeploymentContractSpec,
  environmentName: string
): string {
  return canonicalJsonSha256(environmentDeploymentContract(spec, environmentName));
}

export function legacyEnvironmentDeploymentContractHash(
  spec: DeploymentContractSpec,
  environmentName: string
): string {
  return canonicalJsonSha256(legacyEnvironmentDeploymentContract(spec, environmentName));
}

export function matchesEnvironmentDeploymentContractHash(
  hash: string | null | undefined,
  spec: DeploymentContractSpec,
  environmentName: string
): boolean {
  if (!hash) return false;
  return hash === environmentDeploymentContractHash(spec, environmentName)
    || hash === legacyEnvironmentDeploymentContractHash(spec, environmentName);
}

function sourceSpecForApply(spec: ProjectSpec): DeploymentContractSpec {
  const repoSpec = readRepoSpecFile();
  return (repoSpec?.spec.project === spec.project ? repoSpec.document : spec) as DeploymentContractSpec;
}

/**
 * GitHub Actions hashes the committed JSON document. Use that same raw
 * document when available so schema defaults do not create false mismatches.
 */
export function environmentDeploymentContractHashForApply(
  spec: ProjectSpec,
  environmentName: string
): string {
  return environmentDeploymentContractHash(sourceSpecForApply(spec), environmentName);
}

export function legacyEnvironmentDeploymentContractHashForApply(
  spec: ProjectSpec,
  environmentName: string
): string {
  return legacyEnvironmentDeploymentContractHash(sourceSpecForApply(spec), environmentName);
}

export function matchesEnvironmentDeploymentContractHashForApply(
  hash: string | null | undefined,
  spec: ProjectSpec,
  environmentName: string
): boolean {
  return matchesEnvironmentDeploymentContractHash(hash, sourceSpecForApply(spec), environmentName);
}

export function workflowSupportsScopedContractHash(workflowContent: string): boolean {
  return workflowContent.includes('legacyDeploymentContractFingerprint');
}

export function isLegacyContractHashWorkflow(workflowContent: string): boolean {
  return workflowContent.includes('deploymentContractFingerprint')
    && !workflowSupportsScopedContractHash(workflowContent);
}
