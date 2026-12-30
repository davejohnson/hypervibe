import { isDeepStrictEqual } from 'node:util';
import { removedPushDeployNotice } from '../domain/services/workflow-deploy-notice.js';
import { requiresPublishedSource } from '../domain/spec/production-environment.js';
import { productionReleaseSourceStep } from '../domain/services/production-release-source.js';
import { effectiveBranchCiAutoDeploy } from '../domain/spec/spec.schema.js';
import type { GcpCiReleaseScope } from '../adapters/providers/gcp/tofu/gcp-ci.backend.js';
import { PINNED_ACTIONS } from '../domain/services/pinned-actions.js';
import { readGcpProject } from '../adapters/providers/gcp/gcp-data.client.js';
import { RELEASE_SCRIPT } from '../adapters/providers/gcp/gcp-ci-release-script.js';
import { assertHealthCheckPath } from '../domain/spec/health-check-path.js';
import fs from 'fs';
import path from 'path';

/**
 * Keyless CI releases for OpenTofu-managed Cloud Run environments.
 *
 * GitHub Actions proves its repository to Google with OIDC (Workload Identity
 * Federation), so no service-account key is ever copied into GitHub. It acts
 * as a dedicated release identity that can push images and update Cloud Run
 * services, nothing else: no engine state, no secrets, no IAM. The workflow
 * changes only the running image, guarded by the service etag, exactly like
 * hv_deploy, so a release and an infrastructure apply can never overwrite
 * each other.
 */
import { buildCiReleaseConfiguration, CI_RELEASE_PROJECT_ROLES, ciReleaseIdentity, ciWorkloadIdentityProvider, scopedCiId, scopedCiContribution } from '../adapters/providers/gcp/tofu/gcp-ci.backend.js';
import { reviewCiIdentityAdoption, verifyScopedReleaseBoundary, type RecordedCiIdentity } from '../adapters/providers/gcp/gcp-ci-identity-adoption.js';
import { configurationDigest } from '../adapters/engine/opentofu/workspace.js';
import {
  isConfirmedAuthorization,
  PREVIEW_AUTHORIZATION,
  type SetupAuthorization,
} from '../domain/plan/setup-authorization.js';
import { getGcpProjectSetupContribution, getVerifiedGcpCiRelease, runGcpProjectSetup } from '../domain/services/gcp-project-setup.service.js';
import { GCP_SECRET_SCOPE_CONTRIBUTION } from '../domain/services/gcp-secret-scope.js';
import { buildSecretScopeConfiguration, readSecretScopeInput, type SecretScopeSetupInput } from '../adapters/providers/gcp/tofu/secret-scope-setup.js';
import { observeSecretScope, readVerifiedSecretScope, recordVerifiedSecretScope, type VerifiedSecretScope } from '../adapters/providers/gcp/secret-scope-state.js';
import type { EngineConfiguration } from '../domain/ports/infrastructure-engine.port.js';
export { CI_RELEASE_ACCOUNT_ID, CI_POOL_ID, CI_PROVIDER_ID, CI_RELEASE_PROJECT_ROLES, ciReleaseIdentity, ciWorkloadIdentityProvider } from '../adapters/providers/gcp/tofu/gcp-ci.backend.js';

