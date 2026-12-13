import { releaseSourceRuntimeBase64 } from './github-release-source.js';
import { readFileSync } from 'fs';
import { createHash } from 'node:crypto';
import { IOS_RELEASE_EVIDENCE_VERSION, iosBuildContractFingerprint, iosReleaseBuildInputs, iosBuildContractRuntimeBase64 } from './ios-release-evidence.js';
import type { BranchDeployTarget } from '../ports/ci-deploy.port.js';
import type { IosSpec } from '../spec/spec.schema.js';
import { getManagedIosReleaseRuntimeBase64 } from './ios-release-template.service.js';
import { HYPERVIBE_MANAGED_NODE_VERSION } from './managed-runtime.js';
import { iosReleaseAttemptRuntimeBase64 } from './ios-release-attempt.js';
import {
  MANAGED_CI_RELEASE_EVIDENCE_VERSION,
  MANAGED_CI_CREDENTIAL_ACTIVATION_VALIDATOR_SOURCE,
  MANAGED_CI_DEPLOYMENT_CONTRACT_RUNTIME_SOURCE,
  managedCiReleaseArtifactPrefix,
} from './managed-ci-evidence.js';

// Bump for intentional migrations of the generated iOS release contract.
export const IOS_RELEASE_WORKFLOW_RENDERER_REVISION = 10;
export const CLOUD_RUN_IOS_RELEASE_RENDERER_REVISION = 11;

export const IOS_RELEASE_REQUIRED_SECRETS = [
  'APP_STORE_CONNECT_KEY_ID',
  'APP_STORE_CONNECT_ISSUER_ID',
  'APP_STORE_CONNECT_PRIVATE_KEY',
] as const;

export const MATCH_SIGNING_REQUIRED_SECRETS = [
  'MATCH_GIT_URL',
  'MATCH_PASSWORD',
  'MATCH_GIT_BASIC_AUTHORIZATION',
] as const;

export function iosBuildCredentialsEnvironment(ios: IosSpec | undefined, environmentName: string): string {
  return ios?.release?.build.credentialsEnvironment ?? environmentName;
}

export function iosReleaseWorkflowPath(environmentName: string): string {
  const safeEnvironment = environmentName.toLowerCase().replace(/[^a-z0-9-]+/g, '-');
  return `.github/workflows/hypervibe-ios-release-${safeEnvironment}.yml`;
}

const workflowTemplateUrl = new URL(
  '../../../templates/ios/github-release-workflow.yml',
  import.meta.url
);
const matchSigningStepTemplateUrl = new URL(
  '../../../templates/ios/match-signing-step.yml',
  import.meta.url
);
const cloudRunEvidenceUrl = new URL('../../../templates/ios/cloud-run-release-evidence.cjs', import.meta.url);
const infoPlistValidationTemplateUrl = new URL('../../../templates/ios/validate-info-plist.py', import.meta.url);

function projectRuntimeSetup(target: BranchDeployTarget): string {
  const runtime = target.runtime;
  if (!runtime) return '';
  return runtime.kind === 'node'
    ? [
      '      - uses: actions/setup-node@v6',
      '        with:',
      `          node-version: '${runtime.version}'`,
      '          check-latest: true',
    ].join('\n')
    : [
      '      - uses: actions/setup-python@v6',
      '        with:',
      `          python-version: '${runtime.version}'`,
      '          check-latest: true',
    ].join('\n');
}

function renderTemplate(content: string, replacements: Record<string, string>): string {
  // Replace only markers in the template, never marker-like literal app values.
  return content.replace(/@@([A-Z0-9_]+)@@/g, (marker, name: string) => {
    const value = replacements[name];
    if (value === undefined) throw new Error('Unresolved iOS release workflow placeholder: ' + marker);
    return value;
  });
}

function managedMatchSigningStep(gitBranch: string, capabilities: string[]): string {
  return renderTemplate(readFileSync(matchSigningStepTemplateUrl, 'utf8'), {
    GIT_BRANCH_JSON: JSON.stringify(gitBranch),
    REQUIRE_PUSH: JSON.stringify(capabilities.includes('PUSH_NOTIFICATIONS') ? 'true' : 'false'),
  });
}

