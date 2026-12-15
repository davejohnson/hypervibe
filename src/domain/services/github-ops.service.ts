import { readFileSync } from 'node:fs';
import { iosReleaseAttemptRuntimeBase64 } from './ios-release-attempt.js';
import { productionReleaseSourceStep } from './production-release-source.js';
import { releaseSourceRuntimeBase64 } from './github-release-source.js';
import { iosBuildContractFingerprint } from './ios-release-evidence.js';
import { API_RELEASE_WORKFLOW_RENDERER_REVISION, buildApiReleaseWorkflowSteps } from './api-release-workflow.js';
import { createHash } from 'crypto';
import { canonicalJsonSha256 } from '../../lib/canonical-json.js';
import { ConnectionRepository } from '../../adapters/db/repositories/connection.repository.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import { GitHubAdapter } from '../../adapters/providers/github/github.adapter.js';
import type { GitHubCredentials } from '../../adapters/providers/github/github.adapter.js';
import type { Project } from '../entities/project.entity.js';
import { projectSpecSchema, type IosSpec } from '../spec/spec.schema.js';
import { stripRetiredSpecFields } from '../spec/retired-spec-fields.js';
import { effectiveRuntimeInstallCommand, type ProjectRuntime } from '../spec/project-runtime.js';
import { providerRegistry } from '../registry/provider.registry.js';
import { connectionVerificationMessage, formatConnectionGuidance } from './connection-guidance.js';
import { buildIosReleaseWorkflow, CLOUD_RUN_IOS_RELEASE_RENDERER_REVISION, IOS_RELEASE_WORKFLOW_RENDERER_REVISION } from './ios-release-workflow.service.js';
import { resolveReviewedBranchDeployTargets } from './managed-ci-targets.js';
import {
  MANAGED_CI_DEPLOYMENT_CONTRACT_RUNTIME_SOURCE,
  MANAGED_CI_RELEASE_EVIDENCE_VERSION,
  MANAGED_CI_CREDENTIAL_ACTIVATION_RUNTIME_SOURCE,
  MANAGED_CI_RELEASE_EVIDENCE_FILE,
  managedCiReleaseArtifactPrefix,
} from './managed-ci-evidence.js';
export { IOS_RELEASE_REQUIRED_SECRETS } from './ios-release-workflow.service.js';
import type {
  BranchDeployEnvironmentKind,
  BranchDeployProvider,
  BranchDeployReleaseTarget,
  BranchDeployTarget,
  BranchDeployWorkflow,
} from '../ports/ci-deploy.port.js';

const connectionRepo = new ConnectionRepository();
const projectSpecRepo = new ProjectSpecRepository();


/**
 * Get a GitHub adapter, using scoped connection if available.
 * @param scopeHint - Optional scope hint (e.g., "owner/repo" or "owner/*") for finding scoped tokens
 */
/** `connectionScope` is the scope of the saved connection that matched (null for the unscoped one), not the repository asked about. */
export function getGitHubAdapter(scopeHint?: string): { adapter: GitHubAdapter; connectionScope: string | null } | { error: string; connectionMissing?: true } {
  const connection = connectionRepo.findPreferredMatch('github', scopeHint);
  if (!connection) {
    return { connectionMissing: true, error: `No verified GitHub connection found. ${formatConnectionGuidance('github', { scope: scopeHint })}` };
  }
  if (connection.status !== 'verified') return { error: connectionVerificationMessage(connection) };

  const secretStore = getSecretStore();
  const credentials = secretStore.decryptObject<GitHubCredentials>(connection.credentialsEncrypted);
  const adapter = new GitHubAdapter();
  adapter.connect(credentials, connectionRepo.onCredentialRejected(connection));

  return { adapter, connectionScope: connection.scope };
}

/** Usage is read-only and optional: a missing connection or permission is an answer, not a failure. */
export async function actionsUsage(slug: string): ReturnType<GitHubAdapter['readActionsUsage']> {
  const [owner, repo] = slug.split('/');
  if (!owner || !repo || slug.split('/').length !== 2) return { state: 'unknown', reason: 'The GitHub repository could not be determined.' };
  const result = getGitHubAdapter(slug);
  if ('error' in result) return { state: 'unknown', reason: 'No verified GitHub connection covers this repository.' };
  return result.adapter.readActionsUsage(owner, repo);
}


export type {
  BranchDeployEnvironmentKind,
  BranchDeployProvider,
  BranchDeployTarget,
  BranchDeployWorkflow,
};

// Rollback dispatches pin the latest and source workflow attempts; rev 10 scopes deployment contract hashes per environment.
export const GITHUB_ACTIONS_WORKFLOW_RENDERER_REVISION = 10;
const GITHUB_ACTIONS_PROMOTION_RENDERER_REVISION = 2;
export const GITHUB_ACTIONS_SERVER_PROGRAM_REVISION = 1;

function migrationWorkflowInput(migration: { includeStep: boolean; command?: string }) {
  return {
    includeStep: migration.includeStep,
    ...(migration.includeStep && migration.command ? { command: migration.command } : {}),
  };
}

/** Stable identity for reviewed inputs that can change generated workflow behavior. */
export function githubActionsWorkflowInputHash(params: {
  provider: string;
  target: BranchDeployTarget;
  migration: { includeStep: boolean; command?: string };
  ios?: IosSpec;
}, productionSourceRevision: 0 | 1 = 1, rendererRevision = GITHUB_ACTIONS_WORKFLOW_RENDERER_REVISION): string {
  const target = { ...params.target };
  delete target.providerImageUris;
  delete target.programFingerprint;
  delete target.deploymentContractFingerprint;
  const providerRendererRevision = providerRegistry.getMetadata(params.provider)?.orchestration?.ci?.rendererRevision;
  const ios = params.ios?.release
    ? {
        rendererRevision: params.target.cloudRunIosRelease ? CLOUD_RUN_IOS_RELEASE_RENDERER_REVISION : IOS_RELEASE_WORKFLOW_RENDERER_REVISION,
        buildContractFingerprint: iosBuildContractFingerprint(params.ios!, params.target.runtime),
        bundleId: params.ios.bundleId,
        release: params.ios.release,
      }
    : undefined;
  return canonicalJsonSha256({
    version: 1,
    rendererRevision,
    ...(target.kind === 'production' && productionSourceRevision === 1 ? { productionSourceRevision } : {}),
    ...(providerRendererRevision !== undefined ? { providerRendererRevision } : {}),
    provider: params.provider,
    target,
    migration: migrationWorkflowInput(params.migration),
    ...(ios ? { ios } : {}),
    ...(target.api ? { apiRendererRevision: API_RELEASE_WORKFLOW_RENDERER_REVISION } : {}),
    ...(target.promoteFromEnvironment ? { promotionRendererRevision: GITHUB_ACTIONS_PROMOTION_RENDERER_REVISION } : {}),
  });
}

/**
 * Stable server release compatibility contract. Repository trigger policy,
 * iOS release settings, renderer migrations, and provider ids do not change
 * the application program carried by an immutable server image.
 */
export function githubActionsServerProgramFingerprint(params: {
  provider: string;
  target: BranchDeployTarget;
  migration: { includeStep: boolean; command?: string };
}): string {
  const runtimeResources = params.target.runtimeResources
    ?.map((resource) => ({
      logicalName: resource.logicalName,
      workloadKind: resource.workloadKind,
      startCommand: resource.startCommand,
      healthCheckPath: resource.healthCheckPath,
    }))
    .sort((left, right) => left.logicalName.localeCompare(right.logicalName));
  const releaseCommands = params.target.releaseCommands
    ?.map(({ serviceName, command }) => ({ serviceName, command }))
    .sort((left, right) => left.serviceName.localeCompare(right.serviceName));
  return canonicalJsonSha256({
    version: GITHUB_ACTIONS_SERVER_PROGRAM_REVISION,
    provider: params.provider,
    runtime: params.target.runtime,
    containerStartCommand: params.target.containerStartCommand,
    runtimeResources,
    releaseCommands,
    migration: migrationWorkflowInput(params.migration),
  });
}

export function resolveBranchDeployTargets(project: Project, installedPromotion?: { target: string; source: string }, mobileEnvironment?: string): ReturnType<typeof resolveReviewedBranchDeployTargets> {
  const specRow = projectSpecRepo.findLatest(project.id);
  const parsedSpec = specRow ? projectSpecSchema.safeParse(stripRetiredSpecFields(specRow.document).document) : null;
  if (parsedSpec?.success) {
    const resolved = resolveReviewedBranchDeployTargets(project, parsedSpec.data, installedPromotion, mobileEnvironment);
    const byEnvironment = new Map(resolved.targets.map((target) => [target.environmentName, target]));
    const resolving = new Set<string>();
    const resolveProgram = (target: BranchDeployTarget): string => {
      if (target.programFingerprint) return target.programFingerprint;
      if (resolving.has(target.environmentName)) {
        throw new Error(`Managed CI promotion sources contain a cycle at "${target.environmentName}".`);
      }
      resolving.add(target.environmentName);
      const source = target.promoteFromEnvironment
        ? byEnvironment.get(target.promoteFromEnvironment)
        : undefined;
      if (source) {
        target.promoteFromProgramFingerprint = resolveProgram(source);
      }
      const environment = parsedSpec.data.environments[target.environmentName]!;
      target.programFingerprint = githubActionsServerProgramFingerprint({
        provider: environment.hosting.provider,
        target,
        migration: resolved.migrationFor(target),
      });
      resolving.delete(target.environmentName);
      return target.programFingerprint;
    };
    resolved.targets.forEach(resolveProgram);
    return resolved;
  }
  throw new Error(`Managed CI for project "${project.name}" requires a valid reviewed project spec.`);
}

