import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { GcpBootstrapClient } from '../adapters/providers/gcp/gcp-bootstrap.client.js';
import { buildGcpPreparationConfiguration } from '../adapters/providers/gcp/tofu/gcp-setup.backend.js';
import { scopedCiId } from '../adapters/providers/gcp/tofu/gcp-ci.backend.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import type { Project } from '../domain/entities/project.entity.js';
import {
  isConfirmedAuthorization,
  PREVIEW_AUTHORIZATION,
  type SetupAuthorization,
} from '../domain/plan/setup-authorization.js';
import { getDefaultAdminAccessToken } from '../domain/services/cloud-prepare.execute.js';
import { getCloudPreparation } from '../domain/services/cloud-prepare.js';
import { runGcpProjectSetup } from '../domain/services/gcp-project-setup.service.js';
import { recordedGcpProjectId } from '../domain/services/gcp-environment-target.js';
import { resolveEnvironmentWorkloadAccess } from '../domain/services/workload-access.js';
import { gcpEnvironmentProject } from '../domain/spec/gcp-environment-defaults.js';
import { primaryEnvironment } from '../domain/spec/environment-purpose.js';
import type { EnvironmentSpec, ProjectSpec } from '../domain/spec/spec.schema.js';
import type { CommandContext } from './context.js';

type RuntimeSettings = { queues: boolean; onDemand: boolean; ci?: true };
type RuntimeBinding = RuntimeSettings & { projectId: string; email: string };
const useRuntimeRole = 'roles/iam.serviceAccountUser';
const queueRoleId = 'hypervibeQueueRuntimeAccess';

export function gcpRuntimeSecretScopeBlocker(spec: ProjectSpec, name: string): string | undefined {
  const access = resolveEnvironmentWorkloadAccess(spec, name);
  if (access.dedicatedWorkloads.some((service) => {
    const identity = access.workloads[service]?.identity;
    return identity?.kind === 'dedicated'
      && (identity.reasons.includes('explicit') || identity.reasons.includes('federated-credential'));
  })) {
    return 'Dedicated service identities require a dedicated Google project in the environment’s hosting settings.';
  }
  if (Object.keys(access.scopedStoredSecrets).length) {
    return 'This environment limits secrets to individual services. Give it a dedicated Google project in its hosting settings.';
  }
}

function runtimeAccountId(environment: Environment): string {
  return 'hv-runtime-' + createHash('sha256').update(environment.id).digest('hex').slice(0, 18);
}

export const gcpRuntimeEmail = (project: string, environment: Environment) =>
  `${runtimeAccountId(environment)}@${project}.iam.gserviceaccount.com`;

function settings(spec: EnvironmentSpec, previous?: RuntimeBinding): RuntimeSettings {
  return {
    queues: Boolean(previous?.queues || Object.keys(spec.queues ?? {}).length),
    onDemand: Boolean(previous?.onDemand || Object.values(spec.services).some(service => service.onDemand)),
    ...(previous?.ci || spec.deploy?.strategy === 'branch' ? { ci: true } : {}),
  };
}

export function gcpRuntimeBinding(environment: Environment, projectId: string): RuntimeBinding | undefined {
  const value = environment.platformBindings.gcpRuntime as Partial<RuntimeBinding> | undefined;
  if (value?.projectId !== projectId || value.email !== gcpRuntimeEmail(projectId, environment)
    || typeof value.queues !== 'boolean' || typeof value.onDemand !== 'boolean') return;
  return { projectId, email: value.email, queues: value.queues, onDemand: value.onDemand, ...(value.ci === true && { ci: true }) };
}