function inspectSavedSecretScope(projectId: string, gcpProjectId: string):
  | undefined
  | { invalid: true }
  | { invalid: false; input: VerifiedSecretScope; identities: string[]; needsUpdate: boolean; verifyAfterApply: boolean } {
  const saved = getGcpProjectSetupContribution(projectId, gcpProjectId, GCP_SECRET_SCOPE_CONTRIBUTION);
  if (!saved) return undefined;
  const existing = readSecretScopeInput(saved);
  if (!existing) return { invalid: true };
  const releaseIdentity = ciReleaseIdentity(gcpProjectId);
  const verified = readVerifiedSecretScope(projectId, gcpProjectId);
  const verifiedMatchesSaved = Boolean(verified && isDeepStrictEqual(buildSecretScopeConfiguration(verified), saved));
  const withoutCi: SecretScopeSetupInput = { ...existing };
  delete withoutCi.ciReleaseServiceAccountEmail;
  const verifiedMatchesWithoutCi = Boolean(verified && !verifiedMatchesSaved
    && existing.ciReleaseServiceAccountEmail === releaseIdentity
    && isDeepStrictEqual(buildSecretScopeConfiguration(verified), buildSecretScopeConfiguration(withoutCi)));
  return {
    invalid: false,
    input: verified?.accountIds ? { ...existing, accountIds: verified.accountIds } : existing,
    identities: existing.identities.map((identity) => identity.email),
    needsUpdate: existing.ciReleaseServiceAccountEmail !== releaseIdentity || verifiedMatchesWithoutCi,
    verifyAfterApply: verifiedMatchesSaved || verifiedMatchesWithoutCi,
  };
}

export function savedSecretScopeIdentities(projectId: string, gcpProjectId: string): string[] {
  const state = inspectSavedSecretScope(projectId, gcpProjectId);
  return state && !state.invalid ? state.identities : [];
}

export interface CiReleaseAccessPreview {
  releaseIdentity: string;
  repository: string;
  grants: string[];
}

export function previewCiReleaseAccess(gcpProjectId: string, repository: string, runtimeServiceAccountEmail: string, releases: GcpCiReleaseScope[],
  scoped?: CiReleaseAccess['scoped'], serviceIdentityEmails: string[] = []): CiReleaseAccessPreview {
  const releaseIdentity = ciReleaseIdentity(gcpProjectId, scoped ? scopedCiId(scoped.environmentId) : undefined);
  const workflows = releases.map(scope => `${repository}/.github/workflows/hypervibe-release-${scope.environmentName}.yml on ${scope.branch}, environment ${scope.environmentName} (${scope.autoDeploy ? 'push or manual' : 'manual only'}), may use ${releaseIdentity}`);
  if (scoped) {
    const environment = releases[0]!.environmentName;
    return { releaseIdentity, repository, grants: [
      ...workflows,
      `Let that workflow publish images only to the ${environment} image repository and deploy only the ${environment} workloads.`,
    ] };
  }
  const runtimeIdentities = [...new Set([runtimeServiceAccountEmail, ...serviceIdentityEmails])];
  return {
    releaseIdentity,
    repository,
    grants: [
      ...workflows,
      ...CI_RELEASE_PROJECT_ROLES.map((role) => `${releaseIdentity}: ${role}`),
      `${releaseIdentity} may read a scheduled job's schedule and switch it on after releasing the job`,
      ...runtimeIdentities.map((email) => `${releaseIdentity} may deploy revisions that run as ${email}`),
    ],
  };
}

interface CiReleaseAccess {
  projectId: string;
  gcpProjectId: string;
  repository: string;
  repositoryId: string;
  releases: GcpCiReleaseScope[];
  runtimeServiceAccountEmail: string;
  scoped?: { environmentId: string; region: string };
}

/** An environment's older receipt can match its desired scopes while a later launch widened the project provider. */
export function matchesAppliedCiReleaseAccess(access: CiReleaseAccess,
  receipt: { provider: string; releaseIdentity: string; imageRepository?: string }) {
  const number = receipt.provider.split('/')[1];
  const scope = access.scoped && scopedCiId(access.scoped.environmentId);
  if (!number || !/^[1-9][0-9]*$/.test(number) || receipt.provider !== ciWorkloadIdentityProvider(number, scope)
    || receipt.releaseIdentity !== ciReleaseIdentity(access.gcpProjectId, scope)
    || receipt.imageRepository !== scope) return false;
  const contributionId = access.scoped ? scopedCiContribution(access.scoped.environmentId) : undefined;
  const verified = getVerifiedGcpCiRelease(access.projectId, access.gcpProjectId, undefined, contributionId);
  if (!verified) return false;
  const desired = buildCiReleaseConfiguration({ ...access, projectId: access.gcpProjectId, projectNumber: number }, access.scoped);
  if (verified !== configurationDigest(desired)) return false;
  if (!access.scoped) {
    const secretScope = inspectSavedSecretScope(access.projectId, access.gcpProjectId);
    if (secretScope && (secretScope.invalid || secretScope.needsUpdate)) return false;
  }
  return true;
}

