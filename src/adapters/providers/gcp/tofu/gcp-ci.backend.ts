import { createHash } from 'node:crypto';
import type { EngineConfiguration, EngineResourceMapping } from '../../../../domain/ports/infrastructure-engine.port.js';
import { buildGcpPreparationConfiguration } from './gcp-setup.backend.js';
import { buildArtifactRegistryConfiguration } from './gcp-project.backend.js';

import { assertEngineCiIntent } from '../../../../domain/spec/engine-ci.js';

export interface GcpCiReleaseScope { environmentName: string; branch: string; autoDeploy: boolean }

export const CI_RELEASE_ACCOUNT_ID = 'hypervibe-release';
export const CI_POOL_ID = 'hypervibe-github';
export const CI_PROVIDER_ID = 'github';
export const CI_RELEASE_PROJECT_ROLES = ['roles/run.developer', 'roles/artifactregistry.writer'] as const;
/** A released job's schedule is created paused. The release reads it and switches it on, and may do nothing else to schedules. */
export const CI_SCHEDULE_START_ROLE_ID = 'hypervibeScheduleStart';
export const CI_SCHEDULE_START_PERMISSIONS = ['cloudscheduler.jobs.get', 'cloudscheduler.jobs.enable'] as const;
export const ciReleaseIdentity = (project: string, account = CI_RELEASE_ACCOUNT_ID): string => `${account}@${project}.iam.gserviceaccount.com`;
export const ciWorkloadIdentityProvider = (number: string, pool = CI_POOL_ID): string => `projects/${number}/locations/global/workloadIdentityPools/${pool}/providers/${CI_PROVIDER_ID}`;
export const scopedCiId = (environmentId: string): string => 'hv-ci-' + createHash('sha256').update(environmentId).digest('hex').slice(0, 18);
export const scopedCiContribution = (environmentId: string): string => 'ci-release-' + scopedCiId(environmentId);

type CiConfigurationInput = {
  projectId: string; projectNumber: string; repository: string; repositoryId: string;
  releases: GcpCiReleaseScope[]; runtimeServiceAccountEmail: string;
};

const apis = ['iam.googleapis.com', 'iamcredentials.googleapis.com', 'sts.googleapis.com'];
const apiAddresses = ['google_project_service.iam_googleapis_com', 'google_project_service.iamcredentials_googleapis_com', 'google_project_service.sts_googleapis_com'];

export function ciTrustCondition(input: { repository: string; repositoryId: string; releases: GcpCiReleaseScope[] }) {
  const scopes = input.releases.map(release => {
    assertEngineCiIntent({ ...release, repository: input.repository });
    const ref = `refs/heads/${release.branch}`;
    const workflow = `${input.repository}/.github/workflows/hypervibe-release-${release.environmentName}.yml@${ref}`;
    const events = release.autoDeploy ? "(assertion.event_name == 'push' || assertion.event_name == 'workflow_dispatch')" : "assertion.event_name == 'workflow_dispatch'";
    return `(assertion.environment == '${release.environmentName}' && assertion.ref == '${ref}' && assertion.workflow_ref == '${workflow}' && ${events})`;
  });
  const condition = `assertion.repository_id == '${input.repositoryId}' && assertion.repository == '${input.repository}' && (${scopes.join(' || ')})`;
  if (condition.length > 4096) throw new Error('The exact GitHub workflow restrictions exceed the Google identity provider condition limit.');
  return condition;
}

/** Project-wide identities are reconciled once in shared engine state.
 * Contract: hashicorp/google's iam_workload_identity_pool_provider resource;
 * executable configuration is checked against the pinned provider in CI.
 */
