import type { PublicationAuditPort } from '../ports/github-workflow-publication.port.js';
import { SpecStore } from '../spec/spec.store.js';
import { removedPushDeployNotice } from './workflow-deploy-notice.js';
import { pendingCredentialOperations } from './runtime-rollout.service.js';
import { prepareGitHubCredentialRollout, observeGitHubCredentialRollout } from '../../adapters/providers/github/github-credential-activation.js';
import { createHash } from 'crypto';
import { ConnectionRepository } from '../../adapters/db/repositories/connection.repository.js';
import { githubPackagePullSetup, githubPackagePullSource } from '../../adapters/providers/github/package-pull.js';
import { EnvironmentRepository } from '../../adapters/db/repositories/environment.repository.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import { parseGitHubRepoFromRemote } from '../../lib/git-remote.js';
import type { GitHubAdapter } from '../../adapters/providers/github/github.adapter.js';
import { providerRegistry } from '../registry/provider.registry.js';
import type { Environment } from '../entities/environment.entity.js';
import type { Project } from '../entities/project.entity.js';
import type { EnvironmentSpec, ProjectSpec } from '../spec/spec.schema.js';
import type { PlanAction } from '../plan/plan.types.js';
import {
  GITHUB_ACTIONS_WORKFLOW_RENDERER_REVISION,
  hasDeploymentAdmissionGate,
  branchDeployWorkflowPath,
  buildBranchDeployWorkflow,
  getGitHubAdapter,
  githubActionsWorkflowInputHash,
  resolveBranchDeployTargets,
  type BranchDeployWorkflow,
} from './github-ops.service.js';
export { githubActionsWorkflowInputHash };
import { missingManagedCiReleaseBindings } from './managed-ci-targets.js';
import {
  IOS_RELEASE_REQUIRED_SECRETS,
  MATCH_SIGNING_REQUIRED_SECRETS,
  iosReleaseWorkflowPath,
  iosBuildCredentialsEnvironment,
} from './ios-release-workflow.service.js';
import { getVerifiedAppStoreConnectCredentials } from './appstore-ops.service.js';
import { proposeGitHubInfrastructureFiles } from './github-infrastructure.service.js';
import { connectionSetupDetails, formatConnectionGuidance, savedGitHubKeyTooNarrowHint } from './connection-guidance.js';
import { resolveExternalDatabaseUrl } from './database-ops.service.js';
import path from 'node:path';
import {
  APPLIED_SPEC_HASH_OPERATION,
  APPLIED_SPEC_HASH_VARIABLE,
  deploymentAdmissionHash,
  deploymentAdmissionHashForApply,
  environmentDeploymentContractHash,
  environmentDeploymentContractHashForApply,
  isLegacyContractHashWorkflow,
  legacyEnvironmentDeploymentContractHash,
  legacyEnvironmentDeploymentContractHashForApply,
} from './deployment-contract.service.js';
import { managedCiReleaseArtifactName } from './managed-ci-evidence.js';

const OPERATION = 'githubActionsDeployBranch';
export const GITHUB_ACTIONS_RELEASE_OPERATION = 'githubActionsRelease';
const GITHUB_CI_REQUIRED_CLASSIC_SCOPES = ['repo', 'workflow'];
const RELEASE_WAIT_TIMEOUT_MS = 30 * 60_000;
const RELEASE_POLL_INTERVAL_MS = 3_000;

export function managedWorkflowPublicationBranch(environmentName: string): string {
  const slug = environmentName.toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 40) || 'environment';
  return `hypervibe/managed-ci-${slug}-${sha256(environmentName).slice(0, 8)}`;
}

export function requiredProviderSecretNamesForGitHubActions(provider: string): string[] {
  const ci = providerRegistry.getMetadata(provider)?.orchestration?.ci;
  const names = [...(ci?.requiredSecrets ?? [])];
  if (ci?.requiresGitHubPackagePull) {
    names.push('IMAGE_REGISTRY_USERNAME', 'IMAGE_REGISTRY_TOKEN');
  }
  return Array.from(new Set(names));
}

export function missingProviderSecretsMessage(provider: string, missingProviderSecrets: string[], options: { project?: string; scope?: string } = {}): string {
  const missingDatabaseUrl = missingProviderSecrets.includes('DATABASE_URL');
  const providerSecrets = missingProviderSecrets.filter((name) => name !== 'DATABASE_URL');
  const parts = providerSecrets.length > 0
    ? [`Missing provider secrets: ${providerSecrets.join(', ')}.`]
    : [];
  const missingImageRegistrySecrets = missingProviderSecrets.some((name) => name.startsWith('IMAGE_REGISTRY_'));
  const missingProviderApiSecrets = providerSecrets.some((name) => !name.startsWith('IMAGE_REGISTRY_'));
  if (missingDatabaseUrl) {
    parts.push('Missing managed database secret: DATABASE_URL. Hypervibe could not resolve an externally reachable database URL for the GitHub Actions migration step; reconcile the database and re-run hv_plan.');
  }
  if (missingProviderApiSecrets) {
    parts.push(`Connect and verify ${provider} so Hypervibe can sync its API credentials into GitHub Actions. ${formatConnectionGuidance(provider, options)}`);
  }
  if (missingImageRegistrySecrets) {
    const displayName = providerRegistry.getMetadata(provider)?.displayName ?? provider;
    const pull = githubPackagePullSetup(options.scope);
    const signedIn = !pull.requiredCredentialKeys.includes('apiToken');
    const setup = connectionSetupDetails('github', { project: options.project, scope: signedIn ? pull.scope : options.scope,
      requiredCredentialKeys: pull.requiredCredentialKeys });
    parts.push(signedIn
      ? `${displayName} needs one pasted GitHub key (read:packages) to pull the app's private image. Suggested form: ${setup.recommendedSetupUrl} (provider guide: ${setup.setupDocsUrl}). Run ${setup.credentialExample} so the person can enter the key privately.`
      : `Sign in to GitHub with ${setup.credentialExample}. ${displayName} then needs one pasted GitHub key (read:packages) to pull the app's private image; run hv_plan again after signing in and Hypervibe shows how to add it.`);
  }
  return parts.join(' ');
}

export function githubCiDeployPermissionProblem(
  verification: { scopes?: string[] },
  options: { connectionScope: string | null }
): { missingScopes: string[]; hint: string } | null {
  // Only an older pasted classic key reports scopes; the browser sign-in reports none and is not checked here.
  if (!verification.scopes?.length) {
    return null;
  }
  const scopes = new Set(verification.scopes);
  const missingScopes = GITHUB_CI_REQUIRED_CLASSIC_SCOPES.filter((scope) => !scopes.has(scope));
  if (missingScopes.length === 0) {
    return null;
  }
  return {
    missingScopes,
    hint: savedGitHubKeyTooNarrowHint(missingScopes, 'set up deploys', options.connectionScope),
  };
}

const connectionRepo = new ConnectionRepository();