function buildMigrationStep(command: string, runtime: ProjectRuntime, target: BranchDeployTarget): string {
  // Migrations run app tooling (prisma, node scripts), so the runner needs
  // dependencies installed — the deploy steps that follow build a container
  // image and never run npm ci on the runner themselves.
  const installCommand = effectiveRuntimeInstallCommand(runtime);
  const setup = runtime.kind === 'node'
    ? `      - uses: actions/setup-node@v6
        if: steps.deploy.outputs.operation != 'rollback'
        with:
          node-version: '${runtime.version}'
          check-latest: true
          cache: 'npm'
      - name: Install dependencies for migrations
        if: steps.deploy.outputs.operation != 'rollback'
        run: ${installCommand}`
    : `      - uses: actions/setup-python@v6
        if: steps.deploy.outputs.operation != 'rollback'
        with:
          python-version: '${runtime.version}'
          check-latest: true
          cache: 'pip'
      - name: Install dependencies for migrations
        if: steps.deploy.outputs.operation != 'rollback'
        run: ${installCommand}`;
  return `${setup}
${target.kind === 'production' ? productionReleaseSourceStep('Recheck production branch before migrations', target.branch, true) : ''}      - name: Run migrations
        if: steps.deploy.outputs.operation != 'rollback'
        run: ${command}
        env:
          DATABASE_URL: \${{ secrets.DATABASE_URL }}
`;
}

function buildProviderDeploySteps(provider: BranchDeployProvider, target: BranchDeployTarget) {
  const ci = providerRegistry.getMetadata(provider)?.orchestration?.ci;
  if (!ci) {
    throw new Error(`GitHub Actions branch deploys are not supported for provider "${provider}".`);
  }
  return ci.buildGitHubActionsSteps(target);
}

function buildWorkflowTrigger(target: BranchDeployTarget): string {
  const dispatch = `  workflow_dispatch:
    inputs:
      commit_sha:
        description: 'Commit SHA to deploy. Defaults to the selected ref when omitted.'
        required: false
        type: string
      credential_operations:
        description: 'Non-secret accepted credential operation bindings supplied by Hypervibe.'
        required: false
        type: string
      rollback:
        description: 'Restore a previously verified release. Hypervibe sets this automatically.'
        required: false
        default: false
        type: boolean
      expected_latest_run_id:
        description: 'Latest observed deploy run. Hypervibe uses it to reject stale rollback dispatches.'
        required: false
        type: string
      expected_latest_run_attempt:
        description: 'Reviewed attempt of the latest deployment run.'
        required: false
        type: string
      source_workflow_run_attempt:
        description: 'Reviewed attempt that produced the selected release artifact.'
        required: false
        type: string
      source_artifact_id:
        description: 'Verified release artifact selected by Hypervibe for rollback.'
        required: false
        type: string
      source_workflow_run_id:
        description: 'Successful workflow run that emitted the verified rollback artifact.'
        required: false
        type: string`;
  if (!target.autoDeployOnPush) {
    return dispatch;
  }
  return `  push:
    branches: [${target.branch}]
${dispatch}`;
}

const admissionSource = readFileSync(new URL('../../../templates/managed-ci/deployment-admission.mjs', import.meta.url), 'utf8')
  .replace('export function deploymentAdmissionSpec', 'function deploymentAdmissionSpec').trim();

export function hasDeploymentAdmissionGate(content: string, environmentName: string): boolean {
  return content.includes(buildDeploymentContractStep(environmentName));
}

function buildDeploymentContractStep(environmentName: string): string {
  return `      - name: "Deployment safety gate: verify Hypervibe reconciliation"
        id: deployment_contract
        uses: actions/github-script@v9
        env:
          HYPERVIBE_RELEASE_VALIDATOR_PATH: \${{ runner.temp }}/hypervibe-release-evidence.cjs
          HYPERVIBE_RELEASE_VALIDATOR_SHA256: ${RELEASE_EVIDENCE_VALIDATION_RUNTIME_SHA256}
          HYPERVIBE_ENVIRONMENT: ${JSON.stringify(environmentName)}
          HYPERVIBE_APPLIED_SPEC_HASH: \${{ vars.HYPERVIBE_APPLIED_SPEC_HASH }}
          HYPERVIBE_DEPLOY_SHA: \${{ steps.deploy.outputs.sha }}
          HYPERVIBE_DEPLOY_OPERATION: \${{ steps.deploy.outputs.operation }}
        with:
          script: |
${indentWorkflowJavaScript(RELEASE_EVIDENCE_VALIDATION_LOADER)}
            const { deploymentContractFingerprint, legacyDeploymentContractFingerprint } = validatorModule.exports;
            const environmentName = process.env.HYPERVIBE_ENVIRONMENT;
            const appliedHash = (process.env.HYPERVIBE_APPLIED_SPEC_HASH || '').trim();
            const deploySha = (process.env.HYPERVIBE_DEPLOY_SHA || '').trim();
            if (process.env.HYPERVIBE_DEPLOY_OPERATION === 'rollback') {
              if (!/^[0-9a-f]{64}$/.test(appliedHash)) throw new Error('Rollback blocked for ' + environmentName + ': applied contract hash is missing or malformed.');
              const source = await github.rest.repos.getContent({
                ...context.repo, path: '.hypervibe/spec.json', ref: deploySha,
              });
              if (source.data.type !== 'file' || source.data.encoding !== 'base64') {
                throw new Error('Rollback source contract is missing or unreadable.');
              }
              const spec = JSON.parse(Buffer.from(source.data.content, 'base64').toString('utf8'));
              core.setOutput('fingerprint', deploymentContractFingerprint(spec, environmentName));
              core.setOutput('legacy_fingerprint', legacyDeploymentContractFingerprint(spec, environmentName));
              return;
            }
            const { readFileSync } = require('fs');
            const spec = JSON.parse(readFileSync('.hypervibe/spec.json', 'utf8'));
${indentWorkflowJavaScript(admissionSource)}
            const desiredHash = deploymentContractFingerprint(deploymentAdmissionSpec(spec, environmentName), environmentName);
            const sourceHash = deploymentContractFingerprint(spec, environmentName);
            const legacyHash = legacyDeploymentContractFingerprint(spec, environmentName);
            core.info('Desired Hypervibe contract hash: ' + desiredHash);
            core.info('Applied Hypervibe contract hash: ' + (appliedHash || '(missing)'));
            if (!appliedHash || (appliedHash !== desiredHash && appliedHash !== sourceHash && appliedHash !== legacyHash)) {
              const annotationTitle = 'Deployment blocked — Hypervibe reconciliation required';
              const cause = !appliedHash
                ? 'applied hash missing'
                : 'desired and applied hashes differ';
              const failureMessage = !appliedHash
                ? 'Deployment blocked for ' + environmentName + ': applied contract hash is missing.'
                : 'Deployment blocked for ' + environmentName + ': desired and applied contract hashes differ.';

              core.error(failureMessage, { title: annotationTitle });
              await core.summary
                .addHeading('🚧 ' + annotationTitle, 2)
                .addRaw('**This is not an application build or test failure. No image was built and nothing was deployed.**')
                .addBreak()
                .addRaw(
                  'The desired ' + environmentName + ' infrastructure contract for commit \`'
                  + deploySha
                  + '\` does not match the last contract applied through Hypervibe.'
                )
                .addBreak()
                .addRaw('**Cause:** ' + cause)
                .addBreak()
                .addTable([
                  [{ data: 'Field', header: true }, { data: 'Value', header: true }],
                  ['Environment', environmentName],
                  ['Desired hash', desiredHash],
                  ['Applied hash', appliedHash || 'missing'],
                  ['Prevented commit', deploySha],
                ])
                .addHeading('Next', 3)
                .addList([
                  'Check out commit \`' + deploySha + '\`.',
                  'Run \`hv_status\` for \`' + environmentName + '\`.',
                  'Run \`hv_plan\` for \`' + environmentName + '\`.',
                  'Review and apply that exact plan with \`hv_apply\`.',
                  'Retrigger this workflow with \`hv_ci_trigger\`.',
                ], true)
                .write();
              core.setFailed(failureMessage);
              return;
            }
            core.setOutput('fingerprint', sourceHash);
`;
}

function releaseTargetForWorkflow(
  target: BranchDeployTarget
): BranchDeployReleaseTarget {
  if (!target.releaseTarget) {
    throw new Error(`Managed CI target ${target.environmentName} has no reviewed release bindings.`);
  }
  return target.releaseTarget;
}

function programFingerprintForWorkflow(target: BranchDeployTarget): string {
  if (!/^[0-9a-f]{64}$/.test(target.programFingerprint ?? '')) {
    throw new Error(`Managed CI target ${target.environmentName} has no reviewed program fingerprint.`);
  }
  return target.programFingerprint!;
}

function indentWorkflowShell(script: string): string {
  return script
    .trim()
    .split('\n')
    .map((line) => `          ${line}`)
    .join('\n');
}