/** Plans or applies the exact reviewed CI identity configuration through OpenTofu. */
export async function grantCiReleaseAccess(params: CiReleaseAccess & {
  projectName?: string;
  adminToken: string;
  authorization?: SetupAuthorization;
  recordedIdentities?: RecordedCiIdentity[];
  transferredFrom?: string;
  verifyPublishedWorkflows?: () => Promise<string>;
  /** Test seam for live limited-secret IAM verification after apply. */
  observeSecretScope?: (token: string, input: SecretScopeSetupInput) => Promise<string[]>;
}) {
  const authorization = params.authorization ?? PREVIEW_AUTHORIZATION;
  const confirming = isConfirmedAuthorization(authorization);
  const response = await readGcpProject(params.adminToken, params.gcpProjectId);
  if (!response.ok) throw new Error(`Could not read the GCP project (HTTP ${response.status}).`);
  const body = await response.json() as { name?: string; projectId?: string; state?: string };
  if (!/^projects\/[0-9]+$/.test(body.name ?? '') || body.projectId !== params.gcpProjectId || body.state !== 'ACTIVE') {
    throw new Error('The CI setup project identity could not be verified.');
  }
  const projectNumber = body.name!.slice('projects/'.length);
  const scope = params.scoped && scopedCiId(params.scoped.environmentId);
  const contributionId = params.scoped ? scopedCiContribution(params.scoped.environmentId) : 'ci-release';
  const configuration = buildCiReleaseConfiguration({ ...params, projectId: params.gcpProjectId, projectNumber }, params.scoped);
  const previous = getGcpProjectSetupContribution(params.projectId, params.gcpProjectId, contributionId);
  let secretScopeUpdate: { input: VerifiedSecretScope; configuration: EngineConfiguration; verifyAfterApply: boolean } | undefined;
  let secretScopeIdentities: string[] = [];
  if (!params.scoped) {
    const secretScope = inspectSavedSecretScope(params.projectId, params.gcpProjectId);
    if (secretScope?.invalid) {
      throw new Error('The saved service identity setup does not match what Hypervibe builds. Review the project setup before continuing.');
    }
    if (secretScope) {
      secretScopeIdentities = secretScope.identities;
      if (secretScope.needsUpdate) {
        if (params.transferredFrom) throw new Error('Review the separate service account changes before moving GitHub release access.');
        const updatedInput = { ...secretScope.input, ciReleaseServiceAccountEmail: ciReleaseIdentity(params.gcpProjectId) };
        secretScopeUpdate = {
          input: updatedInput,
          configuration: buildSecretScopeConfiguration(updatedInput),
          verifyAfterApply: secretScope.verifyAfterApply,
        };
      }
    }
  }
  if (params.scoped) await verifyScopedReleaseBoundary({ number: projectNumber, token: params.adminToken, repository: params.repository,
    repositoryId: params.repositoryId, environmentName: params.releases[0]!.environmentName });
  const adoption: Awaited<ReturnType<typeof reviewCiIdentityAdoption>> = params.scoped ? { existingResourceAddresses: [] } : await reviewCiIdentityAdoption({
    ...params, project: params.gcpProjectId, number: projectNumber, token: params.adminToken, configuration,
    recordedIdentities: params.recordedIdentities ?? [], previouslySubmitted: !!previous,
  });
  if (adoption.legacy || params.transferredFrom) {
    if (!params.verifyPublishedWorkflows) throw new Error('Verify the published workflows using this Google identity before changing their release access.');
    const published = await params.verifyPublishedWorkflows();
    adoption.ciReleaseAdoptionDigest = configurationDigest({ resources: {}, files: { native: adoption.ciReleaseAdoptionDigest, published } });
  }
  const result = await runGcpProjectSetup({
    projectId: params.projectId, projectName: params.projectName, gcpProjectId: params.gcpProjectId,
    auth: { env: { GOOGLE_OAUTH_ACCESS_TOKEN: params.adminToken }, redact: [params.adminToken] },
    contribution: { id: contributionId, configuration },
    ...(secretScopeUpdate && { extraContributions: [{ id: GCP_SECRET_SCOPE_CONTRIBUTION, configuration: secretScopeUpdate.configuration }] }),
    authorization, ...adoption,
    ciReleaseAccess: [
      `GitHub repository ${params.repository} (ID ${params.repositoryId}).`,
      ...(params.transferredFrom ? [`Update Google’s deployment rule from ${params.transferredFrom} to ${params.repository}. Keep the same repository ID, workflows, branches and triggers.`] : []),
      ...(adoption.legacy ? ['Google currently trusts workflows by repository name. Approval restricts that trust to this numeric repository ID and the listed release workflows.'] : []),
      ...previewCiReleaseAccess(params.gcpProjectId, params.repository, params.runtimeServiceAccountEmail, params.releases, params.scoped, secretScopeIdentities).grants,
    ],
  });
  if (!result.success) throw new Error(result.error ?? 'CI infrastructure setup did not complete.');
  if (secretScopeUpdate?.verifyAfterApply && (confirming || result.ciReleaseAlreadyCurrent)) {
    const unverified = await (params.observeSecretScope ?? observeSecretScope)(params.adminToken, secretScopeUpdate.input);
    if (unverified.length) {
      throw new Error(`The Google Cloud access change was applied but limited-secret access could not be verified: ${unverified.join(' ')} Preview the service identity setup again.`);
    }
    recordVerifiedSecretScope(params.projectId, secretScopeUpdate.input);
  }
  return { ...result, projectNumber, provider: ciWorkloadIdentityProvider(projectNumber, scope),
    releaseIdentity: ciReleaseIdentity(params.gcpProjectId, scope),
    ...(scope && { imageRepository: scope }) };
}