type ProviderSecret = { name: string; value: string };
type ManagedWorkflowBinding = {
  contentHash?: string;
  inputHash?: string;
  managedPaths?: string[];
  syncedEnvironmentSecrets?: string[];
  syncedEnvironmentSecretHashes?: Record<string, string>;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function environmentUsesGitHubActionsDeploy(environmentSpec: EnvironmentSpec): boolean {
  return environmentSpec.deploy?.strategy === 'branch' && (environmentSpec.deploy.trigger ?? 'ci') === 'ci';
}

export function isGitHubActionsDeployAction(action: PlanAction): boolean {
  return action.metadata?.operation === OPERATION;
}

export function isGitHubActionsAppliedSpecHashAction(action: PlanAction): boolean {
  return action.metadata?.operation === APPLIED_SPEC_HASH_OPERATION;
}

interface ManagedCiCredentialSource {
  connectionId: string;
  credentialKey: string;
  name: string;
  containerPull?: boolean;
}

export function providerSecretsForGitHubActions(
  provider: string,
  options: { githubLogin?: string; githubRepo?: string; onSource?: (source: ManagedCiCredentialSource) => void } = {}
): ProviderSecret[] {
  const secrets: ProviderSecret[] = [];
  const connection = connectionRepo.findBestVerifiedMatch(provider, options.githubRepo);
  const ci = providerRegistry.getMetadata(provider)?.orchestration?.ci;

  if (connection) {
    const credentials = getSecretStore().decryptObject<Record<string, unknown>>(connection.credentialsEncrypted);
    for (const name of ci?.requiredSecrets ?? []) {
      const credentialKey = ci?.secretCredentialKeys?.[name];
      if (!credentialKey) continue;
      const value = credentials[credentialKey];
      if (typeof value === 'string' && value.length > 0) {
        secrets.push({ name, value });
        options.onSource?.({ connectionId: connection.id, credentialKey, name });
      }
    }
  }

  if (ci?.requiresGitHubPackagePull) {
    const pull = githubPackagePullSource({ githubRepo: options.githubRepo, githubLogin: options.githubLogin });
    if (pull) {
      secrets.push(
        { name: 'IMAGE_REGISTRY_USERNAME', value: pull.username },
        { name: 'IMAGE_REGISTRY_TOKEN', value: pull.token }
      );
      options.onSource?.({ connectionId: pull.connectionId, credentialKey: pull.credentialKey,
        name: 'IMAGE_REGISTRY_TOKEN', containerPull: true });
    }
  }

  return secrets;
}

/** Value-free source identities for provider-declared CI mappings. Presence of
 * a similarly named delegated secret never establishes this relationship. */
export function managedCiCredentialSources(provider: string, repository: string): ManagedCiCredentialSource[] {
  const sources: ManagedCiCredentialSource[] = [];
  providerSecretsForGitHubActions(provider, { githubRepo: repository, onSource: source => sources.push(source) });
  return sources;
}

/**
 * The managed database's externally reachable URL as a GitHub Actions
 * secret, when the environment has one — lets the generated migration
 * step run without a manually configured DATABASE_URL.
 */
export async function databaseUrlSecretForGitHubActions(
  project: Project,
  environmentName: string
): Promise<ProviderSecret | null> {
  const environment = new EnvironmentRepository().findByProjectAndName(project.id, environmentName);
  if (!environment) return null;
  const url = await resolveExternalDatabaseUrl(project, environment);
  return url ? { name: 'DATABASE_URL', value: url } : null;
}

function ciBindings(environment: Environment | null): Record<string, ManagedWorkflowBinding> {
  const ci = asRecord(environment?.platformBindings?.ci);
  return asRecord(ci?.deployBranch) as Record<string, ManagedWorkflowBinding> | null ?? {};
}

function boundManagedWorkflowPaths(environment: Environment | null): string[] {
  const paths = new Set<string>();
  for (const [workflowPath, binding] of Object.entries(ciBindings(environment))) {
    paths.add(workflowPath);
    for (const path of binding.managedPaths ?? []) {
      if (typeof path === 'string' && path.length > 0) paths.add(path);
    }
    if (binding.managedPaths === undefined && environment) {
      const syncedEnvironmentSecrets = new Set([
        ...(binding.syncedEnvironmentSecrets ?? []),
        ...Object.keys(binding.syncedEnvironmentSecretHashes ?? {}),
      ]);
      // Older bindings did not record companion paths. A complete managed iOS
      // credential set proves Hypervibe owned the deterministic companion file.
      if (IOS_RELEASE_REQUIRED_SECRETS.every((name) => syncedEnvironmentSecrets.has(name))) {
        paths.add(iosReleaseWorkflowPath(environment.name));
      }
    }
  }
  return [...paths].sort();
}

function retiredManagedWorkflowPaths(
  environment: Environment | null,
  workflow: BranchDeployWorkflow
): string[] {
  const desiredPaths = new Set(workflowFiles(workflow).map((file) => file.path));
  return boundManagedWorkflowPaths(environment).filter((path) => !desiredPaths.has(path));
}

function secretHashes(secrets: ProviderSecret[]): Record<string, string> {
  return Object.fromEntries(secrets.map((secret) => [secret.name, sha256(secret.value)]));
}

function sameSecretHashes(
  reviewed: Record<string, unknown> | null,
  current: Record<string, string>
): boolean {
  if (!reviewed) return false;
  const entries = Object.entries(reviewed);
  return entries.length === Object.keys(current).length
    && entries.every(([name, hash]) => typeof hash === 'string' && current[name] === hash);
}

function reviewedSecretNames(value: unknown): string[] | null {
  if (
    !Array.isArray(value)
    || value.some((name) => typeof name !== 'string' || !name)
    || new Set(value).size !== value.length
  ) return null;
  return [...value].sort();
}

function presentManagedSecretNames(required: readonly string[], observed: readonly string[]): string[] {
  const observedNames = new Set(observed);
  return [...new Set(required)].filter((name) => observedNames.has(name)).sort();
}

function sameStringLists(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

type ManagedWorkflowDispatchFailure = [
  reason: 'observation-failed' | 'default-branch' | 'branch',
  error: string,
];

export async function managedWorkflowDispatchTargetFailure(params: {
  adapter: GitHubAdapter;
  owner: string;
  repo: string;
  branch: string;
  expectedSha: string;
  expectedShaLabel?: string;
}): Promise<ManagedWorkflowDispatchFailure | null> {
  try {
    const [ref, repository] = await Promise.all([
      params.adapter.getRef(params.owner, params.repo, `heads/${params.branch}`),
      params.adapter.getRepository(params.owner, params.repo),
    ]);
    if (repository.default_branch !== params.branch) {
      return ['default-branch', `GitHub default branch is now ${repository.default_branch}, so reviewed workflow ref ${params.branch} cannot be dispatched.`];
    }
    if (ref?.object.sha !== params.expectedSha) {
      return ['branch', `GitHub branch ${params.branch} no longer points to reviewed ${params.expectedShaLabel ?? 'commit'} ${params.expectedSha}.`];
    }
    return null;
  } catch (error) {
    return ['observation-failed', error instanceof Error ? error.message : String(error)];
  }
}

export function workflowFiles(workflow: BranchDeployWorkflow): Array<{ path: string; content: string }> {
  return [
    { path: workflow.path, content: workflow.content },
    ...(workflow.companionFiles ?? []),
  ].sort((left, right) => left.path.localeCompare(right.path));
}

export function workflowFilesContentHash(files: Array<{ path: string; content: string }>): string {
  const ordered = [...files].sort((left, right) => left.path.localeCompare(right.path));
  if (ordered.length === 1) return sha256(ordered[0]!.content);
  return sha256(JSON.stringify(
    ordered.map((file) => ({ path: file.path, hash: sha256(file.content) }))
  ));
}

type ManagedWorkflowContract = {
  target: ReturnType<typeof resolveBranchDeployTargets>['targets'][number];
  workflow: BranchDeployWorkflow;
  inputHash: string;
  renderedContentHash: string;
  environment: Environment | null;
  binding: ManagedWorkflowBinding | undefined;
  useRecordedContent?: true;
};

export async function observeManagedWorkflowFiles(params: {
  adapter: GitHubAdapter;
  owner: string;
  repo: string;
  contract: ManagedWorkflowContract;
}): Promise<{
  desiredFiles: Array<{ path: string; content: string }>;
  observedHashes: Record<string, string | null>;
  liveContentHash: string | null;
  retiredPaths: string[];
  retiredFilePresent: boolean;
  publicationChanges: string[];
} & ({ acceptance: 'rendered' | 'pinned' } | { acceptance: 'drift'; driftReason: string })> {
  const repository = await params.adapter.getRepository(params.owner, params.repo);
  if (repository.default_branch !== params.contract.workflow.branch) {
    throw new Error(
      `Managed GitHub Actions deploy branch "${params.contract.workflow.branch}" must match repository default branch "${repository.default_branch}" because workflow_dispatch only runs workflows registered on the default branch.`
    );
  }
  const desiredFiles = workflowFiles(params.contract.workflow);
  const retiredPaths = retiredManagedWorkflowPaths(params.contract.environment, params.contract.workflow);
  const observed = await Promise.all([
    ...desiredFiles.map(async (file) => ({
      path: file.path,
      content: await params.adapter.getFileContent(
        params.owner,
        params.repo,
        file.path,
        params.contract.workflow.branch
      ),
      retired: false,
    })),
    ...retiredPaths.map(async (path) => ({
      path,
      content: await params.adapter.getFileContent(
        params.owner,
        params.repo,
        path,
        params.contract.workflow.branch
      ),
      retired: true,
    })),
  ]);
  const desiredObserved = observed.filter((file) => !file.retired);
  const anyDesiredFileMissing = desiredObserved.some((file) => file.content === null);
  const liveContentHash = anyDesiredFileMissing
    ? null
    : workflowFilesContentHash(desiredObserved.map((file) => ({
        path: file.path,
        content: file.content!,
      })));
  const retiredFilePresent = observed.some((file) => file.retired && file.content !== null);
  const acceptance = !liveContentHash || retiredFilePresent
    ? 'drift'
    : !params.contract.useRecordedContent && liveContentHash === params.contract.renderedContentHash
      ? 'rendered'
      : params.contract.binding?.contentHash === liveContentHash
          && params.contract.binding.inputHash === params.contract.inputHash
        ? 'pinned'
        : 'drift';
  const drift: string[] = [];
  if (acceptance === 'drift') {
    const { workflow, binding, inputHash, renderedContentHash } = params.contract;
    const reviewedCurrentFiles = binding?.contentHash === renderedContentHash;
    const reviewedPaths = binding?.managedPaths;
    const samePaths = reviewedPaths?.length === desiredObserved.length && desiredObserved.every(file => reviewedPaths.includes(file.path));
    for (const [index, file] of desiredObserved.entries()) {
      const label = file.path === workflow.path ? 'Workflow' : 'Companion file';
      if (file.content === null) drift.push(`${label} ${file.path} is missing from ${workflow.branch}.`);
      else if ((reviewedCurrentFiles && file.content !== desiredFiles[index]!.content)
        || (samePaths && desiredObserved.length === 1 && binding?.contentHash && liveContentHash !== binding.contentHash)) {
        drift.push(`${label} ${file.path} differs from its previously approved version.`);
      }
    }
    if (!drift.length && samePaths && liveContentHash && binding?.contentHash && liveContentHash !== binding.contentHash) {
      // Older reviews saved one hash for the whole set.
      drift.push('The workflow files in GitHub differ from the set previously approved for this environment.');
    }
    for (const file of observed) {
      if (file.retired && file.content !== null) drift.push(`Retired managed file ${file.path} is still present on ${workflow.branch}.`);
    }
    if (binding?.inputHash && binding.inputHash !== inputHash) {
      if (liveContentHash && liveContentHash === binding.contentHash) drift.push(`The installed files for ${workflow.path} still match their saved review.`);
      drift.push(`Workflow inputs have changed since ${workflow.path} was reviewed. These inputs cover deployment settings and required workflow checks.`);
    } else if (liveContentHash && liveContentHash === binding?.contentHash && !binding.inputHash) {
      drift.push(`There is no saved review of the workflow inputs for ${workflow.path}.`);
    }
    if (!drift.length) drift.push('Hypervibe could not match the workflow files in GitHub to a saved review.');
  }
  const primary = desiredObserved.find(file => file.path === params.contract.workflow.path)?.content;
  const previousSource = !params.contract.workflow.promoteFromEnvironment && primary?.includes('      - name: Verify promotion release evidence\n')
    && /^          HYPERVIBE_PROMOTE_FROM_ENVIRONMENT: "([^"\r\n]+)"$/m.exec(primary)?.[1];
  return {
    desiredFiles,
    observedHashes: Object.fromEntries(observed.map(file => [file.path, file.content === null ? null : sha256(file.content)])),
    liveContentHash,
    retiredPaths,
    retiredFilePresent,
    ...(acceptance === 'drift' ? { acceptance, driftReason: drift.join(' ') } : { acceptance }),
    publicationChanges: [
      acceptance === 'drift' && removedPushDeployNotice(primary, params.contract.workflow.content, params.contract.workflow.environment),
      previousSource && `Merging this change removes the successful ${previousSource} release requirement for ${params.contract.workflow.environment}.`,
    ].filter((change): change is string => Boolean(change)),
  };
}

type WorkflowSelection = {
  project: Project;
  environmentName: string;
  environmentSpec: EnvironmentSpec;
  environment?: Environment | null;
};
type WorkflowResolution = { ok: false; reason: 'target-missing' | 'bindings-incomplete'; error: string } | ({ ok: true } & ManagedWorkflowContract);