const RELEASE_EVIDENCE_VALIDATION_RUNTIME = `
const { createHash } = require('crypto');
${MANAGED_CI_DEPLOYMENT_CONTRACT_RUNTIME_SOURCE}
function exactEvidenceKeys(value, expected) {
  const record = asEvidenceRecord(value);
  return Boolean(record)
    && JSON.stringify(Object.keys(record).sort()) === JSON.stringify([...expected].sort());
}
function sameEvidence(left, right) {
  return JSON.stringify(canonicalizeEvidence(left)) === JSON.stringify(canonicalizeEvidence(right));
}

function normalizeEvidenceScope(value) {
  const scope = asEvidenceRecord(value);
  if (!scope || !exactEvidenceKeys(scope, ['providerProjectId', 'providerEnvironmentId', 'providerRegion', 'providerScope'].filter((key) => scope[key] !== undefined))) {
    throw new Error('Release target scope is malformed');
  }
  for (const key of ['providerProjectId', 'providerEnvironmentId', 'providerRegion']) {
    if (scope[key] !== undefined && (typeof scope[key] !== 'string' || !scope[key].trim())) {
      throw new Error('Release target scope field ' + key + ' is malformed');
    }
  }
  if (scope.providerScope !== undefined) {
    const nativeScope = asEvidenceRecord(scope.providerScope);
    if (!nativeScope || Object.keys(nativeScope).length === 0
        || Object.entries(nativeScope).some(([key, value]) => !key.trim() || typeof value !== 'string' || !value.trim())) {
      throw new Error('Release target provider scope is malformed');
    }
  }
  return canonicalizeEvidence(scope);
}

function normalizeEvidenceResource(value, withImage) {
  const expectedKeys = ['logicalName', 'workloadKind', 'providerResourceType', 'providerResourceId'];
  if (withImage) expectedKeys.push('imageUri');
  if (!exactEvidenceKeys(value, expectedKeys)) {
    throw new Error('Release evidence resource is malformed');
  }
  const resource = asEvidenceRecord(value);
  if (typeof resource.logicalName !== 'string' || !resource.logicalName.trim()
      || !['web', 'worker', 'cron'].includes(resource.workloadKind)
      || !['service', 'job'].includes(resource.providerResourceType)
      || typeof resource.providerResourceId !== 'string' || !resource.providerResourceId.trim()
      || (resource.providerResourceType === 'job' && resource.workloadKind !== 'cron')) {
    throw new Error('Release evidence resource identity is malformed');
  }
  const normalized = {
    logicalName: resource.logicalName,
    workloadKind: resource.workloadKind,
    providerResourceType: resource.providerResourceType,
    providerResourceId: resource.providerResourceId,
  };
  if (!withImage) return normalized;
  const imageUri = resource.imageUri === null
    ? null
    : typeof resource.imageUri === 'string' ? resource.imageUri.trim().toLowerCase() : undefined;
  if (imageUri === undefined || (imageUri !== null && !/^[^\\s@]+@sha256:[0-9a-f]{64}$/.test(imageUri))) {
    throw new Error('Release evidence resource image is malformed');
  }
  return { ...normalized, imageUri };
}

function normalizeEvidenceResources(value, withImage) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('Release evidence must contain at least one exact provider resource');
  }
  const resources = value.map((entry) => normalizeEvidenceResource(entry, withImage))
    .sort((left, right) => left.logicalName.localeCompare(right.logicalName)
      || left.providerResourceType.localeCompare(right.providerResourceType)
      || left.providerResourceId.localeCompare(right.providerResourceId));
  if (new Set(resources.map((entry) => entry.logicalName)).size !== resources.length
      || new Set(resources.map((entry) => entry.providerResourceType + ':' + entry.providerResourceId)).size !== resources.length) {
    throw new Error('Release evidence contains duplicate logical or provider resources');
  }
  return resources;
}

function expectedReleaseTarget(provider, environment, serviceNamesValue, scopeValue, resourcesValue, fingerprint) {
  let serviceNames;
  try {
    serviceNames = JSON.parse(serviceNamesValue);
  } catch {
    throw new Error('Reviewed release service set is invalid JSON');
  }
  if (!provider || !environment || !Array.isArray(serviceNames) || serviceNames.length === 0
      || serviceNames.some((name) => typeof name !== 'string' || !name.trim())
      || new Set(serviceNames).size !== serviceNames.length) {
    throw new Error('Reviewed release provider, environment, or service set is incomplete');
  }
  let scope;
  let resources;
  try {
    scope = normalizeEvidenceScope(JSON.parse(scopeValue));
    resources = normalizeEvidenceResources(JSON.parse(resourcesValue), false);
  } catch (error) {
    throw new Error('Reviewed release target is incomplete: ' + error.message);
  }
  const expectedNames = [...serviceNames].sort();
  const actualNames = resources.map((resource) => resource.logicalName).sort();
  if (JSON.stringify(expectedNames) !== JSON.stringify(actualNames)) {
    throw new Error('Reviewed release target does not cover the exact desired service set');
  }
  const calculated = createHash('sha256').update(JSON.stringify(canonicalizeEvidence({
    version: 1,
    provider,
    environment,
    scope,
    resources,
  })), 'utf8').digest('hex');
  if (!/^[0-9a-f]{64}$/.test(fingerprint) || calculated !== fingerprint) {
    throw new Error('Reviewed release bindings fingerprint is stale');
  }
  return { scope, resources, bindingsFingerprint: fingerprint };
}

${MANAGED_CI_CREDENTIAL_ACTIVATION_RUNTIME_SOURCE}

function credentialActivationForRelease(operations, deployments, resources) {
  if (!asEvidenceRecord(operations) || !Array.isArray(deployments)) throw new Error('Credential activation input is malformed');
  const seen = new Set();
  for (const entry of deployments) {
    if (!exactEvidenceKeys(entry, ['serviceId', 'deploymentIds', ...(entry && entry.configurationVersion !== undefined ? ['configurationVersion'] : [])]) || seen.has(entry.serviceId) || !resources.some((resource) => resource.providerResourceId === entry.serviceId)) throw new Error('Credential deployment is not an exact reviewed resource');
    seen.add(entry.serviceId);
  }
  const result = [];
  for (const [service, operation] of Object.entries(operations)) {
    if (!exactEvidenceKeys(operation, ['serviceId', 'operationId', ...(operation && operation.configurationVersion !== undefined ? ['configurationVersion'] : [])]) || !resources.some((resource) => resource.logicalName === service && resource.providerResourceId === operation.serviceId)) throw new Error('Credential operation is not an exact reviewed resource');
    const deployment = deployments.find((entry) => entry.serviceId === operation.serviceId);
    if (deployment?.configurationVersion !== operation.configurationVersion) throw new Error('Credential deployment does not prove the accepted configuration version');
    if (deployment) result.push({ service, serviceId: operation.serviceId, operationId: operation.operationId, deploymentIds: deployment.deploymentIds, ...(deployment.configurationVersion !== undefined ? { configurationVersion: deployment.configurationVersion } : {}) });
  }
  return normalizeCredentialActivation({ version: 1, operations: result }, resources);
}

function validateReleaseEvidence(evidence, expected) {
  const failure = () => {
    throw new Error(expected.label + ' release evidence does not match the exact reviewed provider, environment, repository, SHA, scope, bindings fingerprint, resources, program, deployment contract provenance, and immutable image');
  };
  try {
    const acceptedFingerprints = Array.isArray(expected.acceptedDeploymentContractFingerprints)
      && expected.acceptedDeploymentContractFingerprints.length > 0
      ? expected.acceptedDeploymentContractFingerprints
      : [expected.deploymentContractFingerprint];
    if (!exactEvidenceKeys(evidence, ['deploymentContractFingerprint', 'environment', 'programFingerprint', 'provider', 'source', 'target', 'verifiedAt', 'version', ...(evidence && evidence.credentialActivation !== undefined ? ['credentialActivation'] : [])])
        || evidence.version !== ${MANAGED_CI_RELEASE_EVIDENCE_VERSION}
        || evidence.provider !== expected.provider
        || evidence.environment !== expected.environment
        || evidence.programFingerprint !== expected.programFingerprint
        || acceptedFingerprints.some((value) => !/^[0-9a-f]{64}$/.test(value || ''))
        || !/^[0-9a-f]{64}$/.test(evidence.deploymentContractFingerprint || '')
        || !acceptedFingerprints.includes(evidence.deploymentContractFingerprint)
        || typeof evidence.verifiedAt !== 'string'
        || Number.isNaN(Date.parse(evidence.verifiedAt))
        || !exactEvidenceKeys(evidence.source, ['repository', 'sha'])
        || evidence.source.repository !== expected.repository
        || String(evidence.source.sha || '').toLowerCase() !== expected.sha
        || !exactEvidenceKeys(evidence.target, ['bindingsFingerprint', 'resources', 'scope'])
        || evidence.target.bindingsFingerprint !== expected.target.bindingsFingerprint
        || !sameEvidence(normalizeEvidenceScope(evidence.target.scope), expected.target.scope)) {
      failure();
    }
    const resources = normalizeEvidenceResources(evidence.target.resources, true);
    const identities = resources.map(({ imageUri: _imageUri, ...identity }) => identity);
    if (!sameEvidence(identities, expected.target.resources)) failure();
    const images = resources.map((resource) => resource.imageUri);
    if (expected.requireImmutableImage
        && (images.some((imageUri) => imageUri === null) || new Set(images).size !== 1)) {
      failure();
    }
    if (evidence.credentialActivation !== undefined) normalizeCredentialActivation(evidence.credentialActivation, resources);
    return { resources, imageUri: images[0] ?? null };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(expected.label + ' release evidence')) throw error;
    failure();
  }
}

module.exports = {
  deploymentContractFingerprint,
  legacyDeploymentContractFingerprint,
  expectedReleaseTarget,
  validateReleaseEvidence,
  credentialActivationForRelease,
};
`;