export interface ReleaseWorkflowInput {
  production?: boolean;
  environmentName: string;
  branch: string;
  autoDeploy?: boolean;
  gcpProjectId: string;
  region: string;
  provider: string;
  releaseIdentity: string;
  /** generatedDockerfile is used only when the repository has no Dockerfile of its own; it carries that service's start command. */
  services: Array<{ name: string; resource: string; healthPath?: string; strictHealth?: boolean; authHealthIdentity?: string; image: string; kind?: 'services' | 'jobs' | 'workerPools'; generatedDockerfile?: string;
    /** Services and workers: the declared start command, applied with each release. */
    startCommand?: string }>;
  /** Name of the repository's Actions secret holding a private-package token; mounted into builds as npm_token. */
  packageTokenSecret?: string;
  /** The migration job and the service whose image it runs; executed after every build and before any release. */
  releaseCommand?: { job: string; service: string };
}

/** A GitHub Actions workflow with no stored cloud credentials; a package token is referenced only by its repository secret name. */
/** Values written into workflow YAML and shell lines must be plain identifiers, never shell or YAML source. */
function plain(label: string, value: string): string {
  if (!/^[A-Za-z0-9._/:@-]+$/.test(value)) throw new Error(`The ${label} ${JSON.stringify(value)} is not supported in a workflow: use only letters, digits and . _ / : @ -`);
  return value;
}