function managedMatchCleanupStep(): string {
  return [
    '      - name: Clean up managed signing keychain',
    '        if: ${{ always() }}',
    '        shell: bash',
    '        run: security delete-keychain "$HYPERVIBE_SIGNING_KEYCHAIN" 2>/dev/null || true',
  ].join('\n');
}

export function buildIosReleaseWorkflow(params: {
  provider: string;
  providerName: string;
  serverWorkflowPath: string;
  target: BranchDeployTarget;
  ios: IosSpec;
}): { files: Array<{ path: string; content: string }>; requiredSecrets: string[] } | null {
  const release = params.ios.release;
  if (!release || release.promoteFrom) return null;

  const releaseTarget = params.target.releaseTarget;
  const cloudRun = params.target.cloudRunIosRelease;
  if (!cloudRun && (!releaseTarget || !/^[0-9a-f]{64}$/.test(params.target.programFingerprint ?? ''))) {
    throw new Error(`iOS release for ${params.target.environmentName} requires exact managed server release bindings.`);
  }
  const boundServices = new Set(cloudRun?.resources.map(resource => resource.service)
    ?? releaseTarget!.resources.map(resource => resource.logicalName));
  if (release.services.some((service) => !boundServices.has(service))) {
    throw new Error(`iOS release for ${params.target.environmentName} targets an unbound server service.`);
  }

  const environmentName = params.target.environmentName;
  const credentialsEnvironment = iosBuildCredentialsEnvironment(params.ios, environmentName);
  const safeEnvironment = environmentName.toLowerCase().replace(/[^a-z0-9-]+/g, '-');
  const workflowPath = iosReleaseWorkflowPath(environmentName);
  const serverWorkflowName = cloudRun ? 'Hypervibe release (' + cloudRun.environment + ')' : 'Deploy ' + params.providerName + ' (' + environmentName + ')';
  const automaticTrigger = release.trigger === 'after-server-deploy'
    ? [
      '  workflow_run:',
      '    workflows: [' + JSON.stringify(serverWorkflowName) + ']',
      '    types: [completed]',
      '',
    ].join('\n')
    : '';
  const managedMatch = release.signing.provider === 'match';
  const buildSecretEnvironment = release.build.requiredSecrets.length > 0
    ? release.build.requiredSecrets
      .map((name) => '          ' + name + ': ${{ secrets.' + name + ' }}')
      .join('\n')
    : '          HYPERVIBE_NO_ADDITIONAL_BUILD_SECRETS: "true"';
  const buildCommand = release.build.command
    .split('\n')
    .map((line) => '          ' + line)
    .join('\n');

  const content = renderTemplate(readFileSync(workflowTemplateUrl, 'utf8'), {
    ENVIRONMENT: environmentName,
    SERVER_ENVIRONMENT: cloudRun?.environment ?? environmentName,
    BUILD_ENVIRONMENT: credentialsEnvironment.toLowerCase() === environmentName.toLowerCase()
      ? environmentName
      : JSON.stringify({ name: credentialsEnvironment, deployment: false }),
    CREDENTIAL_ACTIVATION_VALIDATOR_JSON: JSON.stringify(Buffer.from(MANAGED_CI_CREDENTIAL_ACTIVATION_VALIDATOR_SOURCE).toString('base64')),
    SERVER_CONTRACT_RUNTIME_JSON: JSON.stringify(Buffer.from(MANAGED_CI_DEPLOYMENT_CONTRACT_RUNTIME_SOURCE).toString('base64')),
    IOS_BUILD_CONTRACT_RUNTIME_JSON: JSON.stringify(iosBuildContractRuntimeBase64()),
    RELEASE_SOURCE_RUNTIME_JSON: JSON.stringify(releaseSourceRuntimeBase64),
    IOS_RELEASE_ATTEMPT_RUNTIME_JSON: JSON.stringify(iosReleaseAttemptRuntimeBase64()),
    IOS_EVIDENCE_VERSION: String(IOS_RELEASE_EVIDENCE_VERSION),
    IOS_BUILD_FINGERPRINT_JSON: JSON.stringify(iosBuildContractFingerprint(params.ios, params.target.runtime)),
    IOS_INPUT_PATHS_JSON: JSON.stringify(JSON.stringify([...iosReleaseBuildInputs(params.ios), workflowPath])),
    IOS_WORKFLOW_PATH_JSON: JSON.stringify(workflowPath),
    IOS_CONCURRENCY_GROUP: 'hypervibe-ios-' + createHash('sha256').update(params.ios.bundleId).digest('hex').slice(0, 20),
    ENVIRONMENT_JSON: JSON.stringify(environmentName),
    SAFE_ENVIRONMENT: safeEnvironment,
    CLOUD_RUN_EVIDENCE_ENV: cloudRun ? '\n      HYPERVIBE_CLOUD_RUN_EVIDENCE_RUNTIME: ' + JSON.stringify(readFileSync(cloudRunEvidenceUrl).toString('base64')) : '',
    SERVER_EVIDENCE_FILENAME: cloudRun ? 'hypervibe-release.json' : 'hypervibe-server-release.json',
    SERVER_EVIDENCE_VERSION: String(cloudRun ? 1 : MANAGED_CI_RELEASE_EVIDENCE_VERSION),
    EXPECTED_SERVER_RELEASE_JSON: JSON.stringify(JSON.stringify(cloudRun ? {
      ...cloudRun,
      artifactName: 'hypervibe-release-' + cloudRun.environment,
      workflowPath: '.github/workflows/hypervibe-release-' + cloudRun.environment + '.yml',
      workflowRef: 'refs/heads/' + cloudRun.branch,
    } : {
      artifactPrefix: managedCiReleaseArtifactPrefix(environmentName),
      provider: params.provider,
      programFingerprint: params.target.programFingerprint,
      target: releaseTarget,
      workflowPath: params.serverWorkflowPath,
      workflowRef: `refs/heads/${params.target.branch}`,
    })),
    AUTOMATIC_TRIGGER: automaticTrigger,
    PROJECT_RUNTIME_SETUP: projectRuntimeSetup(params.target),
    MANAGED_NODE_VERSION: HYPERVIBE_MANAGED_NODE_VERSION,
    BUNDLE_ID_JSON: JSON.stringify(params.ios.bundleId),
    EXPECTED_INFO_PLIST_JSON: JSON.stringify(JSON.stringify(release.build.expectedInfoPlist ?? {})),
    INFO_PLIST_VALIDATION: readFileSync(infoPlistValidationTemplateUrl, 'utf8').trimEnd()
      .split('\n').map((line) => '          ' + line).join('\n'),
    WORKING_DIRECTORY_JSON: JSON.stringify(release.build.workingDirectory),
    IPA_PATH_JSON: JSON.stringify(release.build.ipaPath),
    TESTFLIGHT_GROUPS_JSON: JSON.stringify(JSON.stringify(release.testflight.groups)),
    USES_ENCRYPTION_JSON: JSON.stringify(String(release.testflight.usesNonExemptEncryption)),
    SUBMIT_BETA_REVIEW_JSON: JSON.stringify(String(release.testflight.submitForBetaReview)),
    MANAGED_SIGNING_JOB_ENV: managedMatch
      ? '\n      HYPERVIBE_SIGNING_KEYCHAIN: ${{ runner.temp }}/hypervibe-signing-${{ github.run_id }}-${{ github.run_attempt }}.keychain-db'
      : '',
    MANAGED_SIGNING_STEP: release.signing.provider === 'match'
      ? managedMatchSigningStep(release.signing.gitBranch, params.ios.capabilities)
      : '',
    BUILD_SECRET_ENV: buildSecretEnvironment,
    BUILD_COMMAND: buildCommand,
    MANAGED_SIGNING_CLEANUP: managedMatch ? managedMatchCleanupStep() : '',
    RUNTIME_BASE64: getManagedIosReleaseRuntimeBase64(),
  });

  return {
    files: [{ path: workflowPath, content }],
    requiredSecrets: Array.from(new Set([
      ...IOS_RELEASE_REQUIRED_SECRETS,
      ...(managedMatch ? MATCH_SIGNING_REQUIRED_SECRETS : []),
      ...release.build.requiredSecrets,
    ])),
  };
}