const RELEASE_EVIDENCE_VALIDATION_RUNTIME_SHA256 = createHash('sha256')
  .update(`${RELEASE_EVIDENCE_VALIDATION_RUNTIME.trim()}\n`, 'utf8')
  .digest('hex');

/** Shared with the declared-task CI consumer; never interpolate runtime inputs. */
export function releaseEvidenceValidationRuntime(): string {
  return RELEASE_EVIDENCE_VALIDATION_RUNTIME;
}

const RELEASE_EVIDENCE_VALIDATION_LOADER = `
const { createHash: createValidatorHash } = require('crypto');
const { readFileSync: readValidatorSource } = require('fs');
const validatorSource = readValidatorSource(process.env.HYPERVIBE_RELEASE_VALIDATOR_PATH, 'utf8');
if (createValidatorHash('sha256').update(validatorSource, 'utf8').digest('hex') !== process.env.HYPERVIBE_RELEASE_VALIDATOR_SHA256) throw new Error('Release evidence validator failed its integrity check');
const validatorModule = { exports: {} };
new Function('require', 'module', 'exports', validatorSource)(require, validatorModule, validatorModule.exports);
`;

function indentWorkflowJavaScript(script: string): string {
  return script
    .trim()
    .split('\n')
    .map((line) => `            ${line}`)
    .join('\n');
}

function buildReleaseEvidenceRuntimeStep(): string {
  return `      - name: Prepare release evidence validator
        shell: bash
        env:
          HYPERVIBE_RELEASE_VALIDATOR_PATH: \${{ runner.temp }}/hypervibe-release-evidence.cjs
        run: |
          cat > "$HYPERVIBE_RELEASE_VALIDATOR_PATH" <<'HYPERVIBE_RELEASE_VALIDATOR'
${indentWorkflowShell(RELEASE_EVIDENCE_VALIDATION_RUNTIME)}
          HYPERVIBE_RELEASE_VALIDATOR
          chmod 600 "$HYPERVIBE_RELEASE_VALIDATOR_PATH"
`;
}

function buildReleaseTargetPreflight(
  provider: BranchDeployProvider,
  target: BranchDeployTarget
): string {
  const releaseTarget = releaseTargetForWorkflow(target);
  const programFingerprint = programFingerprintForWorkflow(target);
  return `      - name: Verify reviewed release target
        uses: actions/github-script@v9
        env:
          HYPERVIBE_RELEASE_VALIDATOR_PATH: \${{ runner.temp }}/hypervibe-release-evidence.cjs
          HYPERVIBE_RELEASE_VALIDATOR_SHA256: ${RELEASE_EVIDENCE_VALIDATION_RUNTIME_SHA256}
          HYPERVIBE_RELEASE_PROVIDER: ${JSON.stringify(provider)}
          HYPERVIBE_RELEASE_ENVIRONMENT: ${JSON.stringify(target.environmentName)}
          HYPERVIBE_RELEASE_SERVICES: ${JSON.stringify(JSON.stringify(target.serviceNames))}
          HYPERVIBE_RELEASE_TARGET_SCOPE: ${JSON.stringify(JSON.stringify(releaseTarget.scope))}
          HYPERVIBE_RELEASE_RESOURCES: ${JSON.stringify(JSON.stringify(releaseTarget.resources))}
          HYPERVIBE_RELEASE_BINDINGS_FINGERPRINT: ${releaseTarget.bindingsFingerprint}
          HYPERVIBE_RELEASE_PROGRAM_FINGERPRINT: ${programFingerprint}
        with:
          script: |
${indentWorkflowJavaScript(RELEASE_EVIDENCE_VALIDATION_LOADER)}
            const { expectedReleaseTarget } = validatorModule.exports;
            expectedReleaseTarget(
              process.env.HYPERVIBE_RELEASE_PROVIDER,
              process.env.HYPERVIBE_RELEASE_ENVIRONMENT,
              process.env.HYPERVIBE_RELEASE_SERVICES,
              process.env.HYPERVIBE_RELEASE_TARGET_SCOPE,
              process.env.HYPERVIBE_RELEASE_RESOURCES,
              process.env.HYPERVIBE_RELEASE_BINDINGS_FINGERPRINT
            );
            if (!/^[0-9a-f]{64}$/.test(process.env.HYPERVIBE_RELEASE_PROGRAM_FINGERPRINT || '')) {
              throw new Error('Reviewed release program fingerprint is missing or malformed');
            }
`;
}

function buildImmutableRollbackEvidenceSteps(
  provider: BranchDeployProvider,
  target: BranchDeployTarget
): string {
  const releaseTarget = releaseTargetForWorkflow(target);
  const programFingerprint = programFingerprintForWorkflow(target);
  return `      - name: Download rollback release evidence
        if: steps.deploy.outputs.operation == 'rollback'
        uses: actions/download-artifact@v8
        with:
          artifact-ids: \${{ inputs.source_artifact_id }}
          run-id: \${{ inputs.source_workflow_run_id }}
          github-token: \${{ github.token }}
          path: \${{ runner.temp }}/hypervibe-rollback-evidence
          merge-multiple: true
      - name: Resolve immutable rollback image
        id: rollback_evidence
        if: steps.deploy.outputs.operation == 'rollback'
        uses: actions/github-script@v9
        env:
          HYPERVIBE_RELEASE_VALIDATOR_PATH: \${{ runner.temp }}/hypervibe-release-evidence.cjs
          HYPERVIBE_RELEASE_VALIDATOR_SHA256: ${RELEASE_EVIDENCE_VALIDATION_RUNTIME_SHA256}
          HYPERVIBE_RELEASE_EVIDENCE_PATH: \${{ runner.temp }}/hypervibe-rollback-evidence/${MANAGED_CI_RELEASE_EVIDENCE_FILE}
          HYPERVIBE_ROLLBACK_PROVIDER: ${JSON.stringify(provider)}
          HYPERVIBE_ROLLBACK_ENVIRONMENT: ${JSON.stringify(target.environmentName)}
          HYPERVIBE_ROLLBACK_SHA: \${{ steps.deploy.outputs.sha }}
          HYPERVIBE_ROLLBACK_SERVICES: ${JSON.stringify(JSON.stringify(target.serviceNames))}
          HYPERVIBE_ROLLBACK_TARGET_SCOPE: ${JSON.stringify(JSON.stringify(releaseTarget.scope))}
          HYPERVIBE_ROLLBACK_RESOURCES: ${JSON.stringify(JSON.stringify(releaseTarget.resources))}
          HYPERVIBE_ROLLBACK_BINDINGS_FINGERPRINT: ${releaseTarget.bindingsFingerprint}
          HYPERVIBE_ROLLBACK_PROGRAM_FINGERPRINT: ${programFingerprint}
          HYPERVIBE_ROLLBACK_DEPLOYMENT_CONTRACT_FINGERPRINT: \${{ steps.deployment_contract.outputs.fingerprint }}
          HYPERVIBE_ROLLBACK_LEGACY_DEPLOYMENT_CONTRACT_FINGERPRINT: \${{ steps.deployment_contract.outputs.legacy_fingerprint }}
        with:
          script: |
${indentWorkflowJavaScript(RELEASE_EVIDENCE_VALIDATION_LOADER)}
            const { expectedReleaseTarget, validateReleaseEvidence } = validatorModule.exports;
            const { readFileSync } = require('fs');
            let evidence;
            try {
              evidence = JSON.parse(readFileSync(process.env.HYPERVIBE_RELEASE_EVIDENCE_PATH, 'utf8'));
            } catch {
              throw new Error('Rollback release evidence is missing or invalid JSON');
            }
            const expectedTarget = expectedReleaseTarget(
              process.env.HYPERVIBE_ROLLBACK_PROVIDER,
              process.env.HYPERVIBE_ROLLBACK_ENVIRONMENT,
              process.env.HYPERVIBE_ROLLBACK_SERVICES,
              process.env.HYPERVIBE_ROLLBACK_TARGET_SCOPE,
              process.env.HYPERVIBE_ROLLBACK_RESOURCES,
              process.env.HYPERVIBE_ROLLBACK_BINDINGS_FINGERPRINT
            );
            const validated = validateReleaseEvidence(evidence, {
              label: 'Rollback',
              provider: process.env.HYPERVIBE_ROLLBACK_PROVIDER,
              environment: process.env.HYPERVIBE_ROLLBACK_ENVIRONMENT,
              repository: process.env.GITHUB_REPOSITORY,
              sha: process.env.HYPERVIBE_ROLLBACK_SHA,
              target: expectedTarget,
              programFingerprint: process.env.HYPERVIBE_ROLLBACK_PROGRAM_FINGERPRINT,
              deploymentContractFingerprint: process.env.HYPERVIBE_ROLLBACK_DEPLOYMENT_CONTRACT_FINGERPRINT,
              ...(process.env.HYPERVIBE_ROLLBACK_LEGACY_DEPLOYMENT_CONTRACT_FINGERPRINT
                ? {
                    acceptedDeploymentContractFingerprints: [
                      process.env.HYPERVIBE_ROLLBACK_DEPLOYMENT_CONTRACT_FINGERPRINT,
                      process.env.HYPERVIBE_ROLLBACK_LEGACY_DEPLOYMENT_CONTRACT_FINGERPRINT,
                    ],
                  }
                : {}),
              requireImmutableImage: true,
            });
            core.setOutput('image_uri', validated.imageUri);
            core.info('Resolved immutable rollback image ' + validated.imageUri);
`;
}

