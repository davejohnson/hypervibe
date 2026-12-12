import { deploymentAdmissionSpec } from '../../../templates/managed-ci/deployment-admission.mjs';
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
  environmentName: string,
  relevantGitHubEnvironments: Set<string>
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
    const matchedEnvironments = Array.isArray(githubActions.environments)
      ? githubActions.environments
          .filter((entry): entry is string => typeof entry === 'string' && relevantGitHubEnvironments.has(entry.toLowerCase()))
          .sort((left, right) => left < right ? -1 : left > right ? 1 : 0)
      : [];
    if (repository || matchedEnvironments.length > 0) {
      projected.githubActions = {
        ...(repository ? { repository: true } : {}),
        ...(matchedEnvironments.length > 0 ? { environments: matchedEnvironments } : {}),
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
  const environmentRecord = asRecord(environment);
  if (!environmentRecord) {
    throw new Error(`Spec has no environment "${environmentName}".`);
  }
  const relevantGitHubEnvironments = new Set([environmentName.toLowerCase()]);
  const iosSigningEnv = asRecord(environmentRecord.ios)?.signingEnvironment;
  if (typeof iosSigningEnv === 'string' && iosSigningEnv.trim()) {
    relevantGitHubEnvironments.add(iosSigningEnv.trim().toLowerCase());
  }

  const applicableSecrets = Object.fromEntries(
    Object.entries(asRecord(spec.secrets) ?? {})
      .filter(([, value]) => {
        const environmentsForSecret = asRecord(value)?.environments;
        return Array.isArray(environmentsForSecret) && environmentsForSecret.includes(environmentName);
      })
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, value]) => [key, projectSecrets ? projectSecretForEnvironment(value, environmentName, relevantGitHubEnvironments) : value])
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

/** Only for forward GitHub releases. Historical evidence and rollback still hash the exact source. */
export function deploymentAdmissionHash(spec: DeploymentContractSpec, environmentName: string): string {
  return environmentDeploymentContractHash(deploymentAdmissionSpec(spec, environmentName), environmentName);
}

export function deploymentAdmissionHashForApply(spec: ProjectSpec, environmentName: string): string {
  return deploymentAdmissionHash(sourceSpecForApply(spec), environmentName);
}

export function matchesGitHubAppliedHash(hash: string | null | undefined, spec: ProjectSpec, environmentName: string): boolean {
  const source = sourceSpecForApply(spec);
  return matchesEnvironmentDeploymentContractHash(hash, source, environmentName) || hash === deploymentAdmissionHash(source, environmentName);
}

export function workflowSupportsScopedContractHash(workflowContent: string): boolean {
  return workflowContent.includes('legacyDeploymentContractFingerprint');
}

export function isLegacyContractHashWorkflow(workflowContent: string): boolean {
  return workflowContent.includes('deploymentContractFingerprint')
    && !workflowSupportsScopedContractHash(workflowContent);
}