export function resolveManagedWorkflowContract(params: WorkflowSelection, intent: 'use-installed' | 'publish' | 'rollback' = 'use-installed'): WorkflowResolution {
  let resolved: ReturnType<typeof resolveBranchDeployTargets>;
  try { resolved = resolveBranchDeployTargets(params.project, undefined, params.environmentName); }
  catch (error) {
    if (!params.environmentSpec.ios?.release?.serverEnvironment || !(error instanceof Error)) throw error;
    return { ok: false, reason: 'bindings-incomplete', error: error.message };
  }
  const { targets } = resolved;
  const target = targets.find((candidate) => candidate.environmentName === params.environmentName);
  if (!target) {
    return {
      ok: false,
      reason: 'target-missing',
      error: `No GitHub Actions deploy target found for environment "${params.environmentName}".`,
    };
  }
  const migration = resolved.migrationFor(target);
  const missingBindings = missingManagedCiReleaseBindings(target);
  if (missingBindings.length > 0) {
    return {
      ok: false,
      reason: 'bindings-incomplete',
      error: `Managed CI workflow for ${params.environmentName} cannot be compiled because its current provider bindings are incomplete, malformed, duplicated, or outside the exact desired service set (${missingBindings.join(', ')}). Reconcile hosting identities, then re-run hv_plan.`,
    };
  }
  const provider = params.environmentSpec.hosting.provider;
  const ios = params.environmentSpec.ios;
  const environment = params.environment === undefined
    ? new EnvironmentRepository().findByProjectAndName(params.project.id, params.environmentName)
    : params.environment;
  const binding = ciBindings(environment)[branchDeployWorkflowPath(provider, target.environmentName)];
  const compile = (candidate: NonNullable<typeof target>, inputHash: string, pinned = false): WorkflowResolution => {
    const workflow = buildBranchDeployWorkflow(provider, candidate, migration, ios);
    return { ok: true, target: candidate, workflow, inputHash, binding, environment,
      renderedContentHash: workflowFilesContentHash(workflowFiles(workflow)), ...(pinned && { useRecordedContent: true }) };
  };
  const hash = (candidate: NonNullable<typeof target>, revision: 0 | 1 = 1, rendererRevision = GITHUB_ACTIONS_WORKFLOW_RENDERER_REVISION) =>
    githubActionsWorkflowInputHash({ provider, target: candidate, migration, ios }, revision, rendererRevision);
  const desiredHash = hash(target);
  if (binding?.inputHash && binding.contentHash && binding.inputHash !== desiredHash) {
    // Historical kind, trigger and renderer values are authenticated by the accepted input hash. The caller
    // checks the corresponding installed files before using the result for release or rollback.
    // Revision 9 used the previous marker format. Its exact reviewed workflow can
    // still run with that format when all current inputs and source checks match.
    // A v9 consumer cannot verify newer evidence from another release.
    const consumesEvidence = target.promoteFromEnvironment || target.api || ios?.release;
    const rendererRevisions = intent === 'publish' && consumesEvidence
      ? [GITHUB_ACTIONS_WORKFLOW_RENDERER_REVISION]
      : [GITHUB_ACTIONS_WORKFLOW_RENDERER_REVISION, 9];
    const roles = params.environmentSpec.production;
    const kinds = roles === true ? ['production'] as const : roles === false
      ? ['custom', 'development', 'test', 'staging'] as const
      : ['production', 'custom', 'development', 'test', 'staging'] as const;
    function accepted(candidate: NonNullable<typeof target>): WorkflowResolution | undefined {
      for (const rendererRev of rendererRevisions) {
        if (hash(candidate, 1, rendererRev) === binding?.inputHash) {
          return compile(candidate, binding.inputHash, intent !== 'publish');
        }
        if (intent === 'publish' && rendererRev !== GITHUB_ACTIONS_WORKFLOW_RENDERER_REVISION) continue;
        for (const kind of kinds) {
          const autoDeployOnPush = params.environmentSpec.deploy?.autoDeploy ?? kind !== 'production';
          const previous = { ...candidate, kind, autoDeployOnPush };
          const previousHash = hash(previous, 1, rendererRev);
          if (previousHash === binding?.inputHash) return compile(previous, previousHash, intent !== 'publish' || rendererRev !== GITHUB_ACTIONS_WORKFLOW_RENDERER_REVISION);
          if (intent === 'rollback' && kind === 'production' && hash(previous, 0, rendererRev) === binding?.inputHash) {
            return compile(previous, binding.inputHash, true);
          }
        }
      }
    }
    const previous = accepted(target);
    if (previous) return previous;
    // Some installations required a successful release in a second environment before the
    // promotion source was recorded in the spec. Only the exact reviewed input hash identifies it.
    if (intent !== 'publish' && !target.promoteFromEnvironment && !target.autoDeployOnPush) {
      const promotionSources = new Map(targets.map(source => [source.environmentName, source.promoteFromEnvironment]));
      for (const source of targets) {
        // The current spec is acyclic. The candidate edge can only create a cycle by reaching this target.
        let upstream: string | undefined = source.environmentName;
        while (upstream && upstream !== target.environmentName) upstream = promotionSources.get(upstream);
        if (upstream === target.environmentName) continue;
        const historical = resolveBranchDeployTargets(params.project, { target: target.environmentName, source: source.environmentName }, params.environmentName);
        const promoted = historical.targets.find(t => t.environmentName === target.environmentName)!;
        const confirmed = accepted(promoted);
        if (confirmed) return confirmed;
      }
    }
  }
  return compile(target, desiredHash);
}

function appStoreSecretsForGitHubActions(environmentSpec: EnvironmentSpec): {
  secrets: ProviderSecret[];
  error?: string;
} {
  if (!environmentSpec.ios?.release || environmentSpec.ios.release.promoteFrom) return { secrets: [] };
  const resolved = getVerifiedAppStoreConnectCredentials(environmentSpec.ios.bundleId);
  if ('error' in resolved) return { secrets: [], error: resolved.error };
  return {
    secrets: [
      { name: 'APP_STORE_CONNECT_KEY_ID', value: resolved.credentials.keyId },
      { name: 'APP_STORE_CONNECT_ISSUER_ID', value: resolved.credentials.issuerId },
      { name: 'APP_STORE_CONNECT_PRIVATE_KEY', value: resolved.credentials.privateKey },
    ],
  };
}

function requiredIosBuildSecrets(environmentSpec: EnvironmentSpec): string[] {
  const release = environmentSpec.ios?.release;
  if (!release || release.promoteFrom) return [];
  return [
    ...release.build.requiredSecrets,
    ...(release.signing.provider === 'match' ? MATCH_SIGNING_REQUIRED_SECRETS : []),
  ];
}

interface IosBuildCredentialsSource {
  id: number;
  name: string;
  requiredSecretNames: string[];
  presentSecretNames: string[];
}

function alternateIosBuildCredentialsEnvironment(environmentSpec: EnvironmentSpec, environmentName: string): string | undefined {
  if (!environmentSpec.ios?.release || environmentSpec.ios.release.promoteFrom) return undefined;
  const source = iosBuildCredentialsEnvironment(environmentSpec.ios, environmentName);
  return source.toLowerCase() === environmentName.toLowerCase() ? undefined : source;
}

function iosBuildCredentialsNotice(environmentName: string, source: string): string {
  return `${environmentName} iOS builds use secrets and protection rules from the GitHub environment "${source}". Secret names prove presence only, not valid credentials.`;
}

async function observeIosBuildCredentialsSource(params: {
  adapter: GitHubAdapter; owner: string; repo: string; environmentSpec: EnvironmentSpec; environmentName: string;
}): Promise<{ source?: IosBuildCredentialsSource; error?: string }> {
  const name = alternateIosBuildCredentialsEnvironment(params.environmentSpec, params.environmentName);
  if (name === undefined) return {};
  const requiredSecretNames = [...new Set(requiredIosBuildSecrets(params.environmentSpec))].sort();
  try {
    const observed = await params.adapter.observeBuildCredentialsEnvironment(params.owner, params.repo, name, requiredSecretNames);
    const source = { id: observed.id, name: observed.name, requiredSecretNames,
      presentSecretNames: presentManagedSecretNames(requiredSecretNames, observed.secretNames) };
    if (observed.customProtectionRuleIds.length > 0) {
      return { source, error: `The iOS build credentials environment "${name}" has custom deployment protection rules, which are unsupported for a build job without a deployment.` };
    }
    const missing = requiredSecretNames.filter(key => !source.presentSecretNames.includes(key));
    if (missing.length > 0) {
      return { source, error: `The iOS build credentials environment "${name}" is missing required secret names: ${missing.join(', ')}.` };
    }
    return { source };
  } catch {
    return { error: `Cannot verify the existing iOS build credentials environment "${name}". Re-run hv_plan after its identity, secret names and protection rules can be read.` };
  }
}

function sameIosBuildCredentialsSource(reviewed: unknown, current: IosBuildCredentialsSource): boolean {
  const record = asRecord(reviewed);
  const required = reviewedSecretNames(record?.requiredSecretNames);
  const present = reviewedSecretNames(record?.presentSecretNames);
  return record?.id === current.id && typeof record?.name === 'string' && record.name.toLowerCase() === current.name.toLowerCase()
    && required !== null && present !== null
    && sameStringLists(required, current.requiredSecretNames) && sameStringLists(present, current.presentSecretNames);
}

async function resolveManagedWorkflowSecrets(params: {
  project: Project;
  environmentName: string;
  environmentSpec: EnvironmentSpec;
  workflow: BranchDeployWorkflow;
  repository: string;
}): Promise<{
  requiredProviderSecrets: string[];
  requiredDatabaseSecrets: string[];
  availableSecrets: ProviderSecret[];
  availableSecretHashes: Record<string, string>;
  missingProviderSecrets: string[];
  missingDatabaseSecrets: string[];
  providerError?: string;
  appStoreError?: string;
}> {
  const requiredProviderSecrets = requiredProviderSecretNamesForGitHubActions(
    params.environmentSpec.hosting.provider
  ).filter((name) => params.workflow.requiredSecrets.includes(name));
  const requiredDatabaseSecrets = params.workflow.requiredSecrets.includes('DATABASE_URL')
    ? ['DATABASE_URL']
    : [];
  let providerError: string | undefined;
  let availableSecrets = providerSecretsForGitHubActions(
    params.environmentSpec.hosting.provider,
    { githubRepo: params.repository }
  ).filter((secret) => params.workflow.requiredSecrets.includes(secret.name));
  if (requiredDatabaseSecrets.length > 0 && !availableSecrets.some((secret) => secret.name === 'DATABASE_URL')) {
    const databaseUrlSecret = await databaseUrlSecretForGitHubActions(
      params.project,
      params.environmentName
    );
    if (databaseUrlSecret) availableSecrets.push(databaseUrlSecret);
  }
  const availableSecretNames = availableSecrets.map((secret) => secret.name);
  const appStore = appStoreSecretsForGitHubActions(params.environmentSpec);
  availableSecrets.push(...appStore.secrets);
  return {
    requiredProviderSecrets,
    requiredDatabaseSecrets,
    availableSecrets,
    availableSecretHashes: secretHashes(availableSecrets),
    missingProviderSecrets: requiredProviderSecrets.filter((name) => !availableSecretNames.includes(name)),
    missingDatabaseSecrets: requiredDatabaseSecrets.filter((name) => !availableSecretNames.includes(name)),
    ...(providerError ? { providerError } : {}),
    ...(appStore.error ? { appStoreError: appStore.error } : {}),
  };
}