export function branchDeployWorkflowPath(provider: string, environmentName: string): string {
  const safeEnvironment = environmentName.toLowerCase().replace(/[^a-z0-9-]+/g, '-');
  return `.github/workflows/deploy-${provider}-${safeEnvironment}.yml`;
}

function buildPromotionEvidenceStep(
  provider: BranchDeployProvider,
  target: BranchDeployTarget
): string {
  if (!target.promoteFromEnvironment) return '';
  const sourceEnvironment = target.promoteFromEnvironment;
  const sourceProvider = target.promoteFromProvider ?? provider;
  if (!target.promoteFromBranch) {
    throw new Error(`Promotion target ${target.environmentName} has no reviewed source branch`);
  }
  if (target.promoteFromServiceNames === undefined) {
    throw new Error(`Promotion target ${target.environmentName} has no reviewed source service set`);
  }
  if (!/^[0-9a-f]{64}$/.test(target.promoteFromProgramFingerprint ?? '')) {
    throw new Error(`Promotion target ${target.environmentName} has no reviewed source program fingerprint`);
  }
  if (!target.promoteFromReleaseTarget) {
    throw new Error(`Promotion target ${target.environmentName} has no reviewed source release target`);
  }
  const sourceReleaseTarget = target.promoteFromReleaseTarget;
  const sourceWorkflowPath = branchDeployWorkflowPath(sourceProvider, sourceEnvironment);
  return `      - name: Verify promotion release evidence
        id: promotion_evidence
        if: steps.deploy.outputs.operation != 'rollback'
        uses: actions/github-script@v9
        env:
          HYPERVIBE_PROMOTE_FROM_ENVIRONMENT: ${JSON.stringify(sourceEnvironment)}
          HYPERVIBE_PROMOTE_FROM_WORKFLOW: ${JSON.stringify(sourceWorkflowPath)}
          HYPERVIBE_PROMOTE_FROM_BRANCH: ${JSON.stringify(target.promoteFromBranch)}
          HYPERVIBE_PROMOTION_SHA: \${{ steps.deploy.outputs.sha }}
        with:
          script: |
            const sourceEnvironment = process.env.HYPERVIBE_PROMOTE_FROM_ENVIRONMENT;
            const sourceWorkflow = process.env.HYPERVIBE_PROMOTE_FROM_WORKFLOW;
            const sourceBranch = process.env.HYPERVIBE_PROMOTE_FROM_BRANCH;
            const expectedRepository = (context.repo.owner + '/' + context.repo.repo).toLowerCase();
            const targetSha = (process.env.HYPERVIBE_PROMOTION_SHA || '').toLowerCase();
            if (!/^[0-9a-f]{40}$/.test(targetSha)) {
              throw new Error('Promotion requires a full 40-character Git commit SHA');
            }
            const expectedArtifactName = '${managedCiReleaseArtifactPrefix(sourceEnvironment)}' + targetSha;
            // Resolve heads explicitly: workflow_dispatch also accepts tags.
            const { data: sourceRef } = await github.rest.git.getRef({
              owner: context.repo.owner,
              repo: context.repo.repo,
              ref: 'heads/' + sourceBranch,
            });
            const source = {exports: {}};
            new Function('module', Buffer.from('${releaseSourceRuntimeBase64}', 'base64').toString('utf8'))(source);
            const trustedHeadSha = source.exports.trustedReleaseHead(sourceRef, sourceBranch);
            let verified;
            for (let page = 1; page <= 10; page += 1) {
              const artifactResponse = await github.rest.actions.listArtifactsForRepo({
                owner: context.repo.owner,
                repo: context.repo.repo,
                name: expectedArtifactName,
                per_page: 100,
                page,
              });
              const artifacts = artifactResponse.data.artifacts;
              if (!Array.isArray(artifacts)) throw new Error('Promotion artifact listing is incomplete');
              const candidates = artifacts.filter((candidate) => (
                Number.isSafeInteger(candidate.id)
                && candidate.id > 0
                && candidate.name === expectedArtifactName
                && candidate.expired === false
                && Number.isSafeInteger(candidate.workflow_run?.id)
                && candidate.workflow_run.id > 0
                && /^[0-9a-f]{40}$/.test(String(candidate.workflow_run?.head_sha || '').toLowerCase())
              ));
              for (const artifact of candidates) {
                const { data: run } = await github.rest.actions.getWorkflowRun({
                  owner: context.repo.owner,
                  repo: context.repo.repo,
                  run_id: artifact.workflow_run.id,
                });
                // Content fingerprints are public: authenticate the producer
                // independently before trusting its claimed deployment commit.
                const workflowSha = String(run.head_sha || '').toLowerCase();
                if (!source.exports.matchesReleaseProducer(run, artifact, expectedRepository, sourceBranch, sourceWorkflow)) continue;
                const accepted = await source.exports.isCommitOnReleaseBranch(workflowSha, trustedHeadSha, async (base, head) =>
                  (await github.rest.repos.compareCommitsWithBasehead({
                    owner: context.repo.owner, repo: context.repo.repo, basehead: base + '...' + head, per_page: 1,
                  })).data);
                if (!accepted) continue;
                // The trusted workflow SHA may differ from the application SHA
                // checked separately in the artifact name and evidence contents.
                verified = { run, artifact };
                break;
              }
              if (verified || artifacts.length < 100) break;
              if (page === 10) throw new Error('Promotion artifact search exceeded its 1000-artifact limit');
            }
            if (!verified) {
              throw new Error(
                'No unexpired Hypervibe ' + sourceEnvironment + ' release artifact for '
                + targetSha + ' was found in ' + sourceWorkflow
              );
            }
            core.info(
              'Verified ' + sourceEnvironment + ' release evidence for ' + targetSha
              + ' from ' + sourceWorkflow + ' run ' + verified.run.id
              + ' artifact ' + verified.artifact.id
            );
            core.setOutput('artifact_id', String(verified.artifact.id));
            core.setOutput('run_id', String(verified.run.id));
      - name: Download promotion release evidence
        if: steps.deploy.outputs.operation != 'rollback'
        uses: actions/download-artifact@v8
        with:
          artifact-ids: \${{ steps.promotion_evidence.outputs.artifact_id }}
          run-id: \${{ steps.promotion_evidence.outputs.run_id }}
          github-token: \${{ github.token }}
          path: \${{ runner.temp }}/hypervibe-promotion-evidence
          merge-multiple: true
      - name: Resolve promotion deployment contract
        id: promotion_contract
        if: steps.deploy.outputs.operation != 'rollback'
        uses: actions/github-script@v9
        env:
          HYPERVIBE_RELEASE_VALIDATOR_PATH: \${{ runner.temp }}/hypervibe-release-evidence.cjs
          HYPERVIBE_RELEASE_VALIDATOR_SHA256: ${RELEASE_EVIDENCE_VALIDATION_RUNTIME_SHA256}
          HYPERVIBE_PROMOTE_FROM_ENVIRONMENT: ${JSON.stringify(sourceEnvironment)}
        with:
          script: |
${indentWorkflowJavaScript(RELEASE_EVIDENCE_VALIDATION_LOADER)}
            const { deploymentContractFingerprint, legacyDeploymentContractFingerprint } = validatorModule.exports;
            const { readFileSync } = require('fs');
            const parsedSpec = JSON.parse(readFileSync('.hypervibe/spec.json', 'utf8'));
            core.setOutput('fingerprint', deploymentContractFingerprint(
              parsedSpec, process.env.HYPERVIBE_PROMOTE_FROM_ENVIRONMENT
            ));
            core.setOutput('legacy_fingerprint', legacyDeploymentContractFingerprint(
              parsedSpec, process.env.HYPERVIBE_PROMOTE_FROM_ENVIRONMENT
            ));
      - name: Validate promotion release evidence
        id: promotion_release
        if: steps.deploy.outputs.operation != 'rollback'
        uses: actions/github-script@v9
        env:
          HYPERVIBE_RELEASE_VALIDATOR_PATH: \${{ runner.temp }}/hypervibe-release-evidence.cjs
          HYPERVIBE_RELEASE_VALIDATOR_SHA256: ${RELEASE_EVIDENCE_VALIDATION_RUNTIME_SHA256}
          HYPERVIBE_RELEASE_EVIDENCE_PATH: \${{ runner.temp }}/hypervibe-promotion-evidence/${MANAGED_CI_RELEASE_EVIDENCE_FILE}
          HYPERVIBE_PROMOTE_FROM_ENVIRONMENT: ${JSON.stringify(sourceEnvironment)}
          HYPERVIBE_PROMOTE_FROM_PROVIDER: ${JSON.stringify(sourceProvider)}
          HYPERVIBE_PROMOTION_SHA: \${{ steps.deploy.outputs.sha }}
          HYPERVIBE_PROMOTION_SERVICES: ${JSON.stringify(JSON.stringify(target.promoteFromServiceNames))}
          HYPERVIBE_PROMOTION_PROGRAM_FINGERPRINT: ${target.promoteFromProgramFingerprint}
          HYPERVIBE_PROMOTION_DEPLOYMENT_CONTRACT_FINGERPRINT: \${{ steps.promotion_contract.outputs.fingerprint }}
          HYPERVIBE_PROMOTION_LEGACY_DEPLOYMENT_CONTRACT_FINGERPRINT: \${{ steps.promotion_contract.outputs.legacy_fingerprint }}
          HYPERVIBE_PROMOTION_TARGET_SCOPE: ${JSON.stringify(JSON.stringify(sourceReleaseTarget.scope))}
          HYPERVIBE_PROMOTION_RESOURCES: ${JSON.stringify(JSON.stringify(sourceReleaseTarget.resources))}
          HYPERVIBE_PROMOTION_BINDINGS_FINGERPRINT: ${sourceReleaseTarget.bindingsFingerprint}
        with:
          script: |
${indentWorkflowJavaScript(RELEASE_EVIDENCE_VALIDATION_LOADER)}
            const { expectedReleaseTarget, validateReleaseEvidence } = validatorModule.exports;
            const { readFileSync } = require('fs');
            let evidence;
            try {
              evidence = JSON.parse(readFileSync(process.env.HYPERVIBE_RELEASE_EVIDENCE_PATH, 'utf8'));
            } catch {
              throw new Error('Promotion release evidence is missing or invalid JSON');
            }
            const expectedTarget = expectedReleaseTarget(
              process.env.HYPERVIBE_PROMOTE_FROM_PROVIDER,
              process.env.HYPERVIBE_PROMOTE_FROM_ENVIRONMENT,
              process.env.HYPERVIBE_PROMOTION_SERVICES,
              process.env.HYPERVIBE_PROMOTION_TARGET_SCOPE,
              process.env.HYPERVIBE_PROMOTION_RESOURCES,
              process.env.HYPERVIBE_PROMOTION_BINDINGS_FINGERPRINT
            );
            const validated = validateReleaseEvidence(evidence, {
              label: 'Promotion',
              provider: process.env.HYPERVIBE_PROMOTE_FROM_PROVIDER,
              environment: process.env.HYPERVIBE_PROMOTE_FROM_ENVIRONMENT,
              repository: process.env.GITHUB_REPOSITORY,
              sha: process.env.HYPERVIBE_PROMOTION_SHA,
              target: expectedTarget,
              programFingerprint: process.env.HYPERVIBE_PROMOTION_PROGRAM_FINGERPRINT,
              deploymentContractFingerprint: process.env.HYPERVIBE_PROMOTION_DEPLOYMENT_CONTRACT_FINGERPRINT,
              ...(process.env.HYPERVIBE_PROMOTION_LEGACY_DEPLOYMENT_CONTRACT_FINGERPRINT
                ? {
                    acceptedDeploymentContractFingerprints: [
                      process.env.HYPERVIBE_PROMOTION_DEPLOYMENT_CONTRACT_FINGERPRINT,
                      process.env.HYPERVIBE_PROMOTION_LEGACY_DEPLOYMENT_CONTRACT_FINGERPRINT,
                    ],
                  }
                : {}),
              requireImmutableImage: true,
            });
            core.setOutput('image_uri', validated.imageUri);
            core.info(
              'Validated ' + process.env.HYPERVIBE_PROMOTE_FROM_ENVIRONMENT
              + ' release evidence content for ' + process.env.HYPERVIBE_PROMOTION_SHA
            );
`;
}