/** Existing Cloud Run environments keep their current account. New previews sharing the live project get their own. */
export function needsGcpRuntime(ctx: Pick<CommandContext, 'repos'>, project: Project, spec: ProjectSpec, name: string, projectId: string, environment: Environment | null) {
  if (environment?.platformBindings.gcpRuntime !== undefined) {
    const binding = gcpRuntimeBinding(environment, projectId);
    const desired = settings(spec.environments[name]!);
    return !binding || (desired.queues && !binding.queues) || (desired.onDemand && !binding.onDemand) || (desired.ci && !binding.ci);
  }
  if (environment?.platformBindings.provider || environment?.platformBindings.projectId) return false;
  // A preview checkout can omit the live environment.
  const recorded = ctx.repos.environments.findByProjectId(project.id);
  if (recorded.some(other => other.name !== name && recordedGcpProjectId(other.platformBindings) === projectId)) return true;
  const binding = (env: string) => recorded.find(other => other.name === env)?.platformBindings;
  // A hosted database uses its own cross-project placement check, even before either environment has a local binding.
  if (spec.environments[name]?.database?.hostEnvironment) return false;
  const primary = primaryEnvironment(spec);
  if (!primary || spec.environments[primary]?.hosting.provider !== 'cloudrun') {
    // Without a unique owner, no new environment gets the shared identity by declaration order.
    const defaultProject = getCloudPreparation(project, 'cloudrun')?.gcpProjectId;
    return Object.entries(spec.environments).some(([other, { hosting }]) => {
      if (other === name || hosting.provider !== 'cloudrun') return false;
      const target = recordedGcpProjectId(binding(other)) ?? hosting.gcpProjectId ?? defaultProject;
      return !target || target === projectId;
    });
  }
  if (primary === name) return false;
  const live = recordedGcpProjectId(binding(primary)) ?? gcpEnvironmentProject(spec, primary, binding)
    ?? getCloudPreparation(project, 'cloudrun')?.gcpProjectId;
  return live ? live === projectId : !spec.environments[name]?.hosting.gcpProjectId;
}

export function gcpRuntimeSetupConfiguration(projectId: string, environment: Environment, spec: EnvironmentSpec, deploy: string) {
  const runtime = gcpRuntimeEmail(projectId, environment);
  const flags = settings(spec, gcpRuntimeBinding(environment, projectId));
  const configuration = buildGcpPreparationConfiguration({
    gcpProjectId: projectId, deployServiceAccountEmail: deploy, runtimeServiceAccountEmail: runtime,
    enableApis: [], grantRoles: [], runtimeGrantRoles: [
      'roles/cloudsql.client',
      ...(flags.onDemand ? ['roles/cloudsql.instanceUser'] : []),
    ], runtimeServiceAccountGrantRoles: [useRuntimeRole],
    ...(flags.onDemand && { runtimeSelfGrantRoles: [useRuntimeRole] }),
  });
  const { resource } = configuration.files['project-setup.tf.json'] as {
    resource: Record<string, Record<string, Record<string, unknown>>>;
  };
  const key = runtimeAccountId(environment).replaceAll('-', '_');
  const account = 'google_service_account.' + key;
  for (const entries of Object.values(resource)) for (const grant of Object.values(entries)) grant.depends_on = [account];
  resource.google_service_account = { [key]: {
    project: projectId, account_id: runtimeAccountId(environment), display_name: `Hypervibe runtime for ${environment.name}`.slice(0, 100),
  } };
  configuration.resources[account] = { actionId: `project-setup:${account}`, kind: 'project', name: `Runtime account for ${environment.name}` };
  if (flags.ci) {
    const ci = scopedCiId(environment.id);
    const ciKey = ci.replaceAll('-', '_');
    const ciAccount = `google_service_account.${ciKey}`;
    const ciGrant = `google_service_account_iam_member.${ciKey}`;
    resource.google_service_account[ciKey] = {
      project: projectId, account_id: ci, display_name: `GitHub deploy account for ${environment.name}`.slice(0, 100),
    };
    resource.google_service_account_iam_member![ciKey] = {
      service_account_id: `projects/${projectId}/serviceAccounts/${runtime}`,
      role: useRuntimeRole, member: `serviceAccount:${ci}@${projectId}.iam.gserviceaccount.com`, depends_on: [account, ciAccount],
    };
    configuration.resources[ciAccount] = { actionId: `project-setup:${ciAccount}`, kind: 'ci', name: `GitHub deploy account for ${environment.name}` };
    configuration.resources[ciGrant] = { actionId: `project-setup:${ciGrant}`, kind: 'ci', name: `Let GitHub deploy using the ${environment.name} runtime account` };
  }
  if (flags.queues) {
    const role = 'google_project_iam_custom_role.queue_runtime_access';
    const grant = 'google_project_iam_member.queue_runtime_access';
    (resource.google_project_iam_custom_role ??= {}).queue_runtime_access = {
      project: projectId, role_id: queueRoleId, title: 'Hypervibe app queue access management',
      permissions: ['pubsub.topics.getIamPolicy', 'pubsub.topics.setIamPolicy', 'pubsub.subscriptions.getIamPolicy', 'pubsub.subscriptions.setIamPolicy'],
    };
    (resource.google_project_iam_member ??= {}).queue_runtime_access = {
      project: projectId, role: `projects/${projectId}/roles/${queueRoleId}`, member: `serviceAccount:${deploy}`, depends_on: [role],
    };
    configuration.resources[role] = { actionId: 'project-setup:queue-runtime-role', kind: 'project', name: 'Manage access to individual Pub/Sub queues' };
    configuration.resources[grant] = { actionId: 'project-setup:queue-runtime-deploy', kind: 'project', name: 'Let the deployment account manage access to individual Pub/Sub queues' };
  }
  return configuration;
}