function buildAction(params: {
  type: 'create' | 'update' | 'noop';
  provider: string;
  repo: string;
  workflow: BranchDeployWorkflow;
  inputHash: string;
  reason: string;
  verified: boolean;
  missingProviderSecrets?: string[];
  staleProviderSecrets?: string[];
  missingDatabaseSecrets?: string[];
  staleDatabaseSecrets?: string[];
  desiredEnvironmentSecretHashes?: Record<string, string>;
  reviewedEnvironmentSecrets?: string[];
  missingEnvironmentSecrets?: string[];
  staleEnvironmentSecrets?: string[];
  observedHashes?: Record<string, string | null>;
  retiredPaths?: string[];
  workflowPublicationRequired?: boolean;
  iosBuildCredentialsSource?: IosBuildCredentialsSource;
  dependsOn?: string[];
}): PlanAction {
  return {
    id: `ci:github-actions:${params.workflow.environment}:deploy-branch`,
    type: params.type,
    resource: { kind: 'ci', name: `deploy-branch:${params.workflow.environment}`, provider: 'github' },
    verified: params.verified,
    reason: params.iosBuildCredentialsSource
      ? `${params.reason}. ${iosBuildCredentialsNotice(params.workflow.environment, params.iosBuildCredentialsSource.name)}`
      : params.reason,
    ...(params.dependsOn?.length ? { dependsOn: params.dependsOn } : {}),
    metadata: {
      operation: OPERATION,
      ...(params.iosBuildCredentialsSource ? { iosBuildCredentialsSource: params.iosBuildCredentialsSource } : {}),
      ...(params.workflowPublicationRequired ? { workflowPublicationRequired: true } : {}),
      repository: params.repo,
      provider: params.provider,
      workflow: {
        path: params.workflow.path,
        branch: params.workflow.branch,
        autoDeployOnPush: params.workflow.autoDeployOnPush,
        ...(params.workflow.promoteFromEnvironment
          ? { promoteFromEnvironment: params.workflow.promoteFromEnvironment }
          : {}),
        requiredSecrets: params.workflow.requiredSecrets,
        requiredVariables: params.workflow.requiredVariables,
        aggregateContentHash: workflowFilesContentHash(workflowFiles(params.workflow)),
        inputHash: params.inputHash,
        companionPaths: (params.workflow.companionFiles ?? []).map((file) => file.path),
        ...(params.observedHashes ? { observedHashes: params.observedHashes } : {}),
        ...(params.retiredPaths?.length ? { retiredPaths: params.retiredPaths } : {}),
      },
      ...(params.missingProviderSecrets?.length ? { missingProviderSecrets: params.missingProviderSecrets } : {}),
      ...(params.staleProviderSecrets?.length ? { staleProviderSecrets: params.staleProviderSecrets } : {}),
      ...(params.missingDatabaseSecrets?.length ? { missingDatabaseSecrets: params.missingDatabaseSecrets } : {}),
      ...(params.staleDatabaseSecrets?.length ? { staleDatabaseSecrets: params.staleDatabaseSecrets } : {}),
      ...(params.desiredEnvironmentSecretHashes
        ? { desiredEnvironmentSecretHashes: params.desiredEnvironmentSecretHashes }
        : {}),
      ...(params.reviewedEnvironmentSecrets
        ? { reviewedEnvironmentSecrets: params.reviewedEnvironmentSecrets }
        : {}),
      ...(params.missingEnvironmentSecrets?.length
        ? { missingEnvironmentSecrets: params.missingEnvironmentSecrets }
        : {}),
      ...(params.staleEnvironmentSecrets?.length
        ? { staleEnvironmentSecrets: params.staleEnvironmentSecrets }
        : {}),
    },
  };
}

type GitHubCiMutationResult = {
  success: false;
  message: string;
  error: string;
  data?: Record<string, unknown>;
};

async function verifiedGitHubCiWriter(project: Project): Promise<
  | { adapter: GitHubAdapter; repository: string; owner: string; repo: string }
  | { result: GitHubCiMutationResult }
> {
  const repository = parseGitHubRepoFromRemote(project.gitRemoteUrl);
  if (!repository) {
    return {
      result: {
        success: false,
        message: 'GitHub repository is missing',
        error: 'Set project gitRemoteUrl to a GitHub remote.',
      },
    };
  }
  const [owner, repo] = repository.split('/');
  if (!owner || !repo) {
    return {
      result: {
        success: false,
        message: 'GitHub repository is invalid',
        error: `Could not parse ${repository}.`,
      },
    };
  }
  const adapterResult = getGitHubAdapter(repository);
  if ('error' in adapterResult) {
    return {
      result: {
        success: false,
        message: 'GitHub adapter unavailable',
        error: adapterResult.error,
      },
    };
  }
  const verification = await adapterResult.adapter.verify();
  if (!verification.success) {
    return {
      result: {
        success: false,
        message: 'GitHub connection verification failed',
        error: verification.error ?? 'GitHub connection verification failed',
      },
    };
  }
  const permissionProblem = githubCiDeployPermissionProblem(verification, { connectionScope: adapterResult.connectionScope });
  if (permissionProblem) {
    return {
      result: {
        success: false,
        message: 'GitHub connection is missing CI deploy permissions',
        error: permissionProblem.hint,
        data: {
          repository,
          missingScopes: permissionProblem.missingScopes,
          currentScopes: verification.scopes,
        },
      },
    };
  }
  return { adapter: adapterResult.adapter, repository, owner, repo };
}