function buildServerReleaseEvidenceStep(
  provider: BranchDeployProvider,
  target: BranchDeployTarget,
  releaseImageUri?: string
): string {
  const programFingerprint = programFingerprintForWorkflow(target);
  const releaseTarget = releaseTargetForWorkflow(target);
  return `      - name: Write server release evidence
        uses: actions/github-script@v9
        env:
          HYPERVIBE_RELEASE_VALIDATOR_PATH: \${{ runner.temp }}/hypervibe-release-evidence.cjs
          HYPERVIBE_RELEASE_VALIDATOR_SHA256: ${RELEASE_EVIDENCE_VALIDATION_RUNTIME_SHA256}
          HYPERVIBE_RELEASE_SHA: \${{ steps.deploy.outputs.sha }}
          HYPERVIBE_RELEASE_PROVIDER: ${JSON.stringify(provider)}
          HYPERVIBE_RELEASE_ENVIRONMENT: ${JSON.stringify(target.environmentName)}
          HYPERVIBE_RELEASE_SERVICES: ${JSON.stringify(JSON.stringify(target.serviceNames))}
          HYPERVIBE_RELEASE_TARGET_SCOPE: ${JSON.stringify(JSON.stringify(releaseTarget.scope))}
          HYPERVIBE_RELEASE_RESOURCES: ${JSON.stringify(JSON.stringify(releaseTarget.resources))}
          HYPERVIBE_RELEASE_BINDINGS_FINGERPRINT: ${releaseTarget.bindingsFingerprint}
          HYPERVIBE_RELEASE_PROGRAM_FINGERPRINT: ${programFingerprint}
          HYPERVIBE_RELEASE_DEPLOYMENT_CONTRACT_FINGERPRINT: \${{ steps.deployment_contract.outputs.fingerprint }}
          HYPERVIBE_RELEASE_REQUIRES_IMMUTABLE_IMAGE: ${releaseImageUri ? 'true' : 'false'}
          HYPERVIBE_RELEASE_IMAGE_URI: ${releaseImageUri ?? "''"}
          HYPERVIBE_CREDENTIAL_OPERATIONS: \${{ inputs.credential_operations || '{}' }}
          HYPERVIBE_CREDENTIAL_DEPLOYMENTS: \${{ steps.runtime_deploy.outputs.credential_deployments || '[]' }}
        with:
          script: |
${indentWorkflowJavaScript(RELEASE_EVIDENCE_VALIDATION_LOADER)}
            const { expectedReleaseTarget, credentialActivationForRelease } = validatorModule.exports;
            const { writeFileSync } = require('fs');
            const sha = String(process.env.HYPERVIBE_RELEASE_SHA || '').trim().toLowerCase();
            const repository = String(process.env.GITHUB_REPOSITORY || '').trim();
            if (!/^[0-9a-f]{40}$/.test(sha) || !/^[^\\s/]+\\/[^\\s/]+$/.test(repository)) {
              throw new Error('Release evidence source repository or SHA is missing or malformed');
            }
            const expectedTarget = expectedReleaseTarget(
              process.env.HYPERVIBE_RELEASE_PROVIDER,
              process.env.HYPERVIBE_RELEASE_ENVIRONMENT,
              process.env.HYPERVIBE_RELEASE_SERVICES,
              process.env.HYPERVIBE_RELEASE_TARGET_SCOPE,
              process.env.HYPERVIBE_RELEASE_RESOURCES,
              process.env.HYPERVIBE_RELEASE_BINDINGS_FINGERPRINT
            );
            const imageUri = String(process.env.HYPERVIBE_RELEASE_IMAGE_URI || '').trim().toLowerCase();
            const deploymentContractFingerprint = String(
              process.env.HYPERVIBE_RELEASE_DEPLOYMENT_CONTRACT_FINGERPRINT || ''
            ).trim().toLowerCase();
            const requiresImmutableImage = process.env.HYPERVIBE_RELEASE_REQUIRES_IMMUTABLE_IMAGE === 'true';
            if (!/^[0-9a-f]{64}$/.test(deploymentContractFingerprint)
                || (imageUri && !/^[^\\s@]+@sha256:[0-9a-f]{64}$/.test(imageUri))
                || (requiresImmutableImage && !imageUri)) {
              throw new Error('Verified deployment did not produce complete contract and image evidence');
            }
            writeFileSync('${MANAGED_CI_RELEASE_EVIDENCE_FILE}', JSON.stringify({
              version: ${MANAGED_CI_RELEASE_EVIDENCE_VERSION},
              provider: process.env.HYPERVIBE_RELEASE_PROVIDER,
              environment: process.env.HYPERVIBE_RELEASE_ENVIRONMENT,
              deploymentContractFingerprint,
              source: {
                repository,
                sha,
              },
              target: {
                scope: expectedTarget.scope,
                bindingsFingerprint: expectedTarget.bindingsFingerprint,
                resources: expectedTarget.resources.map((resource) => ({
                  ...resource,
                  imageUri: imageUri || null,
                })),
              },
              ...(process.env.HYPERVIBE_CREDENTIAL_OPERATIONS ? { credentialActivation: credentialActivationForRelease(
                JSON.parse(process.env.HYPERVIBE_CREDENTIAL_OPERATIONS), JSON.parse(process.env.HYPERVIBE_CREDENTIAL_DEPLOYMENTS || '[]'), expectedTarget.resources
              ) } : {}),
              programFingerprint: process.env.HYPERVIBE_RELEASE_PROGRAM_FINGERPRINT,
              verifiedAt: new Date().toISOString(),
            }, null, 2) + '\\n');
`;
}