/** Final shell invocation in each managed Cloud Run workload release step, also read during rollback. */
export function cloudRunReleaseInvocation(service: ReleaseWorkflowInput['services'][number]): string {
  const id = service.name.replace(/[^A-Za-z0-9_]/g, '_');
  return `node release.mjs ${service.resource} ${service.image}@\${{ steps.build_${id}.outputs.digest }} ${service.healthPath ? `'${service.healthPath}'` : '""'} ${service.kind ?? 'services'}${service.kind === 'jobs' ? '' : ` "${Buffer.from(service.startCommand?.trim() ?? '').toString('base64')}"`}`;
}

export function renderReleaseWorkflow(input: ReleaseWorkflowInput): string {
  plain('environment name', input.environmentName); plain('Google Cloud project', input.gcpProjectId); plain('region', input.region);
  plain('identity provider', input.provider); plain('release identity', input.releaseIdentity);
  if (input.releaseCommand) plain('release job', input.releaseCommand.job);
  for (const service of input.services) {
    plain('service name', service.name); plain('resource', service.resource); plain('image', service.image);
    if (service.healthPath !== undefined) assertHealthCheckPath(service.healthPath);
  }
  if (!/^[A-Za-z0-9_-]+$/.test(input.environmentName)) throw new Error('Environment name is not supported in a workflow.');
  if (!/^[A-Za-z0-9._/-]+$/.test(input.branch)) throw new Error('Branch name is not supported in a workflow trigger.');
  const verifySource = (step: string) => requiresPublishedSource(input.production)
    ? [productionReleaseSourceStep(step, input.branch).trimEnd()] : [];
  const lines: string[] = [
    `# Managed by Hypervibe. Releases ${input.environmentName} from ${input.branch}.`,
    '# Authenticates without stored keys (Workload Identity Federation) and changes only the running image.',
    `name: Hypervibe release (${input.environmentName})`,
    'on:',
    ...(effectiveBranchCiAutoDeploy(input.autoDeploy, input.production) ? ['  push:', `    branches: [${JSON.stringify(input.branch)}]`] : []),
    '  workflow_dispatch: {}',
    'permissions:',
    '  contents: read',
    '  id-token: write',
    'concurrency:',
    `  group: hypervibe-release-${input.environmentName}`,
    '  cancel-in-progress: false',
    'env:',
    `  GCP_PROJECT: ${input.gcpProjectId}`,
    `  GCP_REGION: ${input.region}`,
    'jobs:',
    '  release:',
    `    if: github.ref == 'refs/heads/${input.branch}'`,
    `    environment: ${JSON.stringify(input.environmentName)}`,
    '    runs-on: ubuntu-latest',
    '    steps:',
    ...verifySource('Verify production branch head'),
    '      - uses: actions/checkout@v7',
    '      - id: auth',
    `        uses: ${PINNED_ACTIONS.googleAuth}`,
    '        with:',
    `          workload_identity_provider: ${input.provider}`,
    `          service_account: ${input.releaseIdentity}`,
    '          token_format: access_token',
    `      - uses: ${PINNED_ACTIONS.setupGcloud}`,
    `      - run: gcloud auth configure-docker ${input.region}-docker.pkg.dev --quiet`,
  ];
  if (input.packageTokenSecret && !/^[A-Z][A-Z0-9_]*$/.test(input.packageTokenSecret)) throw new Error('Package token secret name is not supported in a workflow.');
  const secret = input.packageTokenSecret ? ' --secret id=npm_token,env=NPM_TOKEN' : '';
  for (const service of input.services) {
    const id = service.name.replace(/[^A-Za-z0-9_]/g, '_');
    const generated = service.generatedDockerfile ? `.hypervibe-${id}.Dockerfile` : undefined;
    lines.push(
      `      - name: Build ${service.name}`,
      `        id: build_${id}`,
      ...(input.packageTokenSecret ? ['        env:', `          NPM_TOKEN: \${{ secrets.${input.packageTokenSecret} }}`] : []),
      '        run: |',
      // A repository Dockerfile wins; otherwise the service's generated one (with its own start command).
      ...(generated ? [
        `          DOCKERFILE=Dockerfile`,
        `          if [ ! -f Dockerfile ]; then DOCKERFILE=${generated}; printf '%s' '${Buffer.from(service.generatedDockerfile!, 'utf8').toString('base64')}' | base64 --decode > "$DOCKERFILE"; fi`,
        `          DOCKER_BUILDKIT=1 docker build${secret} -f "$DOCKERFILE" -t ${service.image}:$GITHUB_SHA .`,
      ] : [`          ${secret ? 'DOCKER_BUILDKIT=1 ' : ''}docker build${secret} -t ${service.image}:$GITHUB_SHA .`]),
      `          docker push ${service.image}:$GITHUB_SHA`,
      `          echo "digest=$(gcloud artifacts docker images describe ${service.image}:$GITHUB_SHA --format='value(image_summary.digest)')" >> "$GITHUB_OUTPUT"`,
    );
  }
  const script = ["          cat > release.mjs <<'HYPERVIBE_RELEASE'", ...RELEASE_SCRIPT.split('\n').map((line) => `          ${line}`), '          HYPERVIBE_RELEASE'];
  const stepId = (name: string) => name.replace(/[^A-Za-z0-9_]/g, '_');
  if (input.releaseCommand) {
    const source = input.services.find((service) => service.name === input.releaseCommand!.service);
    if (!source) throw new Error('The release command needs the image of a released service.');
    // Every image is built first, so a failed migration leaves all services on the previous release.
    lines.push(
      ...verifySource('Recheck production branch before release command'),
      '      - name: Run release command',
      '        env:',
      '          GCP_TOKEN: ${{ steps.auth.outputs.access_token }}',
      "          HYPERVIBE_RUN_JOB: '1'",
      '        run: |',
      ...script,
      `          node release.mjs ${input.releaseCommand.job} ${source.image}@\${{ steps.build_${stepId(source.name)}.outputs.digest }} "" jobs`,
    );
  }
  for (const service of input.services) {
    const auth = service.authHealthIdentity ? 'health_auth_' + stepId(service.name) : 'auth';
    if (service.authHealthIdentity !== undefined) {
      if (service.authHealthIdentity !== input.releaseIdentity || !service.healthPath) throw new Error('Private health checks require the release identity and a health path.');
      // Builds can outlive the GitHub assertion. Refresh it just before this workload, without replacing gcloud credentials.
      lines.push(
        `      - id: ${auth}`,
        `        uses: ${PINNED_ACTIONS.googleAuth}`,
        '        with:',
        `          workload_identity_provider: ${input.provider}`,
        `          service_account: ${input.releaseIdentity}`,
        '          token_format: access_token',
        '          create_credentials_file: false',
        '          export_environment_variables: false',
      );
    }
    lines.push(
      ...verifySource(`Recheck production branch before releasing ${service.name}`),
      `      - name: Release ${service.name}`,
      `        id: release_${stepId(service.name)}`,
      '        env:',
      ...(service.strictHealth || service.authHealthIdentity ? ["          HYPERVIBE_HEALTH_STRICT: '1'"] : []),
      ...(service.authHealthIdentity ? [
        `          HYPERVIBE_HEALTH_AUTH_SA: ${service.authHealthIdentity}`,
        `          HYPERVIBE_HEALTH_FEDERATED_TOKEN: \${{ steps.${auth}.outputs.auth_token }}`,
      ] : []),
      `          GCP_TOKEN: \${{ steps.${auth}.outputs.access_token }}`,
      '        run: |',
      ...script,
      `          ${cloudRunReleaseInvocation(service)}`,
    );
  }
  const evidence = input.services.map(service => ({
    service: service.name, serviceId: `projects/${input.gcpProjectId}/locations/${input.region}/${service.kind ?? 'services'}/${service.resource}`,
    status: 'released', resourceUid: '${{ steps.release_' + stepId(service.name) + '.outputs.uid }}', imageUri: service.image + '@${{ steps.build_' + stepId(service.name) + '.outputs.digest }}',
  }));
  lines.push(
    '      - name: Record released images', '        continue-on-error: true', '        env:',
    `          RELEASE_ENVIRONMENT: ${JSON.stringify(input.environmentName)}`,
    `          RELEASE_RESULTS: ${JSON.stringify(JSON.stringify(evidence))}`,
    '        run: |', "          node <<'HYPERVIBE_EVIDENCE'",
    '          const results = JSON.parse(process.env.RELEASE_RESULTS);',
    '          if (!results.length || results.some(r => !/@sha256:[0-9a-f]{64}$/.test(r.imageUri) || !/^[0-9a-f-]{36}$/i.test(r.resourceUid))) throw new Error("Release digests unavailable");',
    '          const {GITHUB_REPOSITORY: repository, RELEASE_ENVIRONMENT: environment, GITHUB_SHA: revision, GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: runAttempt} = process.env;',
    '          require("node:fs").writeFileSync(process.env.RUNNER_TEMP + "/hypervibe-release.json", JSON.stringify({version: 1, status: "released", repository, environment, revision, runId, runAttempt, results}));',
    '          HYPERVIBE_EVIDENCE',
    '      - uses: actions/upload-artifact@v7', '        continue-on-error: true', '        with:',
    `          name: hypervibe-release-${input.environmentName}`, '          path: ${{ runner.temp }}/hypervibe-release.json',
    '          retention-days: 14', '          if-no-files-found: warn',
  );
  return lines.join('\n') + '\n';
}

