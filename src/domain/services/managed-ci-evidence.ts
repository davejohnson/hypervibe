import { readFileSync } from 'node:fs';
import { normalizeCredentialActivation } from '../../../templates/managed-ci/credential-activation.mjs';

export { normalizeCredentialActivation };

export const MANAGED_CI_RELEASE_EVIDENCE_VERSION = 4;
export const MANAGED_CI_RELEASE_EVIDENCE_FILE = 'hypervibe-server-release.json';

/** Shared generated-runtime source so every managed CI provider hashes the same raw spec contract. */
export const MANAGED_CI_DEPLOYMENT_CONTRACT_RUNTIME_SOURCE = `
function asEvidenceRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function canonicalizeEvidence(value) {
  if (Array.isArray(value)) return value.map(canonicalizeEvidence);
  const record = asEvidenceRecord(value);
  if (!record) return value;
  return Object.fromEntries(
    Object.entries(record)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, child]) => [key, canonicalizeEvidence(child)])
  );
}

function projectSecretForEnvironment(value, environmentName, relevantGitHubEnvironments) {
  const secret = asEvidenceRecord(value);
  if (!secret) return value;
  const projected = { ...secret, environments: [environmentName] };
  const githubActions = asEvidenceRecord(secret.githubActions);
  if (githubActions) {
    const repository = githubActions.repository === true;
    const matchedEnvironments = Array.isArray(githubActions.environments)
      ? githubActions.environments
          .filter((entry) => typeof entry === 'string' && relevantGitHubEnvironments.has(entry.toLowerCase()))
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

function buildDeploymentContractFingerprint(spec, environmentName, projectSecrets) {
  const document = asEvidenceRecord(spec);
  const environment = asEvidenceRecord(document && document.environments)?.[environmentName];
  const environmentRecord = asEvidenceRecord(environment);
  if (!document || !environmentRecord) {
    throw new Error('Hypervibe spec has no environment "' + environmentName + '".');
  }
  const relevantGitHubEnvironments = new Set([environmentName.toLowerCase()]);
  const iosSigningEnv = asEvidenceRecord(environmentRecord.ios)?.signingEnvironment;
  if (typeof iosSigningEnv === 'string' && iosSigningEnv.trim()) {
    relevantGitHubEnvironments.add(iosSigningEnv.trim().toLowerCase());
  }
  const secrets = Object.fromEntries(
    Object.entries(asEvidenceRecord(document.secrets) || {})
      .filter(([, value]) => {
        const environments = asEvidenceRecord(value)?.environments;
        return Array.isArray(environments) && environments.includes(environmentName);
      })
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, value]) => [key, projectSecrets ? projectSecretForEnvironment(value, environmentName, relevantGitHubEnvironments) : value])
  );
  return createHash('sha256').update(JSON.stringify(canonicalizeEvidence({
    version: document.version,
    project: document.project,
    gitRemoteUrl: document.gitRemoteUrl ?? null,
    ...(document.runtime !== undefined ? { runtime: document.runtime } : {}),
    environmentName,
    environment,
    secrets,
  })), 'utf8').digest('hex');
}

function deploymentContractFingerprint(spec, environmentName) {
  return buildDeploymentContractFingerprint(spec, environmentName, true);
}

function legacyDeploymentContractFingerprint(spec, environmentName) {
  return buildDeploymentContractFingerprint(spec, environmentName, false);
}
`.trim();

export function managedCiReleaseArtifactPrefix(environmentName: string): string {
  const environment = environmentName.toLowerCase().replace(/[^a-z0-9-]+/g, '-');
  return `hypervibe-server-release-v${MANAGED_CI_RELEASE_EVIDENCE_VERSION}-${environment}-`;
}

export function managedCiReleaseArtifactName(environmentName: string, sha: string): string {
  return `${managedCiReleaseArtifactPrefix(environmentName)}${sha}`;
}

// One owner for the producer, generated gates, standalone mobile runtime, and
// App Store submission. The producer keeps its original emitted function bytes.
const credentialActivationModule = readFileSync(new URL(
  '../../../templates/managed-ci/credential-activation.mjs', import.meta.url
), 'utf8');
export const MANAGED_CI_CREDENTIAL_ACTIVATION_RUNTIME_SOURCE = normalizeCredentialActivation.toString();
export const MANAGED_CI_CREDENTIAL_ACTIVATION_VALIDATOR_SOURCE = credentialActivationModule
  .replace('export { normalizeCredentialActivation };', '');