export async function prepareGcpEnvironmentRuntime(ctx: Pick<CommandContext, 'repos'>, project: Project,
  environment: Environment, spec: EnvironmentSpec, gcpProjectId: string, deploy: string,
  authorization: SetupAuthorization = PREVIEW_AUTHORIZATION) {
  const previous = gcpRuntimeBinding(environment, gcpProjectId);
  if (environment.platformBindings.gcpRuntime !== undefined && !previous) {
    return { success: false as const, error: 'The recorded runtime account belongs to a different environment or Google project.' };
  }
  const confirming = isConfirmedAuthorization(authorization);
  const token = await getDefaultAdminAccessToken();
  const google = new GcpBootstrapClient({ accessToken: token, fetch, sleep });
  const native = await google.getProject(gcpProjectId);
  if (native?.state !== 'ACTIVE') return { success: false as const, error: 'Google could not verify the selected project.' };
  const configuration = gcpRuntimeSetupConfiguration(gcpProjectId, environment, spec, deploy);
  const result = await runGcpProjectSetup({
    projectId: project.id, projectName: project.name, gcpProjectId, authenticationScope: `${native.name}:${environment.id}`,
    auth: { env: { GOOGLE_OAUTH_ACCESS_TOKEN: token, GOOGLE_PROJECT: gcpProjectId }, redact: [token] },
    contribution: { id: `runtime-${environment.id}`, configuration },
    authorization,
    authorizationPolicy: 'browser_only',
  });
  if (!result.success || (!confirming && (!result.actions || result.actions.some(action => action.type !== 'noop')))) return result;
  const email = gcpRuntimeEmail(gcpProjectId, environment);
  const account = await google.getServiceAccount(gcpProjectId, runtimeAccountId(environment));
  if (account?.email !== email || account.projectId !== gcpProjectId || account.disabled) {
    return { success: false as const, error: 'Google did not verify the environment runtime account.' };
  }
  if (settings(spec, previous).ci) {
    const id = scopedCiId(environment.id);
    const release = await google.getServiceAccount(gcpProjectId, id);
    if (release?.email !== `${id}@${gcpProjectId}.iam.gserviceaccount.com` || release.projectId !== gcpProjectId || release.disabled) {
      return { success: false as const, error: 'Google did not verify the environment GitHub deploy account.' };
    }
  }
  const current = ctx.repos.environments.findById(environment.id);
  if (!current || (current.platformBindings.projectId && current.platformBindings.projectId !== gcpProjectId)
    || (current.platformBindings.provider && current.platformBindings.provider !== 'cloudrun')) {
    return { success: false as const, error: 'The environment changed during Google setup. Review its current settings.' };
  }
  ctx.repos.environments.updatePlatformBindings(current.id, {
    gcpRuntime: { projectId: gcpProjectId, email, ...settings(spec, gcpRuntimeBinding(current, gcpProjectId)) },
  });
  return { ...result, ready: true as const };
}