export function releaseWorkflowPath(repositoryRoot: string, environmentName: string): string {
  return path.join(repositoryRoot, '.github', 'workflows', `hypervibe-release-${environmentName}.yml`);
}

/** Writes the workflow into the local repository; returns whether the content changed. */
export function writeReleaseWorkflow(repositoryRoot: string, environmentName: string, content: string): { path: string; changed: boolean; deployNotice?: string } {
  const target = releaseWorkflowPath(repositoryRoot, environmentName);
  const existing = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : undefined;
  if (existing === content) return { path: target, changed: false };
  const deployNotice = removedPushDeployNotice(existing, content, environmentName);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return { path: target, changed: true, ...(deployNotice && { deployNotice }) };
}

/** The first line of every release workflow Hypervibe writes. */
const MANAGED_WORKFLOW_MARKER = '# Managed by Hypervibe.';

/**
 * Deletes a torn-down environment's release workflow from the local repository, so pushes stop trying to release to
 * something that no longer exists. Only a file Hypervibe wrote is deleted. Returns a sentence for the user, or ''.
 */
export function removeReleaseWorkflow(repositoryRoot: string, environmentName: string): string {
  // The name becomes part of a path; anything that could step outside the workflows folder is not looked for.
  if (!/^[A-Za-z0-9_-]+$/.test(environmentName)) return '';
  const target = releaseWorkflowPath(repositoryRoot, environmentName);
  const shown = path.relative(repositoryRoot, target);
  let content: string;
  try { content = fs.readFileSync(target, 'utf8'); } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? '' : ` Hypervibe could not read ${shown}; delete it if it releases ${environmentName}.`;
  }
  if (!content.startsWith(MANAGED_WORKFLOW_MARKER)) return ` ${shown} was not written by Hypervibe, so it was left in place; delete it if it releases ${environmentName}.`;
  // The environment is already gone by now, so a file that cannot be deleted is reported, not thrown.
  try { fs.rmSync(target); } catch { return ` Hypervibe could not delete ${shown}; delete it yourself, or the next push will try to release ${environmentName} and fail.`; }
  return ` Hypervibe deleted ${shown}. Commit and push that, or the next push will try to release ${environmentName} and fail.`;
}