export function buildCiReleaseConfiguration(input: CiConfigurationInput, scoped?: { environmentId: string; region: string }): EngineConfiguration {
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(input.projectId)
    || !/^[0-9]+$/.test(input.projectNumber)
    || !/^[1-9][0-9]*$/.test(input.repositoryId) || !input.releases.length
    || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(input.repository)
    || !input.runtimeServiceAccountEmail.endsWith(`@${input.projectId}.iam.gserviceaccount.com`)) {
    throw new Error('CI releases need an exact GCP project, runtime identity, and GitHub repository.');
  }
  const resources: Record<string, EngineResourceMapping> = {};
  const resource: Record<string, Record<string, unknown>> = {};
  const add = (type: string, key: string, config: Record<string, unknown>, name: string) => {
    (resource[type] ??= {})[key] = config;
    resources[`${type}.${key}`] = { actionId: `ci-access:${type}:${key}`, kind: 'ci', name };
  };
  const scope = scoped && scopedCiId(scoped.environmentId);
  if (scoped && input.releases.length !== 1) throw new Error('An environment release identity can grant access to only one GitHub workflow.');
  const key = scope?.replaceAll('-', '_') ?? 'ci_github';
  const pool = scope || CI_POOL_ID;
  const account = ciReleaseIdentity(input.projectId, scope);
  const condition = ciTrustCondition(input);
  const principal = `principalSet://iam.googleapis.com/projects/${input.projectNumber}/locations/global/workloadIdentityPools/${pool}/attribute.repository_id/${input.repositoryId}`;
  const shared = buildGcpPreparationConfiguration({
    gcpProjectId: input.projectId, deployServiceAccountEmail: account,
    runtimeServiceAccountEmail: input.runtimeServiceAccountEmail,
    enableApis: apis,
    grantRoles: scope ? [] : [...CI_RELEASE_PROJECT_ROLES], runtimeGrantRoles: [],
    runtimeServiceAccountGrantRoles: scope ? [] : ['roles/iam.serviceAccountUser'],
  });
  const setupResources = (shared.files['project-setup.tf.json'] as { resource: Record<string, Record<string, { depends_on?: string[] }>> }).resource;
  for (const type of ['google_project_iam_member', 'google_service_account_iam_member']) {
    for (const entry of Object.values(setupResources[type] ?? {})) {
      entry.depends_on = [...(entry.depends_on ?? []), 'google_service_account.ci_release'];
    }
  }
  const dependencies = apiAddresses;
  if (!scope) {
    add('google_service_account', 'ci_release', {
      project: input.projectId, account_id: CI_RELEASE_ACCOUNT_ID, display_name: 'Hypervibe CI releases (image updates only)',
      depends_on: dependencies, lifecycle: [{ prevent_destroy: true }],
    }, 'CI release identity');
    add('google_project_iam_custom_role', 'ci_schedule_start', { project: input.projectId, role_id: CI_SCHEDULE_START_ROLE_ID,
      title: 'Hypervibe: switch on a released job schedule', permissions: [...CI_SCHEDULE_START_PERMISSIONS], depends_on: dependencies,
    }, 'Read a job schedule and switch it on');
    add('google_project_iam_member', 'ci_schedule_start', { project: input.projectId, member: `serviceAccount:${account}`,
      role: `projects/${input.projectId}/roles/${CI_SCHEDULE_START_ROLE_ID}`,
      depends_on: ['google_service_account.ci_release', 'google_project_iam_custom_role.ci_schedule_start'],
    }, 'Let CI releases switch on the schedule of a job they release');
  }
  add('google_iam_workload_identity_pool', key, {
    project: input.projectId, workload_identity_pool_id: pool, display_name: 'Hypervibe GitHub Actions',
    description: 'Keyless CI releases managed by Hypervibe', depends_on: dependencies, lifecycle: [{ prevent_destroy: true }],
  }, 'GitHub identity pool');
  add('google_iam_workload_identity_pool_provider', key, {
    project: input.projectId, workload_identity_pool_id: pool, workload_identity_pool_provider_id: CI_PROVIDER_ID,
    display_name: 'GitHub Actions', oidc: [{ issuer_uri: 'https://token.actions.githubusercontent.com' }],
    attribute_mapping: { 'google.subject': 'assertion.sub', 'attribute.repository_id': 'assertion.repository_id' },
    attribute_condition: condition,
    depends_on: [`google_iam_workload_identity_pool.${key}`],
  }, `GitHub trust for ${input.repository}`);
  add('google_service_account_iam_member', scope ? `${key}_github` : key, {
    service_account_id: `projects/${input.projectId}/serviceAccounts/${account}`, role: 'roles/iam.workloadIdentityUser', member: principal,
    depends_on: [...(scope ? [] : ['google_service_account.ci_release']), `google_iam_workload_identity_pool_provider.${key}`],
  }, `GitHub release access for ${input.repository}`);
  if (scoped && scope) {
    const registry = buildArtifactRegistryConfiguration({ projectId: input.projectId, region: scoped.region, repository: scope });
    add('google_artifact_registry_repository_iam_member', key, {
      project: input.projectId, location: scoped.region, repository: scope,
      member: `serviceAccount:${account}`, role: 'roles/artifactregistry.writer', depends_on: Object.keys(registry.resources),
    }, `Let GitHub publish ${input.releases[0]!.environmentName} images`);
    Object.assign(shared.files, registry.files);
    Object.assign(shared.resources, registry.resources);
  }
  return { files: { ...shared.files, 'ci-release.tf.json': { resource } }, resources: { ...shared.resources, ...resources } };
}