export async function planGitHubActionsDeploy(params: {
  project: Project;
  environmentName: string;
  environmentSpec: EnvironmentSpec;
  environment: Environment | null;
  dependsOn?: string[];
}): Promise<{ action?: PlanAction; warnings: string[]; error?: string }> {
  const { project, environmentName, environmentSpec } = params;
  const warnings: string[] = [];
  if (!environmentUsesGitHubActionsDeploy(environmentSpec)) {
    return { warnings };
  }
  if (!providerRegistry.getMetadata(environmentSpec.hosting.provider)?.orchestration?.ci) {
    warnings.push(`GitHub Actions branch deploys are not supported for provider "${environmentSpec.hosting.provider}".`);
    return { warnings };
  }

  const repo = parseGitHubRepoFromRemote(project.gitRemoteUrl);
  if (!repo) {
    warnings.push('deploy.strategy is "branch" with trigger "ci", but the project has no GitHub remote (gitRemoteUrl), so the GitHub Actions deploy workflow cannot be configured.');
    return { warnings };
  }
  const [owner, repoName] = repo.split('/');
  if (!owner || !repoName) {
    warnings.push(`Could not parse GitHub repository from ${repo}.`);
    return { warnings };
  }

  const contract = resolveManagedWorkflowContract(params, 'publish');
  if (!contract.ok) {
    if (contract.reason === 'target-missing') {
      warnings.push(contract.error);
      return { warnings };
    }
    return { warnings, error: contract.error };
  }
  const { workflow, inputHash, binding } = contract;
  const bindingHasInputContract = Boolean(binding?.inputHash);
  const inputContractNeedsAdoption = !bindingHasInputContract;
  const inputContractChanged = bindingHasInputContract && binding?.inputHash !== inputHash;
  let iosBuildCredentialsSource: IosBuildCredentialsSource | undefined;
  const unverifiedPublication = (warning: string) => {
    warnings.push(warning);
    return {
      action: buildAction({
        type: 'update',
        provider: environmentSpec.hosting.provider,
        repo,
        workflow,
        inputHash,
        iosBuildCredentialsSource,
        reason: `Cannot verify the live GitHub Actions deploy workflow ${workflow.path}`,
        verified: false,
        workflowPublicationRequired: true,
        retiredPaths: retiredManagedWorkflowPaths(contract.environment, workflow),
        dependsOn: params.dependsOn,
      }),
      warnings,
    };
  };

  const adapterResult = getGitHubAdapter(repo);
  if ('error' in adapterResult) {
    return unverifiedPublication(
      `Cannot observe GitHub Actions workflow for ${repo}: ${adapterResult.error}`
    );
  }

  const alternateSource = alternateIosBuildCredentialsEnvironment(environmentSpec, environmentName);
  if (alternateSource !== undefined) {
    warnings.push(iosBuildCredentialsNotice(environmentName, alternateSource));
    const observed = await observeIosBuildCredentialsSource({ adapter: adapterResult.adapter, owner, repo: repoName, environmentSpec, environmentName });
    iosBuildCredentialsSource = observed.source;
    if (observed.error) return unverifiedPublication(observed.error);
  }

  let observation: Awaited<ReturnType<typeof observeManagedWorkflowFiles>>;
  try {
    observation = await observeManagedWorkflowFiles({
      adapter: adapterResult.adapter,
      owner,
      repo: repoName,
      contract,
    });
  } catch (error) {
    return unverifiedPublication(
      `Cannot read GitHub Actions workflow ${workflow.path}: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  const { acceptance } = observation;
  if (acceptance === 'drift') {
    const reason = observation.liveContentHash === null
      ? workflow.companionFiles?.length
        ? `One or more managed GitHub Actions release files are missing for ${environmentName}`
        : `GitHub Actions deploy workflow ${workflow.path} is missing`
      : observation.retiredFilePresent
        ? `Retired managed GitHub Actions workflow files must be removed for ${environmentName}`
        : inputContractChanged
          ? `GitHub Actions deploy workflow inputs changed for ${workflow.path}`
          : `GitHub Actions deploy workflow ${workflow.path} differs from desired content`;
    return {
      action: buildAction({
        type: observation.liveContentHash === null ? 'create' : 'update',
        provider: environmentSpec.hosting.provider,
        repo,
        workflow,
        inputHash,
        iosBuildCredentialsSource,
        reason: observation.publicationChanges.length ? observation.publicationChanges.join(' ') : reason,
        verified: true,
        workflowPublicationRequired: true,
        retiredPaths: observation.retiredPaths, observedHashes: observation.observedHashes,
        dependsOn: params.dependsOn,
      }),
      warnings,
    };
  }

  // Secret state matters only after the reviewed workflow files are accepted.
  const {
    requiredProviderSecrets,
    requiredDatabaseSecrets,
    availableSecretHashes,
    missingProviderSecrets,
    missingDatabaseSecrets,
    providerError,
    appStoreError,
  } = await resolveManagedWorkflowSecrets({
    project,
    environmentName,
    environmentSpec,
    workflow,
    repository: repo,
  });
  if (missingProviderSecrets.length > 0) {
    warnings.push(
      `GitHub Actions deploy workflow ${workflow.path} requires provider secrets that Hypervibe cannot sync: ${missingProviderSecrets.join(', ')}. `
      + missingProviderSecretsMessage(environmentSpec.hosting.provider, missingProviderSecrets, { project: project.name, scope: repo })
    );
  }
  if (missingDatabaseSecrets.length > 0) {
    warnings.push(
      `GitHub Actions deploy workflow ${workflow.path} cannot sync its managed database secret. `
      + missingProviderSecretsMessage(environmentSpec.hosting.provider, missingDatabaseSecrets)
    );
  }
  if (appStoreError) warnings.push(appStoreError);
  if (providerError) warnings.push(providerError);
  const requiredBuildSecrets = requiredIosBuildSecrets(environmentSpec);

  let environmentSecretNames: string[] = [];
  let environmentSecretsObserved = true;
  try {
    environmentSecretNames = await adapterResult.adapter.listEnvironmentSecrets(owner, repoName, environmentName);
  } catch (error) {
    environmentSecretsObserved = false;
    warnings.push(`Cannot observe GitHub environment secret names for ${environmentName}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const syncedHashes = binding?.syncedEnvironmentSecretHashes ?? {};
  const needsSync = (name: string) => !environmentSecretNames.includes(name)
    || syncedHashes[name] !== availableSecretHashes[name];
  const staleProviderSecrets = requiredProviderSecrets.filter(needsSync);
  const staleDatabaseSecrets = requiredDatabaseSecrets.filter(needsSync);
  const staleEnvironmentSecrets = Object.keys(availableSecretHashes).filter(needsSync);
  const buildSecretNames = iosBuildCredentialsSource?.presentSecretNames ?? environmentSecretNames;
  const missingEnvironmentSecrets = requiredBuildSecrets.filter((name) => !buildSecretNames.includes(name));
  const missingSecretSync = missingProviderSecrets.length > 0
    || missingDatabaseSecrets.length > 0
    || Boolean(appStoreError)
    || staleEnvironmentSecrets.length > 0
    || missingEnvironmentSecrets.length > 0
    || !environmentSecretsObserved;
  const databaseSecretSyncRequired = missingDatabaseSecrets.length > 0 || staleDatabaseSecrets.length > 0;
  const contentContractNeedsAdoption = acceptance === 'rendered'
    && binding?.contentHash !== observation.liveContentHash;
  const type = inputContractNeedsAdoption || inputContractChanged || contentContractNeedsAdoption
    ? 'update'
    : !missingSecretSync
      ? 'noop'
      : 'update';
  const reason = inputContractNeedsAdoption && acceptance === 'rendered'
      ? 'Record the reviewed GitHub Actions workflow input contract without replacing its accepted files'
      : type === 'noop'
        ? acceptance === 'pinned'
          ? 'GitHub Actions deploy workflow is in sync with its reviewed inputs'
          : 'GitHub Actions deploy workflow is in sync'
        : missingSecretSync
          ? databaseSecretSyncRequired
            ? `GitHub Actions deploy workflow ${workflow.path} exists but managed database secrets need syncing`
            : `GitHub Actions deploy workflow ${workflow.path} exists but provider secrets need syncing`
          : contentContractNeedsAdoption
            ? 'Record the accepted GitHub Actions workflow content contract'
            : `Record the reviewed GitHub Actions workflow input contract for ${workflow.path}`;

  return {
    action: buildAction({
      type,
      provider: environmentSpec.hosting.provider,
      repo,
      workflow,
      inputHash,
      iosBuildCredentialsSource,
      reason,
      verified: environmentSecretsObserved,
      missingProviderSecrets,
      staleProviderSecrets,
      missingDatabaseSecrets,
      staleDatabaseSecrets,
      desiredEnvironmentSecretHashes: availableSecretHashes,
      reviewedEnvironmentSecrets: environmentSecretsObserved
        ? presentManagedSecretNames(
            [...Object.keys(availableSecretHashes), ...requiredProviderSecrets, ...requiredDatabaseSecrets, ...(iosBuildCredentialsSource ? [] : requiredBuildSecrets)],
            environmentSecretNames
          )
        : undefined,
      missingEnvironmentSecrets,
      staleEnvironmentSecrets,
      dependsOn: type === 'noop' ? undefined : params.dependsOn,
    }),
    warnings,
  };
}

export async function applyGitHubActionsDeploy(params: {
  project: Project;
  environmentName: string;
  environmentSpec: EnvironmentSpec;
  action: PlanAction;
  authority?: 'publication-only' | 'secret-sync';
}, publicationAudit: PublicationAuditPort): Promise<{ success: boolean; status?: 'pending' | 'blocked'; message: string; error?: string; data?: Record<string, unknown> }> {
  if (params.action.type === 'noop') {
    return { success: true, message: 'No GitHub Actions workflow or secret changes were requested.', data: { skipped: true, reason: 'noop' } };
  }
  const { project, environmentName, environmentSpec } = params;
  const authority = params.authority ?? (
    params.action.metadata?.workflowPublicationRequired === true
      ? 'publication-only'
      : 'secret-sync'
  );
  const writer = await verifiedGitHubCiWriter(project);
  if ('result' in writer) return writer.result;
  const { adapter, repository: repo, owner, repo: repoName } = writer;

  const contract = resolveManagedWorkflowContract({
    project,
    environmentName,
    environmentSpec,
  }, 'publish');
  if (!contract.ok) {
    return { success: false, status: 'blocked', message: 'No valid GitHub Actions deploy target', error: contract.error };
  }
  const { workflow, inputHash, renderedContentHash } = contract;
  const reviewedWorkflow = asRecord(params.action.metadata?.workflow);
  const publicationWasReviewed = params.action.metadata?.workflowPublicationRequired === true;
  if (
    params.action.metadata?.operation !== OPERATION
    || reviewedWorkflow?.path !== workflow.path
    || reviewedWorkflow.inputHash !== inputHash
    || reviewedWorkflow.aggregateContentHash !== renderedContentHash
    || publicationWasReviewed !== (authority === 'publication-only')
  ) {
    return {
      success: false,
      status: 'blocked',
      message: 'GitHub Actions deploy action is stale',
      error: 'The reviewed workflow path, rendered content, input contract, or publication authority changed. Re-run hv_plan.',
    };
  }
  let observation: Awaited<ReturnType<typeof observeManagedWorkflowFiles>>;
  try {
    observation = await observeManagedWorkflowFiles({
      adapter,
      owner,
      repo: repoName,
      contract,
    });
  } catch (error) {
    return {
      success: false,
      status: 'blocked',
      message: `Cannot verify GitHub Actions deploy workflow ${workflow.path}`,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  const { acceptance } = observation;
  const buildCredentials = await observeIosBuildCredentialsSource({ adapter, owner, repo: repoName, environmentSpec, environmentName });
  const iosBuildCredentialsSource = buildCredentials.source;
  if (buildCredentials.error || (iosBuildCredentialsSource
      ? !sameIosBuildCredentialsSource(params.action.metadata?.iosBuildCredentialsSource, iosBuildCredentialsSource)
      : params.action.metadata?.iosBuildCredentialsSource !== undefined)) {
    return {
      success: false, status: 'blocked', message: 'The reviewed iOS build credentials source changed or cannot be verified',
      error: buildCredentials.error ?? 'The iOS build credentials environment identity or required secret names changed after planning. Re-run hv_plan before any workflow or secret write.',
    };
  }

  if (authority === 'publication-only') {
    if (acceptance !== 'drift') {
      return {
        success: false,
        status: 'blocked',
        message: 'GitHub Actions workflow publication is no longer pending',
        error: 'The reviewed publication action no longer matches live repository state. Re-run hv_plan before syncing secrets.',
      };
    }
    if (!reviewedWorkflow.observedHashes || JSON.stringify(reviewedWorkflow.observedHashes) !== JSON.stringify(observation.observedHashes)) {
      return {success: false, status: 'blocked', message: 'Managed workflow contents changed or a prior plan lacks exact file observations. Review a new hv_plan before publication.'};
    }
    const reviewedRetiredPaths = Array.isArray(reviewedWorkflow.retiredPaths)
      ? reviewedWorkflow.retiredPaths.filter((path): path is string => typeof path === 'string')
      : [];
    if (
      reviewedRetiredPaths.length !== observation.retiredPaths.length
      || reviewedRetiredPaths.some((path, index) => path !== observation.retiredPaths[index])
    ) {
      return {
        success: false,
        status: 'blocked',
        message: 'GitHub Actions managed workflow paths changed',
        error: 'The reviewed retired workflow paths no longer match the managed binding. Re-run hv_plan.',
      };
    }
    const desiredFiles = observation.desiredFiles.map((file) => {
      const isPrimaryDeployWorkflow = file.path === workflow.path;
      return {
        path: file.path,
        content: file.content,
        hash: sha256(file.content),
        review: isPrimaryDeployWorkflow
          ? {
              ...workflow.review,
              details: [...observation.publicationChanges, ...workflow.review.details],
            }
          : {
              title: `${environmentName} iOS release`,
              summary: `Updates the GitHub workflow that releases the iOS app after the ${environmentName} server deployment succeeds.`,
              details: [
                'Uses the exact server commit that was successfully deployed.',
                'Keeps the project build and Hypervibe-managed Apple release in isolated jobs.',
                'Installs existing Match assets read-only when managed signing is selected.',
                'Revalidates the IPA before sending it to the declared TestFlight groups.',
                'Does not submit the app to the App Store automatically.',
                ...(iosBuildCredentialsSource ? [iosBuildCredentialsNotice(environmentName, iosBuildCredentialsSource.name)] : []),
              ],
              mergeEffect: workflow.autoDeployOnPush
                ? `This release workflow waits for a successful ${environmentName} server deployment; merging it does not bypass that check.`
                : `Merging this PR only updates the release workflow; the ${environmentName} server deployment still has to be started manually.`,
            },
      };
    });
    const proposal = await proposeGitHubInfrastructureFiles({
      repository: repo,
      desiredFiles,
      targetBranch: workflow.branch,
      retiredManagedPaths: reviewedRetiredPaths,
      proposalBranch: managedWorkflowPublicationBranch(environmentName),
      reviewedFileHashes: observation.observedHashes,
      requireDefaultTarget: true,
      publicationAudit,
    });
    return {
      ...proposal,
      data: {
        workflow: workflow.path,
        companionFiles: (workflow.companionFiles ?? []).map((file) => file.path),
        ...(proposal.data ?? {}),
      },
    };
  }
  if (acceptance === 'drift') {
    return {
      success: false,
      status: 'blocked',
      message: 'GitHub Actions secret sync action is stale',
      error: 'The managed workflow now requires publication. Re-run hv_plan and apply the isolated publication stage.',
    };
  }

  const {
    requiredProviderSecrets,
    requiredDatabaseSecrets,
    availableSecrets,
    missingProviderSecrets,
    missingDatabaseSecrets,
    availableSecretHashes,
    providerError,
    appStoreError,
  } = await resolveManagedWorkflowSecrets({
    project,
    environmentName,
    environmentSpec,
    workflow,
    repository: repo,
  });

  const reviewedEnvironmentSecrets = reviewedSecretNames(params.action.metadata?.reviewedEnvironmentSecrets);
  if (!reviewedEnvironmentSecrets || !sameSecretHashes(
    asRecord(params.action.metadata?.desiredEnvironmentSecretHashes), availableSecretHashes
  )) {
    return {
      success: false, status: 'blocked', message: 'GitHub Actions managed secret action is stale',
      error: 'The reviewed environment secret inventory or values changed. Re-run hv_plan before writing GitHub secrets.',
    };
  }
  let environmentSecretNames: string[];
  try {
    environmentSecretNames = await adapter.listEnvironmentSecrets(owner, repoName, environmentName);
  } catch (error) {
    return {
      success: false, status: 'blocked', message: `Cannot observe GitHub environment secrets for ${environmentName}`,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  const currentEnvironmentSecrets = presentManagedSecretNames(
    [...Object.keys(availableSecretHashes), ...requiredProviderSecrets, ...requiredDatabaseSecrets, ...(iosBuildCredentialsSource ? [] : requiredIosBuildSecrets(environmentSpec))],
    environmentSecretNames
  );
  if (!sameStringLists(currentEnvironmentSecrets, reviewedEnvironmentSecrets)) {
    return {
      success: false, status: 'blocked', message: 'GitHub Actions managed secret action is stale',
      error: 'The managed environment secret inventory changed after planning. Re-run hv_plan before writing GitHub secrets.',
    };
  }

  const missingManagedSecrets = [...missingProviderSecrets, ...missingDatabaseSecrets];
  if (missingManagedSecrets.length > 0) {
    return {
      success: false,
      status: 'blocked',
      message: `Cannot sync ${workflow.path} because required managed secrets are missing`,
      error: providerError ?? missingProviderSecretsMessage(environmentSpec.hosting.provider, missingManagedSecrets, { project: project.name, scope: repo }),
      data: {
        workflow: workflow.path,
        syncedEnvironmentSecrets: [],
        ...(missingProviderSecrets.length > 0 ? { missingProviderSecrets } : {}),
        ...(missingDatabaseSecrets.length > 0 ? { missingDatabaseSecrets } : {}),
      },
    };
  }

  if (environmentSpec.ios?.release) {
    const requiredBuildSecrets = requiredIosBuildSecrets(environmentSpec);
    const missingBuildSecrets = requiredBuildSecrets
      .filter((name) => !(iosBuildCredentialsSource?.presentSecretNames ?? environmentSecretNames).includes(name));
    if (missingBuildSecrets.length > 0) {
      return {
        success: false,
        status: 'blocked',
        message: `The iOS release workflow is missing signing/build secrets for ${environmentName}`,
        error: `Create these GitHub environment secrets, then re-run hv_plan: ${missingBuildSecrets.join(', ')}.`,
        data: { workflow: workflow.path, environmentName, missingEnvironmentSecrets: missingBuildSecrets },
      };
    }
    if (appStoreError) {
      return {
        success: false,
        status: 'blocked',
        message: `Cannot sync App Store Connect credentials to ${environmentName}`,
        error: appStoreError,
      };
    }
  }

  const syncedSecrets: ProviderSecret[] = [];
  const secretErrors: Array<{ name: string; error: string }> = [];
  for (const secret of availableSecrets) {
    try {
      await adapter.setEnvironmentSecret(owner, repoName, environmentName, secret.name, secret.value);
      syncedSecrets.push(secret);
    } catch (error) {
      secretErrors.push({ name: secret.name, error: error instanceof Error ? error.message : String(error) });
    }
  }
  const syncedSecretNames = syncedSecrets.map((secret) => secret.name);
  persistCiBindingPatch(project, environmentName, {
    deployBranch: {
      [workflow.path]: {
        contentHash: observation.liveContentHash!,
        inputHash,
        managedPaths: workflowFiles(workflow).map((file) => file.path),
        syncedEnvironmentSecrets: syncedSecretNames,
        syncedEnvironmentSecretHashes: secretHashes(syncedSecrets),
        updatedAt: new Date().toISOString(),
      },
    },
  });
  return {
    success: secretErrors.length === 0,
    message: `Synced ${syncedSecrets.length} managed GitHub Actions secrets for ${environmentName}`,
    ...(secretErrors.length ? { error: secretErrors.map((entry) => `${entry.name}: ${entry.error}`).join('; ') } : {}),
    data: {
      workflow: workflow.path,
      companionFiles: (workflow.companionFiles ?? []).map((file) => file.path),
      syncedEnvironmentSecrets: syncedSecretNames,
      ...(secretErrors.length ? { secretErrors } : {}),
    },
  };
}

export async function planGitHubActionsAppliedSpecHash(params: {
  project: Project;
  spec: ProjectSpec;
  environmentName: string;
  environmentSpec: EnvironmentSpec;
  environment: Environment | null;
  dependsOn?: string[];
}): Promise<{ action?: PlanAction; warnings: string[] }> {
  const { project, spec, environmentName, environmentSpec } = params;
  const warnings: string[] = [];
  if (!environmentUsesGitHubActionsDeploy(environmentSpec)) {
    return { warnings };
  }

  const repo = parseGitHubRepoFromRemote(project.gitRemoteUrl);
  if (!repo) {
    warnings.push('Cannot record the applied deployment contract because the project has no GitHub remote.');
    return { warnings };
  }
  const [owner, repoName] = repo.split('/');
  if (!owner || !repoName) {
    warnings.push(`Cannot record the applied deployment contract because ${repo} is not a valid GitHub repository.`);
    return { warnings };
  }

  const admissionHash = deploymentAdmissionHashForApply(spec, environmentName);
  let gateReview: { workflowHash: string; previousHash: string | null } | undefined;
  const scopedHash = environmentDeploymentContractHashForApply(spec, environmentName);
  const legacyHash = legacyEnvironmentDeploymentContractHashForApply(spec, environmentName);
  const action = (type: 'update' | 'noop', verified: boolean, reason: string, desiredHash: string): PlanAction => ({
    id: `ci:github-actions:${environmentName}:applied-spec-hash`,
    type,
    resource: { kind: 'ci', name: `applied-spec-hash:${environmentName}`, provider: 'github' },
    verified,
    reason,
    ...(type === 'update' && params.dependsOn?.length ? { dependsOn: params.dependsOn } : {}),
    metadata: {
      operation: APPLIED_SPEC_HASH_OPERATION,
      repository: repo,
      environmentName,
      variableName: APPLIED_SPEC_HASH_VARIABLE,
      ...(gateReview && { gateReview }),
      desiredHash,
    },
  });

  const adapterResult = getGitHubAdapter(repo);
  if ('error' in adapterResult) {
    warnings.push(`Cannot observe the applied deployment contract for ${repo}: ${adapterResult.error}`);
    return {
      action: action(
        'update',
        false,
        `Record the reconciled ${environmentName} deployment contract in GitHub Actions`,
        scopedHash
      ),
      warnings,
    };
  }

  try {
    const current = await adapterResult.adapter.getEnvironmentVariable(
      owner,
      repoName,
      environmentName,
      APPLIED_SPEC_HASH_VARIABLE
    );
    let desiredHash = scopedHash;
    let verified = true;
    if (scopedHash !== legacyHash || admissionHash !== scopedHash) {
      const workflowPath = branchDeployWorkflowPath(environmentSpec.hosting.provider, environmentName);
      const branch = environmentSpec.deploy?.branch ?? 'main';
      try {
        const liveWorkflow = await adapterResult.adapter.getFileContent(owner, repoName, workflowPath, branch);
        if (admissionHash !== scopedHash) {
          if (!liveWorkflow || !liveWorkflow.includes('deploymentContractFingerprint')) throw new Error('No supported deployment gate was observed.');
          gateReview = { workflowHash: sha256(liveWorkflow), previousHash: current?.value ?? null };
          if (hasDeploymentAdmissionGate(liveWorkflow, environmentName)) desiredHash = admissionHash;
        }
        if (typeof liveWorkflow === 'string' && isLegacyContractHashWorkflow(liveWorkflow)) {
          desiredHash = legacyHash;
          if (current?.value !== legacyHash) {
            warnings.push(
              `Workflow ${workflowPath} is pinned to a previous deployment contract check that includes sibling environments; recording the matching legacy hash so deploys stay unblocked.`
            );
          }
        }
      } catch (error) {
        verified = false;
        // Preserve a working legacy marker rather than overwriting it during a transient workflow-read error.
        if (current?.value && [admissionHash, scopedHash, legacyHash].includes(current.value)) desiredHash = current.value;
        warnings.push(
          `Cannot verify whether workflow ${workflowPath} supports scoped deployment contract hashes: `
          + (error instanceof Error ? error.message : String(error))
        );
      }
    }
    const matches = verified && current?.value === desiredHash;
    const preserveWorkingMarker = !verified && current?.value === desiredHash;
    return {
      action: action(
        matches || preserveWorkingMarker ? 'noop' : 'update',
        verified,
        matches
          ? 'GitHub Actions deployment contract is reconciled'
          : preserveWorkingMarker
            ? 'Preserving the existing deployment record while the workflow version cannot be verified'
            : `Record the reconciled ${environmentName} deployment contract in GitHub Actions`,
        desiredHash
      ),
      warnings,
    };
  } catch (error) {
    warnings.push(
      `Cannot observe GitHub Actions environment variable ${APPLIED_SPEC_HASH_VARIABLE} for ${repo}/${environmentName}: `
      + (error instanceof Error ? error.message : String(error))
    );
    return {
      action: action(
        'update',
        false,
        `Record the reconciled ${environmentName} deployment contract in GitHub Actions`,
        scopedHash
      ),
      warnings,
    };
  }
}

export async function applyGitHubActionsAppliedSpecHash(params: {
  project: Project;
  environmentName: string;
  desiredHash: string;
  spec: ProjectSpec;
  gateReview?: unknown;
}): Promise<{ success: boolean; message: string; error?: string; data?: Record<string, unknown> }> {
  const { project, environmentName, desiredHash } = params;
  const writer = await verifiedGitHubCiWriter(project);
  if ('result' in writer) return writer.result;
  const { adapter, repository: repo, owner, repo: repoName } = writer;

  try {
    if (deploymentAdmissionHashForApply(params.spec, environmentName) !== environmentDeploymentContractHashForApply(params.spec, environmentName)) {
      const env = params.spec.environments[environmentName]!;
      const review = asRecord(params.gateReview);
      const [workflow, current] = await Promise.all([
        adapter.getFileContent(owner, repoName, branchDeployWorkflowPath(env.hosting.provider, environmentName), env.deploy?.branch ?? 'main'),
        adapter.getEnvironmentVariable(owner, repoName, environmentName, APPLIED_SPEC_HASH_VARIABLE),
      ]);
      if (!workflow || !review || sha256(workflow) !== review.workflowHash || (current?.value ?? null) !== review.previousHash
        || desiredHash !== (hasDeploymentAdmissionGate(workflow, environmentName) ? deploymentAdmissionHashForApply
          : isLegacyContractHashWorkflow(workflow) ? legacyEnvironmentDeploymentContractHashForApply
          : environmentDeploymentContractHashForApply)(params.spec, environmentName)) {
        return { success: false, message: 'The reviewed deployment workflow or applied record changed. Run hv_plan again.' };
      }
    }
    await adapter.setEnvironmentVariable(
      owner,
      repoName,
      environmentName,
      APPLIED_SPEC_HASH_VARIABLE,
      desiredHash
    );
  } catch (error) {
    return {
      success: false,
      message: 'Failed to record the applied deployment contract',
      error: error instanceof Error ? error.message : String(error),
      data: { repository: repo, environmentName, variableName: APPLIED_SPEC_HASH_VARIABLE },
    };
  }

  persistCiBindingPatch(project, environmentName, {
    appliedSpecHash: {
      hash: desiredHash,
      variableName: APPLIED_SPEC_HASH_VARIABLE,
      updatedAt: new Date().toISOString(),
    },
  });
  return {
    success: true,
    message: `Recorded the reconciled ${environmentName} deployment contract in GitHub Actions`,
    data: {
      repository: repo,
      environmentName,
      variableName: APPLIED_SPEC_HASH_VARIABLE,
      desiredHash,
    },
  };
}

export type ManagedCiAppliedContractMismatch = {
  environment: string;
  targetRef: string;
  appliedHash: string | null;
  desiredHash: string;
};

/**
 * Preflight for hv_ci_trigger: when dispatching a managed GitHub Actions deploy
 * workflow (non-rollback), detect a definite HYPERVIBE_APPLIED_SPEC_HASH mismatch
 * before spending a runner on a guaranteed safety-gate failure. Fails open on
 * observation errors so the workflow gate remains the authoritative boundary.
 */
export async function checkManagedCiAppliedContractBeforeTrigger(params: {
  adapter: GitHubAdapter;
  owner: string;
  repo: string;
  spec: ProjectSpec;
  definition: string;
  ref: string;
  targetCommit?: string;
  inputs?: Record<string, string>;
}): Promise<ManagedCiAppliedContractMismatch | null> {
  if (params.inputs?.rollback === 'true') return null;
  const requestedBase = path.posix.basename(params.definition.trim());
  if (!requestedBase) return null;

  const matches = Object.entries(params.spec.environments)
    .filter(([envName, envSpec]) =>
      environmentUsesGitHubActionsDeploy(envSpec)
      && path.posix.basename(branchDeployWorkflowPath(envSpec.hosting.provider, envName)) === requestedBase
    );
  if (matches.length !== 1) return null;
  const [envName, envSpec] = matches[0]!;
  const workflowPath = branchDeployWorkflowPath(envSpec.hosting.provider, envName);
  const targetRef = params.inputs?.commit_sha?.trim() || params.targetCommit || params.ref;

  try {
    const [appliedVar, rawSpec] = await Promise.all([
      params.adapter.getEnvironmentVariable(params.owner, params.repo, envName, APPLIED_SPEC_HASH_VARIABLE),
      params.adapter.getFileContent(params.owner, params.repo, '.hypervibe/spec.json', targetRef),
    ]);
    if (!rawSpec) return null;
    const remoteSpec = JSON.parse(rawSpec) as Record<string, unknown>;
    const scopedHash = environmentDeploymentContractHash(remoteSpec, envName);
    const legacyHash = legacyEnvironmentDeploymentContractHash(remoteSpec, envName);
    const appliedHash = appliedVar?.value?.trim() || null;
    if (appliedHash === scopedHash && scopedHash === legacyHash) return null;
    const workflowContent = await params.adapter.getFileContent(params.owner, params.repo, workflowPath, params.ref);
    if (!workflowContent || !workflowContent.includes(APPLIED_SPEC_HASH_VARIABLE)) {
      return null;
    }
    const admission = hasDeploymentAdmissionGate(workflowContent, envName) ? deploymentAdmissionHash(remoteSpec, envName) : undefined;
    if (admission && appliedHash === admission) return null;
    const legacyOnly = isLegacyContractHashWorkflow(workflowContent);
    if (legacyOnly ? appliedHash === legacyHash : (appliedHash === scopedHash || appliedHash === legacyHash)) {
      return null;
    }
    return { environment: envName, targetRef, appliedHash, desiredHash: legacyOnly ? legacyHash : admission ?? scopedHash };
  } catch {
    return null;
  }
}

async function findVerifiedRelease(params: {
  adapter: GitHubAdapter;
  owner: string;
  repo: string;
  workflow: string;
  environmentName: string;
  targetSha: string;
}): Promise<{ runId: number; url: string } | null> {
  const runs = await params.adapter.listWorkflowRuns(params.owner, params.repo, params.workflow, { per_page: 50 });
  const expectedArtifact = managedCiReleaseArtifactName(params.environmentName, params.targetSha);
  const candidates = runs.workflow_runs.filter((run) =>
    run.status === 'completed'
    && run.conclusion === 'success'
    && (run.head_sha === params.targetSha || run.display_title?.includes(params.targetSha))
  );
  for (const run of candidates) {
    const artifacts = await params.adapter.listWorkflowRunArtifacts(params.owner, params.repo, run.id);
    if (artifacts.artifacts.some((artifact) =>
      artifact.name === expectedArtifact
      && artifact.expired === false
      && artifact.workflow_run?.id === run.id
    )) {
      return { runId: run.id, url: run.html_url };
    }
  }
  return null;
}

export async function planGitHubActionsRelease(params: {
  project: Project;
  environmentName: string;
  environmentSpec: EnvironmentSpec;
  dependsOn?: string[];
}): Promise<{ action?: PlanAction; warnings: string[] }> {
  const warnings: string[] = [];
  if (!environmentUsesGitHubActionsDeploy(params.environmentSpec)) return { warnings };
  const repository = parseGitHubRepoFromRemote(params.project.gitRemoteUrl);
  const [owner, repo] = repository?.split('/') ?? [];
  if (!repository || !owner || !repo) {
    warnings.push(`Cannot plan the ${params.environmentName} release required by post-release work.`);
    return { warnings };
  }
  const contract = resolveManagedWorkflowContract({
    project: params.project,
    environmentName: params.environmentName,
    environmentSpec: params.environmentSpec,
  });
  if (!contract.ok) {
    warnings.push(contract.error);
    return { warnings };
  }
  const {
    workflow,
    inputHash: workflowInputHash,
  } = contract;
  const action = (
    verified: boolean,
    reason: string,
    metadata: Record<string, unknown>,
    type: 'update' | 'noop' = 'update'
  ): PlanAction => ({
    id: `ci:github-actions:${params.environmentName}:release`,
    type,
    resource: { kind: 'ci', name: `release:${params.environmentName}`, provider: 'github' },
    verified,
    reason,
    ...(type === 'update' && params.dependsOn?.length ? { dependsOn: params.dependsOn } : {}),
    metadata: {
      operation: GITHUB_ACTIONS_RELEASE_OPERATION,
      repository,
      environmentName: params.environmentName,
      workflow: workflow.path,
      ref: workflow.branch,
      ...metadata,
    },
  });
  const adapterResult = getGitHubAdapter(repository);
  if ('error' in adapterResult) {
    warnings.push(`Cannot observe the exact release required before post-release work: ${adapterResult.error}`);
    return {
      action: action(false, `Cannot verify the ${params.environmentName} release required before post-release work`, {
        blockedReason: 'github_release_observation_unknown',
      }),
      warnings,
    };
  }
  try {
    const workflowObservation = await observeManagedWorkflowFiles({
      adapter: adapterResult.adapter,
      owner,
      repo,
      contract,
    });
    if (workflowObservation.acceptance === 'drift') {
      return {
        action: action(true, `Cannot release through unaccepted workflow ${workflow.path}`, {
          blockedReason: 'github_release_workflow_drift',
        }),
        warnings,
      };
    }
    const ref = await adapterResult.adapter.getRef(owner, repo, `heads/${workflow.branch}`);
    const targetSha = ref?.object.sha;
    if (!targetSha || !/^[0-9a-f]{40}$/i.test(targetSha)) {
      return {
        action: action(true, `GitHub branch ${workflow.branch} has no exact commit to release`, {
          blockedReason: 'github_release_ref_absent',
        }),
        warnings,
      };
    }
    const existing = await findVerifiedRelease({
      adapter: adapterResult.adapter,
      owner,
      repo,
      workflow: workflow.path,
      environmentName: params.environmentName,
      targetSha,
    });
    const mustReleaseAfterPrerequisites = Boolean(params.dependsOn?.length);
    return {
      action: action(
        true,
        existing && !mustReleaseAfterPrerequisites
          ? `Exact commit ${targetSha} is already verified as deployed`
          : `Deploy and verify exact commit ${targetSha} before post-release work`,
        {
          targetSha,
          workflowInputHash,
          workflowContentHash: workflowObservation.liveContentHash,
          forceRelease: mustReleaseAfterPrerequisites,
        },
        existing && !mustReleaseAfterPrerequisites ? 'noop' : 'update'
      ),
      warnings,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warnings.push(`Cannot observe the exact release required before post-release work: ${message}`);
    return {
      action: action(false, `Cannot verify the ${params.environmentName} release required before post-release work`, {
        blockedReason: 'github_release_observation_unknown',
      }),
      warnings,
    };
  }
}

export function isGitHubActionsReleaseAction(action: PlanAction): boolean {
  return action.metadata?.operation === GITHUB_ACTIONS_RELEASE_OPERATION;
}

export async function applyGitHubActionsRelease(params: {
  project: Project;
  environmentName: string;
  environmentSpec: EnvironmentSpec;
  workflow: string;
  ref: string;
  targetSha: string;
  workflowInputHash: string;
  workflowContentHash: string;
  forceRelease?: boolean;
  timeoutMs?: number;
  pollIntervalMs?: number;
}): Promise<{ success: boolean; status?: 'pending' | 'blocked'; message: string; error?: string; data?: Record<string, unknown> }> {
  const repository = parseGitHubRepoFromRemote(params.project.gitRemoteUrl);
  const [owner, repo] = repository?.split('/') ?? [];
  if (!repository || !owner || !repo) {
    return { success: false, status: 'blocked', message: 'GitHub repository is missing', error: 'Set project gitRemoteUrl to a GitHub remote.' };
  }
  const adapterResult = getGitHubAdapter(repository);
  if ('error' in adapterResult) {
    return { success: false, status: 'blocked', message: 'GitHub adapter unavailable', error: adapterResult.error };
  }
  const adapter = adapterResult.adapter;
  const contract = resolveManagedWorkflowContract({
    project: params.project,
    environmentName: params.environmentName,
    environmentSpec: params.environmentSpec,
  });
  if (!contract.ok) {
    return {
      success: false,
      status: 'blocked',
      message: 'Managed release target is missing',
      error: contract.error,
    };
  }
  const { workflow, inputHash: workflowInputHash } = contract;
  if (
    workflow.path !== params.workflow
    || workflow.branch !== params.ref
    || workflowInputHash !== params.workflowInputHash
  ) {
    return {
      success: false,
      status: 'blocked',
      message: 'Managed release workflow contract changed',
      error: 'The reviewed workflow path, ref, or input contract changed. Re-run hv_plan.',
    };
  }
  try {
    const observation = await observeManagedWorkflowFiles({
      adapter,
      owner,
      repo,
      contract,
    });
    if (observation.acceptance === 'drift' || observation.liveContentHash !== params.workflowContentHash) {
      return {
        success: false,
        status: 'blocked',
        message: 'Managed release workflow changed after planning',
        error: 'The live reviewed workflow content changed or now requires publication. Re-run hv_plan.',
      };
    }
  } catch (error) {
    return {
      success: false,
      status: 'blocked',
      message: 'Managed release workflow could not be verified',
      error: error instanceof Error ? error.message : String(error),
    };
  }
  const alreadyReleased = params.forceRelease
    ? null
    : await findVerifiedRelease({
      adapter,
      owner,
      repo,
      workflow: params.workflow,
      environmentName: params.environmentName,
      targetSha: params.targetSha,
    });
  const storedSpec = new SpecStore().get(params.project)?.spec;
  const releaseEnvironment = new EnvironmentRepository().findByProjectAndName(params.project.id, params.environmentName);
  const credentialPending = releaseEnvironment && Object.keys(pendingCredentialOperations(releaseEnvironment)).length > 0;
  if (credentialPending && !storedSpec) return { success: false, status: 'blocked', message: 'Credential rollout requires the accepted project spec.' };
  let existingCredentialActivation: Awaited<ReturnType<typeof observeGitHubCredentialRollout>> = [];
  if (alreadyReleased && credentialPending && storedSpec) {
    try { existingCredentialActivation = await observeGitHubCredentialRollout({ project: params.project, spec: storedSpec, runId: String(alreadyReleased.runId) }); }
    catch { /* An older release has no authority for the replacement; dispatch the reviewed new release. */ }
  }
  if (alreadyReleased && (!credentialPending || existingCredentialActivation.length)) {
    return {
      success: true,
      message: `Verified deployed commit ${params.targetSha}`,
      data: { repository, workflow: params.workflow, targetSha: params.targetSha, runId: alreadyReleased.runId, url: alreadyReleased.url },
    };
  }

  const before = await adapter.listWorkflowRuns(owner, repo, params.workflow, { per_page: 50 });
  const existingRunIds = new Set(before.workflow_runs.map((run) => run.id));
  const dispatchFailure = await managedWorkflowDispatchTargetFailure({
    adapter,
    owner,
    repo,
    branch: params.ref,
    expectedSha: params.targetSha,
  });
  if (dispatchFailure) {
    const [reason, error] = dispatchFailure;
    return {
      success: false,
      status: 'blocked',
      message: reason === 'default-branch'
        ? 'Managed release default branch changed after planning'
        : reason === 'branch'
          ? 'Managed release branch changed after planning'
          : 'Managed release branch could not be verified',
      error: `${error}${reason === 'observation-failed' ? '' : ' Re-run hv_plan.'}`,
    };
  }
  let dispatchInputs: Record<string, string> = { commit_sha: params.targetSha };
  try {
    if (storedSpec) dispatchInputs = await prepareGitHubCredentialRollout({ project: params.project, spec: storedSpec, definition: params.workflow, ref: params.ref, inputs: dispatchInputs });
  } catch {
    return { success: false, status: 'blocked', message: 'Managed credential rollout preparation could not verify the exact reviewed workflow. Re-run hv_plan.' };
  }
  await adapter.triggerWorkflow(owner, repo, params.workflow, params.ref, dispatchInputs);
  const deadline = Date.now() + (params.timeoutMs ?? RELEASE_WAIT_TIMEOUT_MS);
  let selectedRun: Awaited<ReturnType<GitHubAdapter['listWorkflowRuns']>>['workflow_runs'][number] | undefined;
  while (Date.now() < deadline) {
    const observed = await adapter.listWorkflowRuns(owner, repo, params.workflow, { per_page: 50 });
    selectedRun = selectedRun
      ? observed.workflow_runs.find((run) => run.id === selectedRun?.id)
      : observed.workflow_runs.find((run) =>
        !existingRunIds.has(run.id)
        && run.event === 'workflow_dispatch'
        && (run.head_sha === params.targetSha || run.display_title?.includes(params.targetSha))
      );
    if (selectedRun?.status === 'completed') break;
    await new Promise((resolve) => setTimeout(resolve, params.pollIntervalMs ?? RELEASE_POLL_INTERVAL_MS));
  }
  if (!selectedRun || selectedRun.status !== 'completed') {
    return {
      success: true,
      status: 'pending',
      message: `The exact-SHA ${params.environmentName} release is still running`,
      data: { repository, workflow: params.workflow, targetSha: params.targetSha, ...(selectedRun ? { runId: selectedRun.id, url: selectedRun.html_url } : {}) },
    };
  }
  if (selectedRun.conclusion !== 'success') {
    return {
      success: false,
      message: `The exact-SHA ${params.environmentName} release failed`,
      error: `GitHub Actions run ${selectedRun.id} concluded ${selectedRun.conclusion ?? 'without a conclusion'}.`,
      data: { repository, workflow: params.workflow, targetSha: params.targetSha, runId: selectedRun.id, url: selectedRun.html_url },
    };
  }
  const artifacts = await adapter.listWorkflowRunArtifacts(owner, repo, selectedRun.id);
  const expectedArtifact = managedCiReleaseArtifactName(params.environmentName, params.targetSha);
  const releaseEvidence = artifacts.artifacts.find((artifact) =>
    artifact.name === expectedArtifact
    && artifact.expired === false
    && artifact.workflow_run?.id === selectedRun?.id
  );
  if (!releaseEvidence) {
    return {
      success: false,
      message: `The exact-SHA ${params.environmentName} release lacked verified release evidence`,
      error: `Successful run ${selectedRun.id} did not emit ${expectedArtifact}.`,
      data: { repository, workflow: params.workflow, targetSha: params.targetSha, runId: selectedRun.id, url: selectedRun.html_url },
    };
  }
  let credentialActivation: Awaited<ReturnType<typeof observeGitHubCredentialRollout>> = [];
  try {
    if (storedSpec) credentialActivation = await observeGitHubCredentialRollout({ project: params.project, spec: storedSpec, runId: String(selectedRun.id) });
  } catch {
    return { success: false, status: 'pending', message: 'The managed release finished, but credential activation evidence remains unverified.',
      data: { repository, workflow: params.workflow, targetSha: params.targetSha, runId: selectedRun.id, url: selectedRun.html_url } };
  }
  return {
    success: true,
    message: `Deployed and verified exact commit ${params.targetSha}`,
    data: { repository, workflow: params.workflow, targetSha: params.targetSha, runId: selectedRun.id, url: selectedRun.html_url, artifactId: releaseEvidence.id, ...(credentialActivation.length ? { credentialActivation } : {}) },
  };
}

function persistCiBindingPatch(
  project: Project,
  environmentName: string,
  patch: Record<string, unknown>
): void {
  const envRepo = new EnvironmentRepository();
  const environment = envRepo.findByProjectAndName(project.id, environmentName)
    ?? envRepo.create({ projectId: project.id, name: environmentName });
  const ci = asRecord(environment.platformBindings.ci) ?? {};
  envRepo.updatePlatformBindings(environment.id, {
    ci: {
      ...ci,
      ...patch,
    },
  });
}