function buildDeploymentFailureEvidenceJob(environmentName: string): string {
  return `
  failure_evidence:
    needs: deploy
    if: \${{ always() && needs.deploy.result == 'failure' }}
    runs-on: ubuntu-latest
    permissions:
      actions: read
      contents: read
    steps:
      - name: Capture sanitized deployment failure evidence
        uses: actions/github-script@v9
        env:
          HYPERVIBE_RUN_ID: \${{ github.run_id }}
        with:
          script: |
            const { writeFileSync } = require('fs');
            const runId = Number(process.env.HYPERVIBE_RUN_ID);
            if (!Number.isSafeInteger(runId) || runId <= 0) {
              throw new Error('GITHUB_RUN_ID must be a positive integer.');
            }

            const jobs = await github.paginate(github.rest.actions.listJobsForWorkflowRun, {
              owner: context.repo.owner,
              repo: context.repo.repo,
              run_id: runId,
              filter: 'latest',
              per_page: 100,
            });
            const deployJob = jobs.find((job) => job.name === 'deploy' && job.conclusion === 'failure');
            if (!deployJob) {
              throw new Error('Could not find the failed deploy job for workflow run ' + runId + '.');
            }

            const response = await github.request(
              'GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs',
              { owner: context.repo.owner, repo: context.repo.repo, job_id: deployJob.id }
            );
            const raw = typeof response.data === 'string'
              ? response.data
              : Buffer.from(response.data).toString('utf8');
            const redacted = raw
              .replace(/([a-z][a-z0-9+.-]*:\\/\\/)[^\\s\\/:@]+:[^\\s@\\/]+@/gi, '$1***:***@')
              .replace(/([?&](?:token|password|secret|credential|api_key)=)[^&\\s]+/gi, '$1***')
              .split(/\\r?\\n/)
              .slice(-400)
              .map((line) => line
                .replace(/(Authorization:\\s*(?:Bearer|Basic)\\s+)\\S+/gi, '$1***')
                .replace(/\\b([A-Z0-9_]*(?:TOKEN|PASSWORD|SECRET|CREDENTIAL|PRIVATE_KEY|API_KEY)[A-Z0-9_]*)\\s*([=:]\\s*)(?:"[^"]*"|'[^']*'|\\S+)/gi, '$1$2***')
                .replace(/\\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,})\\b/g, '***'))
              .join('\\n')
              .slice(-65536);

            writeFileSync(
              'hypervibe-deploy-failure.log',
              (redacted || 'Deploy job failed without readable log output.') + '\\n',
              { encoding: 'utf8', mode: 0o600 }
            );
            core.info('Captured sanitized evidence from failed deploy job ' + deployJob.id + '.');
      - name: Upload deployment failure evidence
        uses: actions/upload-artifact@v7
        with:
          name: deploy-${environmentName}-failure-evidence
          path: hypervibe-deploy-failure.log
          if-no-files-found: error
          retention-days: 14
`;
}

export function buildBranchDeployWorkflow(
  provider: BranchDeployProvider,
  target: BranchDeployTarget,
  migration: { includeStep: boolean; command?: string },
  ios?: IosSpec
): BranchDeployWorkflow {
  const safeEnvironment = target.environmentName.toLowerCase().replace(/[^a-z0-9-]+/g, '-');
  const template = `deploy-${provider}-${safeEnvironment}`;
  const workflowPath = branchDeployWorkflowPath(provider, target.environmentName);
  if (migration.includeStep && migration.command && !target.runtime) {
    throw new Error(
      `Managed migration tooling for ${target.environmentName} requires an explicit project runtime. `
      + 'Run hv_spec to review repository runtime evidence and persist the intended version.'
    );
  }
  const migrationStep = migration.includeStep && migration.command && target.runtime
    ? buildMigrationStep(migration.command, target.runtime, target)
    : '';
  const deployBlock = buildProviderDeploySteps(provider, target);
  const immutableRollback = Boolean(deployBlock.releaseImageUri);
  if (target.promoteFromEnvironment && !immutableRollback) {
    throw new Error(
      `Promotion to ${target.environmentName} is unavailable because provider "${provider}" `
      + 'does not expose a verifiable immutable artifact.'
    );
  }
  const sourcePreparationCondition = immutableRollback
    ? "steps.deploy.outputs.operation != 'rollback'"
    : undefined;
  const rollbackEvidenceSteps = immutableRollback
    ? buildImmutableRollbackEvidenceSteps(provider, target)
    : '';
  const promotionEvidenceStep = buildPromotionEvidenceStep(provider, target);
  const releaseEvidenceStep = buildServerReleaseEvidenceStep(provider, target, deployBlock.releaseImageUri);
  const apiRelease = buildApiReleaseWorkflowSteps({ environmentName: target.environmentName, api: target.api, workflowPath, runtime: target.runtime,
    serverValidation: { loader: RELEASE_EVIDENCE_VALIDATION_LOADER, sha256: RELEASE_EVIDENCE_VALIDATION_RUNTIME_SHA256,
      expected: { provider, environment: target.environmentName, programFingerprint: programFingerprintForWorkflow(target),
        target: releaseTargetForWorkflow(target), requireImmutableImage: immutableRollback } },
  });
  const providerName = deployBlock.displayName ?? providerRegistry.getMetadata(provider)?.displayName ?? provider;
  let requiredSecrets = migrationStep
    ? [...deployBlock.requiredSecrets, 'DATABASE_URL']
    : [...deployBlock.requiredSecrets];
  if (target.promotionTests?.packageReadToken) requiredSecrets.push('NODE_AUTH_TOKEN');
  const requiredVariables = [...deployBlock.requiredVariables];
  const permissionsBlock = deployBlock.permissions ?? `    permissions:
      actions: read
      contents: read
`;

  const content = `name: Deploy ${providerName} (${target.environmentName})

run-name: Deploy ${target.environmentName} \${{ inputs.commit_sha || github.sha }} \${{ inputs.rollback && '(rollback)' || '' }}

on:
${buildWorkflowTrigger(target)}

concurrency:
  group: hypervibe-deploy-${target.environmentName}
  cancel-in-progress: false

jobs:
${target.autoDeployOnPush ? `  reconciliation:
    runs-on: ubuntu-latest
    environment: ${target.environmentName}
    permissions: {}
    outputs:
      ready: \${{ steps.ready.outputs.ready }}
    steps:
      - id: ready
        env:
          HYPERVIBE_APPLIED_SPEC_HASH: \${{ vars.HYPERVIBE_APPLIED_SPEC_HASH }}
        run: |
          if [[ "$GITHUB_EVENT_NAME" != push || -n "$HYPERVIBE_APPLIED_SPEC_HASH" ]]; then echo ready=true; else echo ready=false; fi >> "$GITHUB_OUTPUT"
` : ''}${target.promotionTests ? `  promotion_tests:
    if: \${{ !inputs.rollback }}
    uses: ./${target.promotionTests.workflow}
    permissions:
      contents: read
    with:
      commit_sha: \${{ inputs.commit_sha || github.sha }}
${target.promotionTests.packageReadToken ? `    secrets:
      NODE_AUTH_TOKEN: \${{ secrets.NODE_AUTH_TOKEN }}
` : ''}` : ''}  deploy:
${target.promotionTests
    ? "    needs: promotion_tests\n    if: ${{ !cancelled() && (inputs.rollback || needs.promotion_tests.result == 'success') }}\n"
    : target.autoDeployOnPush ? "    needs: reconciliation\n    if: needs.reconciliation.outputs.ready == 'true'\n" : ''}    runs-on: ubuntu-latest
    environment: ${target.environmentName}
${permissionsBlock.trimEnd()}
    steps:
      - name: Resolve deploy SHA
        id: deploy
        uses: actions/github-script@v9
        with:
          script: |
            const inputSha = ((context.payload.inputs || {}).commit_sha || '').trim();
            const sha = (inputSha || process.env.GITHUB_SHA).toLowerCase();
            if (!/^[0-9a-f]{40}$/i.test(sha)) {
              throw new Error('commit_sha must be a full 40-character Git commit SHA, got: ' + JSON.stringify(inputSha || sha));
            }
            const credentialOperations = JSON.parse(context.payload.inputs?.credential_operations || '{}');
            if (!credentialOperations || typeof credentialOperations !== 'object' || Array.isArray(credentialOperations)) {
              throw new Error('Credential operations must be a map of reviewed workloads');
            }
            if (Object.values(credentialOperations).some(operation => operation && Object.hasOwn(operation, 'configurationVersion'))) {
              throw new Error('This managed deployment cannot verify the adopted configuration version. Versioned credential activation is unavailable.');
            }
            const rollbackInput = (context.payload.inputs || {}).rollback;
            const operation = rollbackInput === true || rollbackInput === 'true' ? 'rollback' : 'deploy';
            if (operation === 'rollback' && ${immutableRollback ? 'false' : 'true'}) {
              throw new Error('Rollback is unavailable because this provider workflow does not expose a verifiable immutable artifact');
            }
            core.setOutput('sha', sha);
            core.setOutput('operation', operation);
            core.info((operation === 'rollback' ? 'Restoring' : 'Deploying') + ' commit ' + sha);
${target.kind === 'production' ? productionReleaseSourceStep('Verify production branch head', target.branch, true) : ''}${buildReleaseEvidenceRuntimeStep()}      - name: Verify rollback release evidence
        if: steps.deploy.outputs.operation == 'rollback'
        uses: actions/github-script@v9
        env:
          HYPERVIBE_ENVIRONMENT: ${JSON.stringify(target.environmentName)}
          HYPERVIBE_ROLLBACK_SHA: \${{ steps.deploy.outputs.sha }}
          HYPERVIBE_WORKFLOW_REF: \${{ github.workflow_ref }}
          HYPERVIBE_EXPECTED_LATEST_RUN_ID: \${{ inputs.expected_latest_run_id }}
          HYPERVIBE_EXPECTED_LATEST_RUN_ATTEMPT: \${{ inputs.expected_latest_run_attempt }}
          HYPERVIBE_SOURCE_WORKFLOW_RUN_ATTEMPT: \${{ inputs.source_workflow_run_attempt }}
          HYPERVIBE_SOURCE_ARTIFACT_ID: \${{ inputs.source_artifact_id }}
          HYPERVIBE_SOURCE_WORKFLOW_RUN_ID: \${{ inputs.source_workflow_run_id }}
        with:
          script: |
            const environment = process.env.HYPERVIBE_ENVIRONMENT;
            const targetSha = process.env.HYPERVIBE_ROLLBACK_SHA.toLowerCase();
            const expectedName = '${managedCiReleaseArtifactPrefix(target.environmentName)}' + targetSha;
            const expectedLatestRunId = Number(process.env.HYPERVIBE_EXPECTED_LATEST_RUN_ID);
            if (!Number.isSafeInteger(expectedLatestRunId) || expectedLatestRunId <= 0) {
              throw new Error('Rollback requires Hypervibe expected_latest_run_id evidence');
            }
            const latestAttempt = Number(process.env.HYPERVIBE_EXPECTED_LATEST_RUN_ATTEMPT);
            const sourceAttempt = Number(process.env.HYPERVIBE_SOURCE_WORKFLOW_RUN_ATTEMPT);
            if (!Number.isSafeInteger(latestAttempt) || latestAttempt <= 0 || !Number.isSafeInteger(sourceAttempt) || sourceAttempt <= 0) {
              throw new Error('Rollback requires the reviewed latest and source workflow attempts');
            }
            const sourceArtifactId = Number(process.env.HYPERVIBE_SOURCE_ARTIFACT_ID);
            const sourceWorkflowRunId = Number(process.env.HYPERVIBE_SOURCE_WORKFLOW_RUN_ID);
            if (!Number.isSafeInteger(sourceArtifactId) || sourceArtifactId <= 0
                || !Number.isSafeInteger(sourceWorkflowRunId) || sourceWorkflowRunId <= 0) {
              throw new Error('Rollback requires exact Hypervibe source artifact and workflow run evidence');
            }
            const workflowPath = process.env.HYPERVIBE_WORKFLOW_REF.split('@')[0].split('/').slice(2).join('/');
            const source = {exports: {}};
            new Function('module', Buffer.from('${releaseSourceRuntimeBase64}', 'base64').toString('utf8'))(source);
            const [latestPriorRun] = await source.exports.rollbackHistory(async page => (
              await github.rest.actions.listWorkflowRuns({...context.repo, workflow_id: workflowPath, per_page: 100, page})
            ).data, context.runId);
            if (!latestPriorRun || latestPriorRun.id !== expectedLatestRunId) {
              throw new Error(
                'Rollback dispatch is stale: expected latest run ' + expectedLatestRunId
                + ', observed ' + (latestPriorRun ? latestPriorRun.id : 'none')
              );
            }
            if (latestPriorRun.status !== 'completed' || latestPriorRun.run_attempt !== latestAttempt) {
              throw new Error('Rollback dispatch is stale: deployment run ' + expectedLatestRunId
                + ' is ' + latestPriorRun.status + ' on attempt ' + latestPriorRun.run_attempt + '; expected completed attempt ' + latestAttempt);
            }
            const artifacts = await github.paginate(github.rest.actions.listWorkflowRunArtifacts, {
              owner: context.repo.owner,
              repo: context.repo.repo,
              run_id: sourceWorkflowRunId,
              per_page: 100,
            });
            const artifact = artifacts.find((candidate) => candidate.id === sourceArtifactId);
            if (!artifact || artifact.name !== expectedName || artifact.expired
                || artifact.workflow_run?.id !== sourceWorkflowRunId) {
              throw new Error('Exact Hypervibe rollback artifact evidence is missing, expired, or does not match SHA ' + targetSha);
            }
            const run = await github.rest.actions.getWorkflowRun({
              owner: context.repo.owner,
              repo: context.repo.repo,
              run_id: sourceWorkflowRunId,
            });
            if (run.data.id !== sourceWorkflowRunId || run.data.run_attempt !== sourceAttempt || artifact.expired !== false) {
              throw new Error('Rollback evidence for ' + targetSha + ' did not come from a successful run of ' + workflowPath);
            }
            await source.exports.verifyGitHubReleaseSource(github, context.repo, ${JSON.stringify(target.branch)}, workflowPath, run.data, artifact);
            if (sourceAttempt > 1) {
              const attempt = {exports: {}};
              new Function('module', Buffer.from('${iosReleaseAttemptRuntimeBase64()}', 'base64').toString('utf8'))(attempt);
              const verified = await source.exports.rollbackArtifactsForAttempt(run.data, artifacts, {
                repository: context.repo.owner + '/' + context.repo.repo, branch: ${JSON.stringify(target.branch)},
                workflow: workflowPath, prefix: '${managedCiReleaseArtifactPrefix(target.environmentName)}',
              }, attempt.exports,
                async (run_id, attempt_number) => (await github.rest.actions.listJobsForWorkflowRunAttempt({
                  ...context.repo, run_id, attempt_number, per_page: 100,
                })).data,
                async run_id => (await github.rest.actions.getWorkflowRun({...context.repo, run_id})).data);
              if (!verified.some(candidate => candidate.id === sourceArtifactId)) throw new Error('Rollback artifact belongs to a different attempt');
            }
            core.info('Verified rollback evidence from successful workflow run ' + run.data.id);
${buildReleaseTargetPreflight(provider, target)}      - uses: actions/checkout@v7
${sourcePreparationCondition ? `        if: ${sourcePreparationCondition}\n` : ''}        with:
          ref: \${{ steps.deploy.outputs.sha }}
          persist-credentials: false
${buildDeploymentContractStep(target.environmentName)}${rollbackEvidenceSteps}${promotionEvidenceStep}${apiRelease.beforeDeploy}${migrationStep}${deployBlock.steps}${releaseEvidenceStep}${apiRelease.afterDeploy}      - name: Upload server release evidence
        uses: actions/upload-artifact@v7
        with:
          name: ${managedCiReleaseArtifactPrefix(target.environmentName)}\${{ steps.deploy.outputs.sha }}
          path: ${MANAGED_CI_RELEASE_EVIDENCE_FILE}
          if-no-files-found: error
          retention-days: 90
${buildDeploymentFailureEvidenceJob(target.environmentName)}`;

  const iosRelease = ios
    ? buildIosReleaseWorkflow({
      provider,
      providerName,
      serverWorkflowPath: workflowPath,
      target,
      ios,
    })
    : null;
  if (iosRelease) requiredSecrets = [...requiredSecrets, ...iosRelease.requiredSecrets];
  const readableServiceNames = target.serviceNames.length <= 1
    ? target.serviceNames.join('')
    : `${target.serviceNames.slice(0, -1).join(', ')} and ${target.serviceNames.at(-1)}`;
  const serviceLabel = target.serviceNames.length === 0
    ? 'the configured services'
    : target.serviceNames.length === 1
      ? `the ${target.serviceNames[0]} service`
      : `the ${readableServiceNames} services`;
  const reviewDetails = [
    'Requires a full 40-character commit ID so the deployment always points to one exact version of the code.',
    `Builds and deploys ${serviceLabel}, then waits for ${providerName} to confirm the result.`,
    ...(migrationStep ? ['Runs the declared database migration before deploying the services.'] : []),
    ...(target.promoteFromEnvironment
      ? [`Requires an unexpired successful ${target.promoteFromEnvironment} release for the exact commit before building.`]
      : []),
    ...(target.promotionTests
      ? [`Requires ${target.promotionTests.workflow} to pass for the exact promoted commit, ${target.promotionTests.packageReadToken ? 'with only the package-read NODE_AUTH_TOKEN secret' : 'with no forwarded secrets'}. Rollbacks retain their verified release-evidence path.`]
      : []),
    ...(deployBlock.reviewDetails ?? []),
    deployBlock.releaseImageUri
      ? 'Saves a versioned release record with the exact provider scope, resource bindings, deployed image digest, environment, commit, and program so promotion and rollback never rebuild it.'
      : 'Saves a versioned release record with the exact provider scope and resource bindings. Promotion and rollback remain unavailable until the provider exposes a verifiable immutable artifact.',
    'Uploads safe failure details when the deployment does not complete.',
  ];
  return {
    template,
    templateName: `Deploy ${providerName} (${target.environmentName})`,
    branch: target.branch,
    autoDeployOnPush: target.autoDeployOnPush,
    ...(target.promoteFromEnvironment ? { promoteFromEnvironment: target.promoteFromEnvironment } : {}),
    supportsImmutableRollback: immutableRollback,
    environment: target.environmentName,
    path: workflowPath,
    content,
    ...(iosRelease ? { companionFiles: iosRelease.files } : {}),
    review: {
      title: `${target.environmentName} deployment`,
      summary: `Updates the GitHub workflow that deploys ${serviceLabel} to ${providerName}.`,
      details: reviewDetails,
      mergeEffect: target.autoDeployOnPush
        ? `Merging this PR may start a ${target.environmentName} deployment because pushes to ${target.branch} deploy automatically.`
        : `Merging this PR does not deploy ${target.environmentName} by itself; that deployment still has to be started manually.`,
    },
    requiredSecrets: Array.from(new Set(requiredSecrets)),
    requiredVariables: Array.from(new Set(requiredVariables)),
  };
}
