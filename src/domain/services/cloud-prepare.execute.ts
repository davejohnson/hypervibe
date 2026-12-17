import { isSignInWaitingError, operatorLogin, signInNeeded } from '../../lib/operator-login.js';
import type { GoogleProjectOperator } from '../spec/project-engine-state.js';
import { reviewGcpPreparationAdoption } from './gcp-preparation-adoption.js';
import { ConnectionRepository } from '../../adapters/db/repositories/connection.repository.js';
import { ProjectRepository } from '../../adapters/db/repositories/project.repository.js';
import { AuditRepository } from '../../adapters/db/repositories/audit.repository.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import { GcpBootstrapClient } from '../../adapters/providers/gcp/gcp-bootstrap.client.js';
import { configuredGoogleOAuthClient, signInWithGoogle } from '../../adapters/providers/gcp/google-browser-signin.js';
import { isMigrationAccessCheck, migrationAccessModes, providerRegistry, type MigrationAccess } from '../registry/provider.registry.js';
import { GoogleAuth } from 'google-auth-library';
import { defaultGcpPreparationInput, buildGcpPreparationConfiguration, projectIamAddress, verifiedGcpRuntimeStorageRoles, readSecretScopeInput, secretScopePolicyProblems, SECRET_ACCESSOR_ROLE } from '../../adapters/providers/gcp/tofu/gcp-setup.backend.js';
import { getGcpProjectSetupContribution, getGcpRuntimeIsolation, runGcpProjectSetup } from './gcp-project-setup.service.js';
import { GCP_SECRET_SCOPE_CONTRIBUTION } from './gcp-secret-scope.js';
import type { Project } from '../entities/project.entity.js';
import { GCP_PROJECT_ID_PATTERN, findPinnedGcpConnection } from './gcp-environment-target.js';
import { getProjectScopeHints } from './project-scope.js';
import { parseGitHubRepoFromRemote } from '../../lib/git-remote.js';
import {
  BUDGET_APIS, BUDGET_PERMISSIONS, environmentBudgetRole,
  GCS_PREPARE_ADDONS,
  CLOUD_RUN_RUNTIME_BASE_ROLES,
  CLOUD_RUN_RUNTIME_QUEUE_ROLES,
  CLOUD_RUN_RUNTIME_STORAGE_ROLES,
  CLOUD_RUN_RUNTIME_SERVICE_ACCOUNT_ACCESS_ROLES,
  CLOUD_RUN_BUILD_IDENTITY_PROJECT_ROLES,
  CLOUD_RUN_BUILD_IDENTITY_SELF_ROLES,
  getCloudPrepareProfile,
  getCloudPreparation,
  MEMORYSTORE_PREPARE_ADDONS,
  withCloudPreparationRecord,
  QUEUE_PREPARE_ADDON,
  VERTEX_AI_PREPARE_ADDON,
  CLOUD_RUN_RUNTIME_VERTEX_AI_ROLES,
  WORKER_WAKE_PREPARE_ADDON,
  WORKER_QUEUE_PREPARE_ADDON,
  CLOUD_RUN_RUNTIME_WORKER_WAKE_ROLES,
  CLOUD_RUN_RUNTIME_WORKER_WAKE_SELF_ROLES,
  type GcpBootstrapAddon,
  type VertexAiPrepareAccess,
  type WorkerPrepareAccess,
  type GcsPrepareAccess,
  type MemorystorePrepareAccess,
  HTTPS_FRONTEND_ACCESS,
  type QueuePrepareAccess,
} from './cloud-prepare.js';

const connectionRepo = new ConnectionRepository();
const projectRepo = new ProjectRepository();
const auditRepo = new AuditRepository();

const GCP_ADC_SETUP_URL = 'https://cloud.google.com/docs/authentication/set-up-adc-local-dev-environment';
const GCP_CLOUD_CLI_INSTALL_URL = 'https://cloud.google.com/sdk/docs/install';
const GCP_CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const SELECTED_GOOGLE_LOGIN = 'Check the file selected by GOOGLE_APPLICATION_CREDENTIALS. To choose a personal login for this project instead, open the browser with hv_connections action="login" provider="cloudrun" and the project name. Then retry the preview.';

function hasSelectedGoogleCredentials(): boolean {
  // The Google SDK accepts both spellings on case-sensitive systems.
  return Boolean(process.env.GOOGLE_APPLICATION_CREDENTIALS || process.env.google_application_credentials);
}

const REQUIRED_ADMIN_PERMISSIONS = [
  'serviceusage.services.enable',
  'resourcemanager.projects.getIamPolicy',
  'resourcemanager.projects.setIamPolicy',
] as const;
const REQUIRED_ADMIN_ROLES = [
  'roles/serviceusage.serviceUsageAdmin',
  'roles/resourcemanager.projectIamAdmin',
] as const;
const REQUIRED_SERVICE_ACCOUNT_POLICY_PERMISSIONS = [
  'iam.serviceAccounts.get',
  'iam.serviceAccounts.getIamPolicy',
  'iam.serviceAccounts.setIamPolicy',
] as const;
const REQUIRED_SERVICE_ACCOUNT_POLICY_ROLES = [
  'roles/iam.serviceAccountAdmin',
] as const;

interface ServiceAccountCredentials {
  type?: string;
  project_id?: string;
  private_key?: string;
  client_email?: string;
  client_id?: string;
}

interface IamBinding {
  role?: string;
  members?: string[];
  condition?: Record<string, unknown>;
}

interface IamPolicy {
  version?: number;
  etag?: string;
  bindings?: IamBinding[];
}

interface CloudPreparePlan {
  projectName: string;
  provider: string;
  version: string;
  gcpProjectId: string;
  region?: string;
  deployServiceAccountEmail: string;
  runtimeServiceAccountEmail?: string;
  enableApis: string[];
  grantRoles: string[];
  revokeRoles: string[];
  member: string;
  runtimeMember?: string;
  runtimeGrantRoles: string[];
  runtimeGrantScope?: 'project';
  runtimeRevokeRoles: string[];
  runtimeServiceAccountGrantRoles: string[];
  /** Roles granted to the runtime identity on itself only. */
  runtimeSelfGrantRoles?: string[];
  /** Deployment identity may act as itself so Cloud Build never needs the Editor default account. */
  buildIdentityGrantRoles?: string[];
  /** Private bucket that holds local-repository build archives. */
  buildSourceBucket?: { name: string; role: string; expiresAfterDays: number };
  gcsAccess?: GcsPrepareAccess;
  memorystoreAccess?: MemorystorePrepareAccess;
  queueAccess?: QueuePrepareAccess;
  vertexAiAccess?: VertexAiPrepareAccess;
  recaptchaAccess?: 'assessments';
  workerAccess?: WorkerPrepareAccess;
  frontendAccess?: 'lifecycle';
  budgetAccess?: true;
}

/**
 * One-time cloud account preparation. For Cloud Run this enables required
 * GCP APIs and grants the deploy service account required roles using
 * one-time admin credentials (never stored). Returns a plain payload;
 * exposed via hv_connections action="prepare".
 */
export async function runCloudPrepare(params: {
  project: Project;
  provider: string;
  gcpProjectId?: string;
  environmentProjectId?: string;
  allowRepositoryDefault?: boolean;
  environmentName?: string;
  region?: string;
  deployServiceAccountEmail?: string;
  runtimeServiceAccountEmail?: string;
  adminCredentialsJson?: string;
  adminAccessToken?: string;
  adminAuth?: 'default';
  adminCredentialSource?: string;
  gcsAccess?: GcsPrepareAccess;
  memorystoreAccess?: MemorystorePrepareAccess;
  queueAccess?: QueuePrepareAccess;
  vertexAiAccess?: VertexAiPrepareAccess;
  recaptchaAccess?: 'assessments';
  workerAccess?: WorkerPrepareAccess;
  frontendAccess?: 'lifecycle';
  budgetAccess?: true;
  migrationAccess?: MigrationAccess;
  migrationSourceEnvironment?: string;
  migrationStorage?: string;
  gcpSetupPlanId?: string;
  requireBrowserApproval?: boolean;
  workerOperator?: GoogleProjectOperator;
  recaptchaOperator?: GoogleProjectOperator;
  defaultAdminAccessTokenProvider?: () => Promise<string>;
  confirm?: boolean;
}): Promise<Record<string, unknown> & { success: boolean }> {
  const {
    project,
    provider,
    gcpProjectId,
    deployServiceAccountEmail,
    runtimeServiceAccountEmail,
    adminCredentialsJson,
    adminAccessToken,
    adminAuth,
    adminCredentialSource,
    gcsAccess,
    memorystoreAccess,
    queueAccess,
    vertexAiAccess, recaptchaAccess,
    workerAccess, budgetAccess, frontendAccess,
    confirm = false,
  } = params;

  const profile = getCloudPrepareProfile(provider);
  if (!profile) {
    return { success: false, error: `Cloud preparation does not support provider: ${provider}` };
  }

  if (recaptchaAccess) {
    if (provider !== 'cloudrun' || !params.environmentName || !params.environmentProjectId ||
        deployServiceAccountEmail || runtimeServiceAccountEmail || gcsAccess || memorystoreAccess || queueAccess ||
        vertexAiAccess || workerAccess || budgetAccess || frontendAccess || params.migrationAccess) {
      return { success: false, error: 'Review reCAPTCHA access separately for the saved Cloud Run runtime identity.' };
    }
    if (confirm && (!params.requireBrowserApproval || !params.gcpSetupPlanId)) {
      return { success: false, error: 'Use the saved browser approval to grant reCAPTCHA access.' };
    }
  }
  if (frontendAccess && (!params.environmentProjectId || !params.environmentName || deployServiceAccountEmail || runtimeServiceAccountEmail)) {
    return { success: false, error: 'Select the Cloud Run environment and use its saved deployment identity for HTTPS frontend access.' };
  }
  if (frontendAccess && confirm && (!params.requireBrowserApproval || !params.gcpSetupPlanId)) {
    return { success: false, error: 'Apply HTTPS frontend access using the saved browser approval for this project.' };
  }
  const operator = params.workerOperator;
  if (operator && (workerAccess !== 'check' || !params.environmentProjectId || !params.environmentName ||
      (deployServiceAccountEmail && deployServiceAccountEmail !== operator.deployment.email) ||
      (runtimeServiceAccountEmail && runtimeServiceAccountEmail !== operator.runtime.email))) {
    return { success: false, error: 'Inspect the worker using the two identities saved for this environment.' };
  }
  const resolved = resolveGcpBootstrapTarget({
    environmentProjectId: params.environmentProjectId,
    allowRepositoryDefault: params.allowRepositoryDefault,
    workerOperator: operator,
    workerAccess,
    project,
    gcpProjectId,
    deployServiceAccountEmail: operator?.deployment.email ?? deployServiceAccountEmail,
    runtimeServiceAccountEmail: operator?.runtime.email ?? runtimeServiceAccountEmail,
  });
  if (!resolved.success) {
    if (recaptchaAccess) return { success: false, error: 'Verify the Cloud Run connection and runtime identity saved for this Google project before granting reCAPTCHA access.' };
    return { success: false, error: resolved.error };
  }
  const expectedOperator = params.recaptchaOperator;
  if (expectedOperator && (!recaptchaAccess || resolved.runtimeServiceAccountEmail !== expectedOperator.runtime.email ||
      resolved.deployServiceAccountEmail !== expectedOperator.deployment.email)) {
    return { success: false, error: 'The Google identities saved for this environment and its connection differ. Check the connection before granting reCAPTCHA access.' };
  }

  if (workerAccess === 'check' && (confirm || params.gcpSetupPlanId || params.requireBrowserApproval ||
      gcsAccess || queueAccess || vertexAiAccess || memorystoreAccess || budgetAccess || params.migrationAccess)) {
    return { success: false, error: 'Check worker access separately. Omit confirmation, saved plans and other preparation options.' };
  }

  if ((params.migrationAccess === 'prepare-bucket-copy') !== (params.migrationStorage !== undefined) ||
      (params.migrationStorage !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(params.migrationStorage))) {
    return { success: false, error: 'Select one declared storage name when preparing a bucket copy job.' };
  }
  if (params.migrationAccess) {
    if (!migrationAccessModes.includes(params.migrationAccess)) {
      return { success: false, error: 'Select a supported migration access operation.' };
    }
    if (!params.environmentName || !params.migrationSourceEnvironment || params.environmentName === params.migrationSourceEnvironment ||
      ((isMigrationAccessCheck(params.migrationAccess) || params.migrationAccess === 'prepare-bucket-copy') && (runtimeServiceAccountEmail || adminCredentialSource)) ||
      !resolved.runtimeServiceAccountEmail || gcsAccess || memorystoreAccess || queueAccess || vertexAiAccess || workerAccess || budgetAccess || frontendAccess || deployServiceAccountEmail ||
      adminCredentialsJson || adminAccessToken || adminAuth || (confirm !== !!params.gcpSetupPlanId)) {
      return { success: false, error: 'Select distinct source and target environments for the transfer slot. Confirm only with the saved migration setup plan ID.' };
    }
    const capability = providerRegistry.get(provider)?.migrationAccess;
    if (!capability) return { success: false, error: 'This provider cannot prepare migration access.' };
    return capability.prepare({
      mode: params.migrationAccess,
      project,
      sourceEnvironment: params.migrationSourceEnvironment,
      ...(params.migrationStorage && { storageName: params.migrationStorage }),
      targetEnvironment: params.environmentName,
      targetProjectId: resolved.gcpProjectId,
      region: params.region ?? 'us-central1',
      runtimeEmail: resolved.runtimeServiceAccountEmail,
      deployEmail: resolved.deployServiceAccountEmail,
      token: params.defaultAdminAccessTokenProvider ?? (() => operatorLogin('cloudrun')?.googleToken?.(false) ?? getExistingAdminAccessToken()),
      planId: params.gcpSetupPlanId,
      ...(params.requireBrowserApproval && { requireBrowserApproval: true }),
    });
  }

  if (frontendAccess && (gcsAccess || memorystoreAccess || queueAccess || vertexAiAccess || workerAccess || budgetAccess || params.migrationAccess)) {
    return { success: false, error: 'Review the optional Google HTTPS frontend access separately.' };
  }
  if (budgetAccess && (gcsAccess || memorystoreAccess || queueAccess || vertexAiAccess || workerAccess || params.migrationAccess)) {
    return { success: false, error: 'Review project billing warning access as a separate setup operation.' };
  }
  if (vertexAiAccess && (gcsAccess || memorystoreAccess || queueAccess || workerAccess || budgetAccess || frontendAccess || params.migrationAccess)) {
    return { success: false, error: 'Review Vertex AI access as a separate setup operation.' };
  }
  if (recaptchaAccess && !resolved.runtimeServiceAccountEmail) {
    return { success: false, error: 'Set up a separate Cloud Run runtime identity before granting reCAPTCHA access.' };
  }
  if (vertexAiAccess && !resolved.runtimeServiceAccountEmail) {
    return { success: false, error: 'Vertex AI access requires a separate Cloud Run runtime identity so deployment credentials never receive model-calling permissions. Re-run GCP bootstrap first.' };
  }
  const member = `serviceAccount:${resolved.deployServiceAccountEmail}`;
  const runtimeMember = resolved.runtimeServiceAccountEmail
    ? `serviceAccount:${resolved.runtimeServiceAccountEmail}`
    : undefined;
  const gcsAddon = gcsAccess ? GCS_PREPARE_ADDONS[gcsAccess] : undefined;
  const memorystoreAddon = memorystoreAccess
    ? MEMORYSTORE_PREPARE_ADDONS[memorystoreAccess]
    : undefined;
  const queueAddon = queueAccess === 'lifecycle' ? QUEUE_PREPARE_ADDON : undefined;
  const vertexAiAddon = vertexAiAccess === 'user' ? VERTEX_AI_PREPARE_ADDON : undefined;
  const removalOnly = queueAccess === 'remove';
  const workerAddon = workerAccess === 'lifecycle'
    ? WORKER_WAKE_PREPARE_ADDON
    : workerAccess === 'queue'
      ? WORKER_QUEUE_PREPARE_ADDON
      : undefined;
  const basePreparation = !recaptchaAccess && !gcsAccess && !memorystoreAccess && !queueAccess && !vertexAiAccess && !workerAccess && !budgetAccess && !frontendAccess;
  // Every add-on is explicit and independently reviewable. A GCS or
  // Memorystore preparation must never broaden queue permissions, and vice
  // versa.
  const requiredApis = Array.from(new Set([
    ...(basePreparation ? profile.requiredApis : []),
    ...(queueAddon?.requiredApis ?? []),
    ...(vertexAiAddon?.requiredApis ?? []),
    ...(gcsAddon?.requiredApis ?? []),
    ...(memorystoreAddon?.requiredApis ?? []),
    ...(workerAddon?.requiredApis ?? []),
    ...(frontendAccess ? HTTPS_FRONTEND_ACCESS.requiredApis : []),
    ...(budgetAccess ? BUDGET_APIS : []),
  ]));
  const runtimeBaseRoles = new Set<string>(CLOUD_RUN_RUNTIME_BASE_ROLES);
  const runtimeServiceAccountAccessRoles = new Set<string>(
    CLOUD_RUN_RUNTIME_SERVICE_ACCOUNT_ACCESS_ROLES
  );
  const requiredRoles = Array.from(new Set([
    ...(basePreparation
      ? resolved.runtimeServiceAccountEmail
        ? profile.requiredRoles.filter((role) => (
            !runtimeBaseRoles.has(role) && !runtimeServiceAccountAccessRoles.has(role)
          ))
        : profile.requiredRoles
      : []),
    ...(basePreparation ? CLOUD_RUN_BUILD_IDENTITY_PROJECT_ROLES : []),
    ...(queueAddon?.requiredRoles ?? []),
    ...(gcsAddon?.requiredRoles ?? []),
    ...(memorystoreAddon?.requiredRoles ?? []),
    ...(workerAddon?.requiredRoles ?? []),
    ...(frontendAccess ? HTTPS_FRONTEND_ACCESS.requiredRoles : []),
    ...(budgetAccess ? [environmentBudgetRole(resolved.gcpProjectId)] : []),
  ]));
  const revokeRoles: string[] = Array.from(new Set<string>([
    ...(queueAccess === 'remove' ? QUEUE_PREPARE_ADDON.requiredRoles : []),
    ...(basePreparation && resolved.runtimeServiceAccountEmail
      ? CLOUD_RUN_RUNTIME_SERVICE_ACCOUNT_ACCESS_ROLES
      : []),
  ]));
  const runtimeGrantRoles = resolved.runtimeServiceAccountEmail
    ? Array.from(new Set([
      ...(basePreparation ? CLOUD_RUN_RUNTIME_BASE_ROLES : []),
      ...(queueAccess === 'lifecycle' ? CLOUD_RUN_RUNTIME_QUEUE_ROLES : []),
      ...(recaptchaAccess ? ['roles/recaptchaenterprise.agent'] : []),
      ...(vertexAiAccess === 'user' ? CLOUD_RUN_RUNTIME_VERTEX_AI_ROLES : []),
      ...(gcsAccess === 'lifecycle' ? CLOUD_RUN_RUNTIME_STORAGE_ROLES : []),
      ...(workerAccess === 'lifecycle' ? CLOUD_RUN_RUNTIME_WORKER_WAKE_ROLES : []),
    ]))
    : [];
  const runtimeRevokeRoles: string[] = resolved.runtimeServiceAccountEmail && queueAccess === 'remove'
    ? [...CLOUD_RUN_RUNTIME_QUEUE_ROLES]
    : [];
  const runtimeServiceAccountGrantRoles = basePreparation
    && resolved.runtimeServiceAccountEmail
    ? [...CLOUD_RUN_RUNTIME_SERVICE_ACCOUNT_ACCESS_ROLES]
    : [];
  const runtimeSelfGrantRoles: string[] = workerAccess === 'lifecycle' && resolved.runtimeServiceAccountEmail
    ? [...CLOUD_RUN_RUNTIME_WORKER_WAKE_SELF_ROLES]
    : [];
  const requiredAdminPermissions = Array.from(new Set([
    ...(budgetAccess ? ['iam.roles.create', 'iam.roles.get', 'iam.roles.update'] : []),
    ...(removalOnly || recaptchaAccess
      ? REQUIRED_ADMIN_PERMISSIONS.filter((permission) => permission !== 'serviceusage.services.enable')
      : REQUIRED_ADMIN_PERMISSIONS),
    ...(runtimeServiceAccountGrantRoles.length > 0 || runtimeSelfGrantRoles.length > 0 || basePreparation
      ? REQUIRED_SERVICE_ACCOUNT_POLICY_PERMISSIONS
      : []),
  ]));
  const requiredAdminRoles = Array.from(new Set([
    ...(budgetAccess ? ['roles/iam.roleAdmin'] : []),
    ...(removalOnly || recaptchaAccess
      ? REQUIRED_ADMIN_ROLES.filter((role) => role !== 'roles/serviceusage.serviceUsageAdmin')
      : REQUIRED_ADMIN_ROLES),
    ...(runtimeServiceAccountGrantRoles.length > 0 || runtimeSelfGrantRoles.length > 0 || basePreparation
      ? REQUIRED_SERVICE_ACCOUNT_POLICY_ROLES
      : []),
  ]));
  const plan: CloudPreparePlan = {
    projectName: project.name,
    provider: profile.provider,
    version: profile.version,
    gcpProjectId: resolved.gcpProjectId,
    region: params.region ?? 'us-central1',
    deployServiceAccountEmail: resolved.deployServiceAccountEmail,
    ...(resolved.runtimeServiceAccountEmail
      ? { runtimeServiceAccountEmail: resolved.runtimeServiceAccountEmail }
      : {}),
    enableApis: requiredApis,
    grantRoles: requiredRoles,
    revokeRoles,
    member,
    ...(runtimeMember ? { runtimeMember } : {}),
    runtimeGrantRoles,
    ...(runtimeGrantRoles.length > 0 ? { runtimeGrantScope: 'project' as const } : {}),
    runtimeRevokeRoles,
    runtimeServiceAccountGrantRoles,
    ...(runtimeSelfGrantRoles.length ? { runtimeSelfGrantRoles } : {}),
    ...(basePreparation ? {
      buildIdentityGrantRoles: [...CLOUD_RUN_BUILD_IDENTITY_SELF_ROLES],
      buildSourceBucket: { name: buildSourceBucketName(resolved.gcpProjectId), role: 'roles/storage.objectAdmin', expiresAfterDays: 14 },
    } : {}),
    ...(gcsAccess ? { gcsAccess } : {}),
    ...(memorystoreAccess ? { memorystoreAccess } : {}),
    ...(queueAccess ? { queueAccess } : {}),
    ...(vertexAiAccess ? { vertexAiAccess } : {}),
    ...(recaptchaAccess ? { recaptchaAccess } : {}),
    ...(workerAccess ? { workerAccess } : {}),
    ...(frontendAccess ? { frontendAccess } : {}),
    ...(budgetAccess ? { budgetAccess, budgetPermissions: BUDGET_PERMISSIONS } : {}),
  };

  if (confirm && !adminCredentialsJson && !adminAccessToken && adminAuth !== 'default') {
    return {
      success: false,
      error: 'confirm=true requires adminAuth="default", adminCredentialsJsonRef/adminCredentialsJson, or adminAccessTokenRef/adminAccessToken. The deploy service account cannot grant itself project IAM.',
      plan,
      requiredAdminPermissions: [
        ...requiredAdminPermissions,
      ],
    };
  }

  let workerAccessObservation: Awaited<ReturnType<GcpBootstrapClient['getWorkerAccess']>> | undefined;
  let savedReview: Awaited<ReturnType<typeof runGcpProjectSetup>> | undefined;
  try {
    if (getGcpRuntimeIsolation(project.id, resolved.gcpProjectId, resolved.deployServiceAccountEmail)) {
      return { success: false, error: 'The restricted app runtime cannot receive deployment permissions. Select the deployment service account for this project.' };
    }
    const token = adminAccessToken
      ?? (adminAuth === 'default' || (!confirm && !adminCredentialsJson)
        ? await (params.defaultAdminAccessTokenProvider ?? getDefaultAdminAccessToken)()
        : await getAccessTokenFromServiceAccount(parseAdminCredentials(adminCredentialsJson)));
    if (recaptchaAccess && resolved.runtimeServiceAccountEmail) {
      const email = resolved.runtimeServiceAccountEmail;
      const isolation = getGcpRuntimeIsolation(project.id, resolved.gcpProjectId, email);
      const previous = getCloudPreparation(project, profile.provider, params.environmentProjectId);
      const ids = [expectedOperator?.runtime.id, isolation?.runtimeUniqueId,
        previous?.runtimeServiceAccountEmail === email ? previous.runtimeServiceAccountUniqueId : undefined];
      if (ids.some(Boolean)) {
        const client = new GcpBootstrapClient({ accessToken: token, fetch, sleep: ms => new Promise(resolve => setTimeout(resolve, ms)) });
        const account = await client.getServiceAccount(resolved.gcpProjectId, email.split('@')[0]);
        if (!account || account.disabled || account.email !== email || ids.some(id => id && id !== account.uniqueId)) {
          return { success: false, error: 'Google did not confirm the saved runtime identity. Check the service account before granting reCAPTCHA access.' };
        }
      }
    }
    if (!confirm && workerAccess && workerAccess !== 'queue') {
      const client = new GcpBootstrapClient({ accessToken: token, fetch, sleep: ms => new Promise(resolve => setTimeout(resolve, ms)) });
      const isolation = resolved.runtimeServiceAccountEmail
        ? getGcpRuntimeIsolation(project.id, resolved.gcpProjectId, resolved.runtimeServiceAccountEmail) : undefined;
      const recorded = getCloudPreparation(project, profile.provider, params.environmentProjectId);
      const previousRuntimeId = recorded?.gcpProjectId === resolved.gcpProjectId &&
        recorded.runtimeServiceAccountEmail === resolved.runtimeServiceAccountEmail ? recorded.runtimeServiceAccountUniqueId : undefined;
      workerAccessObservation = await client.getWorkerAccess(resolved, {
        projectNumber: isolation?.projectNumber,
        deploymentId: operator?.deployment.id,
        deploymentClientId: resolved.deploymentClientId,
        runtimeIds: [isolation?.runtimeUniqueId, previousRuntimeId, operator?.runtime.id].filter((id): id is string => !!id),
      });
      if (workerAccess === 'check') return { success: true, mode: 'inspection', workerAccessObservation };
    }
    if (removalOnly && !getGcpProjectSetupContribution(project.id, resolved.gcpProjectId, 'prepare-queues')) return { success: false, error: 'These queue grants are not owned by the project setup state. Preview an explicit adoption before removing them; no infrastructure was changed.', plan };
    let configuration = buildGcpPreparationConfiguration(removalOnly ? { ...plan, enableApis: [...QUEUE_PREPARE_ADDON.requiredApis] } : plan);
    const contributionId = recaptchaAccess ? 'prepare-recaptcha-assessments'
      : gcsAccess ? `prepare-gcs-${gcsAccess}` : memorystoreAccess ? `prepare-memorystore-${memorystoreAccess}`
      : queueAccess ? 'prepare-queues' : vertexAiAccess ? 'prepare-vertex-ai' : workerAccess === 'queue' ? 'prepare-worker-queue' : workerAccess ? 'prepare-workers' : frontendAccess ? 'prepare-https-frontend' : budgetAccess ? 'prepare-budgets' : `prepare-base-${plan.region ?? 'us-central1'}`;
    const adoption = basePreparation ? await reviewGcpPreparationAdoption({ project: projectRepo.findById(project.id) ?? project,
      environmentProjectId: params.environmentProjectId, target: plan, token, contributionId, configuration }) : undefined;
    if (adoption) configuration = adoption.configuration;
    const setup = await runGcpProjectSetup({ projectId: project.id, projectName: project.name, gcpProjectId: resolved.gcpProjectId,
      auth: { env: { GOOGLE_OAUTH_ACCESS_TOKEN: token, GOOGLE_PROJECT: resolved.gcpProjectId }, redact: [token] },
      contribution: { id: contributionId, configuration }, confirm, reviewAfterVerification: true,
      ...(params.gcpSetupPlanId && { gcpSetupPlanId: params.gcpSetupPlanId }),
      ...(params.requireBrowserApproval && { requireBrowserApproval: true }),
      ...(adoption ? { allowImportAddresses: adoption.allowImportAddresses, existingResourceAddresses: adoption.existingResourceAddresses } : {}),
      ...(removalOnly ? { allowDestroyAddresses: [
        ...revokeRoles.map((role) => projectIamAddress(member, role)),
        ...(runtimeMember ? runtimeRevokeRoles.map((role) => projectIamAddress(runtimeMember, role)) : []),
      ] } : {}) });
    savedReview = setup;
    if (!setup.success) return { ...setup, plan, ...(workerAccessObservation && { workerAccessObservation }) };
    if (!confirm) return { ...setup, plan, ...(workerAccessObservation && { workerAccessObservation }), requiresConfirmation: true,
      message: 'Review these exact Google Cloud setup actions, then confirm the saved preview.' };
    const observed = await verifyPreparedInfrastructure(token, plan, project.id);
    const { enabledApis, runtimeServiceAccountIamResult, runtimeSelfIamResult, iamResult, runtimeIamResult } = observed;
    const updatedProject = projectRepo.updatePolicies(project.id, (currentProject) => {
      const previous = getCloudPreparation(currentProject, profile.provider, params.environmentProjectId);
      const preservesPrevious = previous?.version === profile.version
        && previous.gcpProjectId === resolved.gcpProjectId
        && previous.deployServiceAccountEmail === resolved.deployServiceAccountEmail;
      const preservesRuntime = preservesPrevious
        && previous?.runtimeServiceAccountEmail === resolved.runtimeServiceAccountEmail
        && (runtimeServiceAccountIamResult === undefined
          || previous?.runtimeServiceAccountUniqueId
            === runtimeServiceAccountIamResult.serviceAccountUniqueId);
      const recordedApis = Array.from(new Set([
        ...(preservesPrevious ? previous.requiredApis : []),
        ...requiredApis,
      ]));
      const recordedRoles = Array.from(new Set([
        ...(preservesPrevious ? previous.requiredRoles : []),
        ...requiredRoles,
      ])).filter((role) => !revokeRoles.includes(role));
      const recordedRuntimeRoles = Array.from(new Set([
        ...(preservesRuntime ? previous?.runtimeRequiredRoles ?? [] : []),
        ...runtimeGrantRoles,
      ])).filter((role) => !runtimeRevokeRoles.includes(role));
      const recordedRuntimeServiceAccountAccessRoles = Array.from(new Set([
        ...(preservesRuntime ? previous?.runtimeServiceAccountAccessRoles ?? [] : []),
        ...(runtimeServiceAccountIamResult?.updatedRoles ?? []),
        ...(runtimeServiceAccountIamResult?.existingRoles ?? []),
      ]));
      const runtimeServiceAccountUniqueId = runtimeServiceAccountIamResult?.serviceAccountUniqueId
        ?? (preservesRuntime ? previous?.runtimeServiceAccountUniqueId : undefined);
      if (removalOnly && !preservesPrevious) return currentProject.policies;
      return withCloudPreparationRecord(currentProject.policies, profile.provider, {
        provider: profile.provider,
        version: profile.version,
        preparedAt: new Date().toISOString(),
        gcpProjectId: resolved.gcpProjectId,
        deployServiceAccountEmail: resolved.deployServiceAccountEmail,
        ...(resolved.runtimeServiceAccountEmail
          ? { runtimeServiceAccountEmail: resolved.runtimeServiceAccountEmail }
          : {}),
        artifactRepositoryRegions: [...new Set([...(preservesPrevious ? previous.artifactRepositoryRegions ?? [] : []), ...(basePreparation ? [plan.region ?? 'us-central1'] : [])])],
        requiredApis: recordedApis,
        requiredRoles: recordedRoles,
        ...(resolved.runtimeServiceAccountEmail
          ? {
              runtimeRequiredRoles: recordedRuntimeRoles,
              ...(runtimeServiceAccountUniqueId
                ? { runtimeServiceAccountUniqueId }
                : {}),
              runtimeServiceAccountAccessRoles: recordedRuntimeServiceAccountAccessRoles,
              runtimeSelfRoles: Array.from(new Set([
                ...(preservesRuntime ? previous?.runtimeSelfRoles ?? [] : []),
                ...(runtimeSelfIamResult?.updatedRoles ?? []),
                ...(runtimeSelfIamResult?.existingRoles ?? []),
              ])),
            }
          : {}),
      }, params.environmentProjectId);
    });

    auditRepo.create({
      action: 'cloud.prepare.succeeded',
      resourceType: 'project',
      resourceId: project.id,
      details: cloudPrepareAuditDetails({
        plan,
        authenticationSource: adminCredentialSource ?? inferAdminCredentialSource(params),
      }),
    });

    return {
      success: true,
      ...(savedReview.finishReview?.('applied') === false && { reviewStatusWarning: 'The saved review could not record the verified setup outcome.' }),
      message: recaptchaAccess ? 'Google confirmed assessment access for the app identity. No form was tested.' : removalOnly
        ? 'Cloud access cleanup completed.'
        : 'Cloud prepared for Hypervibe deploys.',
      planId: setup.planId,
      htmlPath: setup.htmlPath,
      project: project.name,
      provider: profile.provider,
      version: profile.version,
      gcpProjectId: resolved.gcpProjectId,
      deployServiceAccountEmail: resolved.deployServiceAccountEmail,
      ...(resolved.runtimeServiceAccountEmail
        ? { runtimeServiceAccountEmail: resolved.runtimeServiceAccountEmail }
        : {}),
      enabledApis,
      grantedRoles: iamResult.updatedRoles,
      existingRoles: iamResult.existingRoles,
      ...(runtimeServiceAccountIamResult ? {
        runtimeServiceAccountUniqueId:
          runtimeServiceAccountIamResult.serviceAccountUniqueId,
        grantedRuntimeServiceAccountRoles: runtimeServiceAccountIamResult.updatedRoles,
        existingRuntimeServiceAccountRoles: runtimeServiceAccountIamResult.existingRoles,
      } : {}),
      ...(runtimeIamResult ? {
        grantedRuntimeRoles: runtimeIamResult.updatedRoles,
        existingRuntimeRoles: runtimeIamResult.existingRoles,
      } : {}),
      ...(revokeRoles.length > 0 ? {
        revokedRoles: iamResult.removedRoles,
        alreadyAbsentRoles: iamResult.absentRoles,
        ...(runtimeIamResult ? {
          revokedRuntimeRoles: runtimeIamResult.removedRoles,
          alreadyAbsentRuntimeRoles: runtimeIamResult.absentRoles,
        } : {}),
      } : {}),
      preparation: params.environmentProjectId !== undefined
        ? { [profile.provider]: getCloudPreparation(updatedProject, profile.provider, params.environmentProjectId) }
        : updatedProject.policies.cloudPreparation,
      nextSteps: recaptchaAccess
        ? ['Keep the current keys until the app uses the assessments API and a real form check succeeds.']
        : params.environmentProjectId !== undefined
        ? [`Continue deployment for ${params.environmentName ?? 'the selected environment'} in Google Cloud project ${params.environmentProjectId}.`]
        : [
          'hv_connections provider="cloudrun" action="verify"',
          'hv_connections provider="cloudsql" action="verify"',
          ...(gcsAccess ? ['hv_inspect provider="gcs" resource="storage"'] : []),
          ...(memorystoreAccess ? ['hv_inspect provider="memorystore" resource="cache" region="<region>"'] : []),
          'hv_plan, then hv_apply',
        ],
    };
  } catch (error) {
    if (isSignInWaitingError(error)) throw error;
    if (workerAccess === 'check') {
      return {
        success: false, mode: 'inspection',
        error: 'Hypervibe could not authenticate or resolve the selected worker connection.',
        requiredReadPermissions: ['resourcemanager.projects.get', 'resourcemanager.projects.getIamPolicy',
          'serviceusage.services.get', 'iam.serviceAccounts.get', 'iam.serviceAccounts.getIamPolicy'],
        nextStep: hasSelectedGoogleCredentials()
          ? 'Check that the account selected by GOOGLE_APPLICATION_CREDENTIALS can read the project and service accounts, then retry the worker access check.'
          : 'Use a Google identity that can read the selected project and service accounts. For local sign-in, run "gcloud auth application-default login" or set GOOGLE_APPLICATION_CREDENTIALS to an authorized credential file, then retry the same worker access check.',
      };
    }
    const reviewRecorded = savedReview?.finishReview?.('failed');
    const failureCategory = classifyPrepareError(error, adminAuth);
    auditRepo.create({
      action: 'cloud.prepare.failed',
      resourceType: 'project',
      resourceId: project.id,
      details: cloudPrepareAuditDetails({
        plan,
        authenticationSource: adminCredentialSource ?? inferAdminCredentialSource(params),
        failureCategory,
      }),
    });
    return {
      success: false,
      ...(savedReview?.planId && { planId: savedReview.planId, htmlPath: savedReview.htmlPath }),
      ...(reviewRecorded === false && { reviewStatusWarning: 'The saved review could not record the setup failure.' }),
      error: describePrepareError(error, {
        adminAuth,
        gcpProjectId: resolved.gcpProjectId,
        deployServiceAccountEmail: resolved.deployServiceAccountEmail,
      }),
      plan,
      requiredAdminPermissions,
      adminCredentialSetup: cloudPrepareAdminCredentialSetup({
        projectName: project.name,
        provider: profile.provider,
        gcpProjectId: resolved.gcpProjectId,
        environmentProjectId: params.environmentProjectId,
        environmentName: params.environmentName,
        region: params.region,
        gcsAccess,
        memorystoreAccess,
        queueAccess,
        vertexAiAccess, recaptchaAccess,
        workerAccess, budgetAccess, frontendAccess,
        requiredAdminPermissions,
        requiredAdminRoles,
        runtimeServiceAccountEmail: resolved.runtimeServiceAccountEmail,
      }),
    };
  }
}

function adminAuth() {
  return new GoogleAuth({ scopes: [GCP_CLOUD_PLATFORM_SCOPE] });
}

async function getExistingAdminAccessToken(auth = adminAuth()): Promise<string> {
  const client = await auth.getClient();
  const result = await client.getAccessToken();
  const token = typeof result === 'string' ? result : result.token;
  if (!token) throw new Error('Google Application Default Credentials did not supply an access token.');
  return token;
}

function isExpiredGoogleAdcError(error: unknown): boolean {
  const parts: string[] = [];
  if (error instanceof Error) parts.push(error.message);
  else if (typeof error === 'string') parts.push(error);
  const record = error && typeof error === 'object' ? error as Record<string, unknown> : undefined;
  const response = record?.response && typeof record.response === 'object'
    ? record.response as Record<string, unknown>
    : undefined;
  if (response?.data !== undefined) {
    try { parts.push(JSON.stringify(response.data)); } catch { /* ignore */ }
  }
  const text = parts.join(' ');
  if (/invalid jwt|service account/i.test(text)) return false;
  return /reauthentication required|rapt_required|invalid_scope|token has been expired or revoked|gcloud auth application-default login|\binvalid_grant\b/i.test(text);
}

/** Ordinary GCP setup offers browser sign-in when existing credentials are unavailable. */
export async function getDefaultAdminAccessToken(): Promise<string> {
  const login = operatorLogin('cloudrun');
  if (login?.googleToken) return login.googleToken(true);
  const auth = adminAuth();
  try {
    return await getExistingAdminAccessToken(auth);
  } catch (error) {
    // Only a known human login can be renewed. An explicitly selected file must name the person.
    if (login?.renewGoogleUser && auth.jsonContent?.type === 'authorized_user' && isExpiredGoogleAdcError(error)) {
      const account = 'account' in auth.jsonContent && typeof auth.jsonContent.account === 'string' ? auth.jsonContent.account.trim() : '';
      if (account || !hasSelectedGoogleCredentials()) return login.renewGoogleUser(account || undefined);
    }
    if (hasSelectedGoogleCredentials()) {
      throw new Error(`Hypervibe could not use this session’s Google credentials. ${SELECTED_GOOGLE_LOGIN}`);
    }
    const oauthClient = configuredGoogleOAuthClient();
    if (!oauthClient) {
      if (isExpiredGoogleAdcError(error)) {
        throw new Error('Your Google Cloud login session expired or requires reauthentication. Run `gcloud auth application-default login` in your terminal, then retry.');
      }
      throw new Error('Google sign-in is not available: no local Google login was found and this Hypervibe build has no Google sign-in client configured.');
    }
    const blocked = signInNeeded('cloudrun');
    if (blocked) throw new Error(blocked);
    if (login?.signInGoogle) return login.signInGoogle();
    return signInWithGoogle({ client: oauthClient, ...(login ? { context: { project: login.project, ...(login.repository ? { repository: login.repository } : {}) } } : {}) });
  }
}

function resolveGcpBootstrapTarget(params: {
  project: Project;
  gcpProjectId?: string;
  environmentProjectId?: string;
  allowRepositoryDefault?: boolean;
  workerOperator?: GoogleProjectOperator;
  workerAccess?: WorkerPrepareAccess;
  deployServiceAccountEmail?: string;
  runtimeServiceAccountEmail?: string;
}): { success: true; gcpProjectId: string; deployServiceAccountEmail: string; deploymentClientId?: string; runtimeServiceAccountEmail?: string } | { success: false; error: string } {
  const { environmentProjectId } = params;
  if (environmentProjectId !== undefined && !GCP_PROJECT_ID_PATTERN.test(environmentProjectId)) {
    return { success: false, error: 'Select a valid GCP project ID for this environment before preparing it.' };
  }
  if (environmentProjectId !== undefined && params.gcpProjectId !== undefined && params.gcpProjectId !== environmentProjectId) {
    return { success: false, error: 'The requested GCP project differs from the project selected for this environment.' };
  }
  const workerRepository = params.workerAccess === 'check' && environmentProjectId === undefined && parseGitHubRepoFromRemote(params.project.gitRemoteUrl);
  const repositoryKey = workerRepository ? connectionRepo.findByProviderAndScope('cloudrun', workerRepository) : undefined;
  const cloudRunConnection = params.workerOperator ? undefined : environmentProjectId === undefined
    ? repositoryKey ?? connectionRepo.findBestMatchFromHints('cloudrun', getProjectScopeHints(params.project))
    : findPinnedGcpConnection(connectionRepo, getSecretStore(), ['cloudrun'], params.project.gitRemoteUrl, environmentProjectId, params.allowRepositoryDefault);
  if (environmentProjectId !== undefined && cloudRunConnection && cloudRunConnection.status !== 'verified') {
    return { success: false, error: 'Verify the Cloud Run connection for the selected environment project before preparing it.' };
  }
  type ConnectionCredentials = ServiceAccountCredentials & { projectId?: string; credentials?: string; runtimeServiceAccountEmail?: string };
  let cloudRunCreds: ConnectionCredentials | undefined;
  if (cloudRunConnection) {
    try {
      cloudRunCreds = getSecretStore().decryptObject<ConnectionCredentials>(cloudRunConnection.credentialsEncrypted);
    } catch {
      return { success: false, error: 'The Cloud Run connection for this project could not be read.' };
    }
  }
  const nestedServiceAccount = parseOptionalServiceAccountJson(cloudRunCreds?.credentials);
  if (environmentProjectId !== undefined && cloudRunCreds) {
    const projectIds = [cloudRunCreds.projectId, cloudRunCreds.project_id, nestedServiceAccount?.project_id].filter((id) => id !== undefined);
    if (!projectIds.length || projectIds.some((id) => id !== environmentProjectId)
      || (cloudRunCreds.credentials !== undefined && !nestedServiceAccount)) {
      return { success: false, error: 'The Cloud Run connection must identify the exact GCP project selected for this environment.' };
    }
  }
  const gcpProjectId = environmentProjectId ?? params.gcpProjectId ?? cloudRunCreds?.projectId ?? cloudRunCreds?.project_id;
  const deployCredentials = nestedServiceAccount?.client_email ? nestedServiceAccount : cloudRunCreds;
  const deployServiceAccountEmail = params.deployServiceAccountEmail ?? deployCredentials?.client_email;
  const runtimeServiceAccountEmail = params.runtimeServiceAccountEmail
    ?? cloudRunCreds?.runtimeServiceAccountEmail;

  if (!gcpProjectId) {
    return {
      success: false,
      error: 'Could not resolve GCP project ID. Pass gcpProjectId or create a cloudrun connection first.',
    };
  }
  if (!deployServiceAccountEmail) {
    return {
      success: false,
      error: 'Could not resolve deploy service account email. Pass deployServiceAccountEmail or create a cloudrun connection first.',
    };
  }
  const escapedProjectId = gcpProjectId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const identityPattern = new RegExp(
    `^[a-z][a-z0-9-]{4,28}[a-z0-9]@${escapedProjectId}\\.iam\\.gserviceaccount\\.com$`
  );
  if (!identityPattern.test(deployServiceAccountEmail)) {
    return {
      success: false,
      error: 'Deploy service account must be an exact identity in the selected GCP project.',
    };
  }
  if (runtimeServiceAccountEmail) {
    if (!identityPattern.test(runtimeServiceAccountEmail)
      || runtimeServiceAccountEmail === deployServiceAccountEmail) {
      return {
        success: false,
        error: 'Runtime service account must be a distinct exact identity in the selected GCP project.',
      };
    }
  }
  return {
    success: true,
    gcpProjectId,
    deployServiceAccountEmail,
    ...(runtimeServiceAccountEmail ? { runtimeServiceAccountEmail } : {}),
    ...(deployCredentials?.client_email === deployServiceAccountEmail && { deploymentClientId: deployCredentials.client_id }),
  };
}

function describePrepareError(error: unknown, context: {
  adminAuth?: 'default';
  gcpProjectId: string;
  deployServiceAccountEmail: string;
}): string {
  const message = error instanceof Error ? error.message : String(error);
  if (context.adminAuth === 'default' && !hasSelectedGoogleCredentials() && isMissingDefaultCredentialsError(message)) {
    return `Google Application Default Credentials are not configured for Hypervibe. The stored deploy connection authenticates as ${context.deployServiceAccountEmail}, but that service account cannot grant itself new project IAM roles. Run "gcloud auth application-default login" with a Google user that can administer project ${context.gcpProjectId}, then preview preparation again before confirming.`;
  }
  if (/service ?usage|service enablement|services\.enable|enable .*api/i.test(message)) {
    return `${message}. Use different admin credentials with permission to enable GCP services/APIs.`;
  }
  if (/runtime service account IAM policy/i.test(message)) {
    return `${message}. Use an admin identity that can update access on the exact runtime service account.`;
  }
  if (/setIamPolicy|set iam policy|resourcemanager\.projects\.(?:getIamPolicy|setIamPolicy)|project IAM policy/i.test(message)) {
    return `${message}. Use different admin credentials with permission to update project IAM.`;
  }
  if (/permission/i.test(message)) {
    return `${message}. Use an admin identity with the project-scoped permissions listed in adminCredentialSetup.`;
  }
  return message;
}

export function isMissingDefaultCredentialsError(message: string): boolean {
  return /could not load (?:the )?default credentials|default credentials.*(?:not found|unavailable)|application default credentials did not return an access token/i.test(message);
}

function classifyPrepareError(error: unknown, adminAuth?: 'default'): string {
  const message = error instanceof Error ? error.message : String(error);
  if (adminAuth === 'default' && isMissingDefaultCredentialsError(message)) {
    return 'missing_application_default_credentials';
  }
  if (/runtime service account IAM policy/i.test(message)) {
    return 'runtime_service_account_iam_failed';
  }
  if (/setIamPolicy|set iam policy|resourcemanager\.projects\.(?:getIamPolicy|setIamPolicy)|project IAM policy/i.test(message)) {
    return 'project_iam_failed';
  }
  if (/service ?usage|service enablement|services\.enable|enable .*api/i.test(message)) {
    return 'service_enablement_failed';
  }
  return 'provider_error';
}

function inferAdminCredentialSource(params: {
  adminCredentialsJson?: string;
  adminAccessToken?: string;
  adminAuth?: 'default';
}): string {
  if (params.adminAuth === 'default') return 'application-default';
  if (params.adminCredentialsJson) return 'service-account';
  if (params.adminAccessToken) return 'access-token';
  return 'none';
}

function cloudPrepareAuditDetails(params: {
  plan: CloudPreparePlan;
  authenticationSource: string;
  failureCategory?: string;
}): Record<string, unknown> {
  return {
    provider: params.plan.provider,
    version: params.plan.version,
    gcpProjectId: params.plan.gcpProjectId,
    deployServiceAccountEmail: params.plan.deployServiceAccountEmail,
    ...(params.plan.runtimeServiceAccountEmail
      ? { runtimeServiceAccountEmail: params.plan.runtimeServiceAccountEmail }
      : {}),
    ...(params.plan.gcsAccess ? { gcsAccess: params.plan.gcsAccess } : {}),
    ...(params.plan.memorystoreAccess ? { memorystoreAccess: params.plan.memorystoreAccess } : {}),
    ...(params.plan.queueAccess ? { queueAccess: params.plan.queueAccess } : {}),
    ...(params.plan.recaptchaAccess ? { recaptchaAccess: params.plan.recaptchaAccess } : {}),
    ...(params.plan.vertexAiAccess ? { vertexAiAccess: params.plan.vertexAiAccess } : {}),
    ...(params.plan.budgetAccess ? { budgetAccess: true } : {}),
    ...(params.plan.frontendAccess ? { frontendAccess: params.plan.frontendAccess } : {}),
    ...(params.plan.workerAccess ? { workerAccess: params.plan.workerAccess } : {}),
    authenticationSource: params.authenticationSource,
    ...(params.failureCategory ? { failureCategory: params.failureCategory } : {}),
  };
}

function cloudPrepareAdminCredentialSetup(params: {
  projectName: string;
  environmentProjectId?: string;
  environmentName?: string;
  region?: string;
  provider: string;
  gcpProjectId: string;
  gcsAccess?: GcsPrepareAccess;
  memorystoreAccess?: MemorystorePrepareAccess;
  queueAccess?: QueuePrepareAccess;
  vertexAiAccess?: VertexAiPrepareAccess;
  recaptchaAccess?: 'assessments';
  workerAccess?: WorkerPrepareAccess;
  frontendAccess?: 'lifecycle';
  budgetAccess?: true;
  requiredAdminPermissions: string[];
  requiredAdminRoles: string[];
  runtimeServiceAccountEmail?: string;
}): Record<string, unknown> {
  const selected = hasSelectedGoogleCredentials();
  const retryCall = {
    project: params.projectName,
    provider: params.provider,
    action: 'prepare',
    ...(params.environmentName ? { environment: params.environmentName } : {}),
    ...(params.environmentProjectId ? { gcpProjectId: params.environmentProjectId } : {}),
    ...(params.region ? { region: params.region } : {}),
    ...(params.gcsAccess ? { gcsAccess: params.gcsAccess } : {}),
    ...(params.memorystoreAccess ? { memorystoreAccess: params.memorystoreAccess } : {}),
    ...(params.queueAccess ? { queueAccess: params.queueAccess } : {}),
    ...(params.recaptchaAccess ? { recaptchaAccess: params.recaptchaAccess } : {}),
    ...(params.vertexAiAccess ? { vertexAiAccess: params.vertexAiAccess } : {}),
    ...(params.budgetAccess ? { budgetAccess: true } : {}),
    ...(params.frontendAccess ? { frontendAccess: params.frontendAccess } : {}),
    ...(params.workerAccess ? { workerAccess: params.workerAccess } : {}),
  };
  const credentialExample = ['hv_connections', ...Object.entries(retryCall)
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)].join(' ');
  return {
    credentialType: 'Google user Application Default Credentials (ADC)',
    recommendedSetupUrl: GCP_ADC_SETUP_URL,
    setupUrls: [{
      label: 'Set up ADC for a local development environment',
      url: GCP_ADC_SETUP_URL,
    }, {
      label: 'Install the Google Cloud CLI',
      url: GCP_CLOUD_CLI_INSTALL_URL,
    }],
    gcloudCli: {
      requiredWhen: 'gcloud is not installed or not available on PATH',
      officialInstallUrl: GCP_CLOUD_CLI_INSTALL_URL,
      recommendedInstallation: 'Use Google\'s official platform installer or archive from officialInstallUrl.',
    },
    commands: selected ? [] : ['gcloud auth application-default login'],
    ...(!selected && { optionalQuotaProjectCommand: `gcloud auth application-default set-quota-project ${params.gcpProjectId}` }),
    requiredOAuthScopes: [GCP_CLOUD_PLATFORM_SCOPE],
    requiredPermissions: params.requiredAdminPermissions,
    requiredRoles: params.requiredAdminRoles,
    resourceScope: `projects/${params.gcpProjectId}`,
    ...(params.runtimeServiceAccountEmail ? {
      serviceAccountResourceScope:
        `projects/${params.gcpProjectId}/serviceAccounts/${params.runtimeServiceAccountEmail}`,
    } : {}),
    caveats: [
      'Application Default Credentials are separate from the account selected by gcloud auth login.',
      ...(params.runtimeServiceAccountEmail
        ? ['Grant roles/iam.serviceAccountAdmin only on serviceAccountResourceScope; it is not needed project-wide.']
        : []),
      ...(selected ? [SELECTED_GOOGLE_LOGIN] : [
        'Set the ADC quota project only if Google reports a missing or incorrect quota project.',
        'The local ADC file contains a refresh token; keep it private and revoke it with gcloud auth application-default revoke when it is no longer needed.',
      ]),
      'Preview preparation again and review the requested changes before confirming. Hypervibe does not copy this login into deployed workloads or store its token.',
    ],
    ...(params.environmentProjectId && !params.environmentName
      ? { retry: 'Retry preparation for the same environment, GCP project and region after authorizing Google access.' }
      : { credentialExample, retryCall }),
  };
}

function parseOptionalServiceAccountJson(value?: string): ServiceAccountCredentials | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value) as ServiceAccountCredentials;
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function parseAdminCredentials(adminCredentialsJson?: string): ServiceAccountCredentials {
  if (!adminCredentialsJson) {
    throw new Error('adminCredentialsJson is required when adminAccessToken is not provided');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(adminCredentialsJson);
  } catch {
    throw new Error('adminCredentialsJson must be valid service account JSON');
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('adminCredentialsJson must be a service account JSON object');
  }
  const creds = parsed as ServiceAccountCredentials;
  if (!creds.client_email || !creds.private_key) {
    throw new Error('adminCredentialsJson must include client_email and private_key');
  }
  return creds;
}

/** Private bucket for local-repository build archives; never public, uploads expire. */
export function buildSourceBucketName(gcpProjectId: string): string {
  return `${gcpProjectId}-hv-build-source`;
}

/** Bootstrap already applied this entire base configuration (plus any spec-declared add-ons) in its saved plan. */
export async function verifyAndRecordBootstrapPreparation(
  project: Project,
  token: string,
  projectId: string,
  deployEmail: string,
  runtimeEmail: string,
  region = 'us-central1',
  environmentProjectId?: string,
  addons: readonly GcpBootstrapAddon[] = []
): Promise<void> {
  if (environmentProjectId !== undefined && environmentProjectId !== projectId) {
    throw new Error('Bootstrap verified a different GCP project from the project selected for this environment.');
  }
  const input = defaultGcpPreparationInput(projectId, deployEmail, runtimeEmail);
  for (const addon of addons) {
    input.enableApis.push(...addon.apis);
    input.grantRoles.push(...addon.deployRoles);
    input.runtimeGrantRoles.push(...addon.runtimeRoles);
    if (addon.runtimeSelfRoles.length) {
      input.runtimeSelfGrantRoles = [...(input.runtimeSelfGrantRoles ?? []), ...addon.runtimeSelfRoles];
    }
    if (addon.budgetAccess) {
      input.budgetAccess = true;
      input.grantRoles.push(environmentBudgetRole(projectId));
    }
  }
  input.enableApis = [...new Set(input.enableApis)];
  input.grantRoles = [...new Set(input.grantRoles)];
  input.runtimeGrantRoles = [...new Set(input.runtimeGrantRoles)];
  if (input.runtimeSelfGrantRoles) {
    input.runtimeSelfGrantRoles = [...new Set(input.runtimeSelfGrantRoles)];
  }
  const profile = getCloudPrepareProfile('cloudrun')!;
  const plan: CloudPreparePlan = { ...input, region, projectName: project.name, provider: 'cloudrun', version: profile.version,
    member: `serviceAccount:${deployEmail}`, runtimeMember: `serviceAccount:${runtimeEmail}`, revokeRoles: [], runtimeRevokeRoles: [] };
  const observed = await verifyPreparedInfrastructure(token, plan, project.id);
  projectRepo.updatePolicies(project.id, (currentProject) => {
    const previous = getCloudPreparation(currentProject, 'cloudrun', environmentProjectId);
    const sameTarget = previous?.gcpProjectId === projectId && previous.deployServiceAccountEmail === deployEmail && previous.runtimeServiceAccountEmail === runtimeEmail;
    const runtimeSelfRoles = [...new Set([
      ...(sameTarget ? previous.runtimeSelfRoles ?? [] : []),
      ...(input.runtimeSelfGrantRoles ?? []),
    ])];
    return withCloudPreparationRecord(currentProject.policies, 'cloudrun', {
      provider: 'cloudrun', version: profile.version, preparedAt: new Date().toISOString(), gcpProjectId: projectId,
      deployServiceAccountEmail: deployEmail, runtimeServiceAccountEmail: runtimeEmail,
      runtimeServiceAccountUniqueId: observed.runtimeServiceAccountIamResult?.serviceAccountUniqueId,
      requiredApis: [...new Set([...(sameTarget ? previous.requiredApis : []), ...input.enableApis])],
      requiredRoles: [...new Set([...(sameTarget ? previous.requiredRoles : []), ...input.grantRoles])],
      runtimeRequiredRoles: [...new Set([...(sameTarget ? previous.runtimeRequiredRoles ?? [] : []), ...input.runtimeGrantRoles])],
      artifactRepositoryRegions: [...new Set([...(sameTarget ? previous.artifactRepositoryRegions ?? [] : []), region])],
      runtimeServiceAccountAccessRoles: input.runtimeServiceAccountGrantRoles,
      ...(runtimeSelfRoles.length > 0 ? { runtimeSelfRoles } : {}),
    }, environmentProjectId);
  });
}

/** Read-only confirmation of the exact policy and identities after engine apply. */
async function verifyPreparedInfrastructure(token: string, plan: CloudPreparePlan, localProjectId: string) {
  const isolation = plan.runtimeServiceAccountEmail
    ? getGcpRuntimeIsolation(localProjectId, plan.gcpProjectId, plan.runtimeServiceAccountEmail) : undefined;
  const client = new GcpBootstrapClient({ accessToken: token, fetch,
    sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)) });
  const enabledApis = [];
  for (const service of plan.enableApis) {
    if (await client.getServiceState(plan.gcpProjectId, service) !== 'ENABLED') throw new Error(`Google API ${service} did not converge after OpenTofu apply.`);
    enabledApis.push({ service, status: 'enabled' });
  }
  const policy = await getProjectIamPolicy(token, plan.gcpProjectId);
  const restricted = verifiedGcpRuntimeStorageRoles(policy, localProjectId, plan.gcpProjectId, plan.runtimeServiceAccountEmail, isolation);
  // Secrets limited to named services narrow the same grant with their own reviewed condition.
  if (verifySecretScopeRestriction(policy, getGcpProjectSetupContribution(localProjectId, plan.gcpProjectId, GCP_SECRET_SCOPE_CONTRIBUTION), plan.runtimeMember)) {
    restricted.add(SECRET_ACCESSOR_ROLE);
  }
  if (isolation) {
    const account = await client.getServiceAccount(plan.gcpProjectId, isolation.runtimeEmail.split('@')[0]!);
    const project = await client.getProject(plan.gcpProjectId);
    if (project?.name !== 'projects/' + isolation.projectNumber || account?.email !== isolation.runtimeEmail
      || account.uniqueId !== isolation.runtimeUniqueId || account.disabled) {
      throw new Error('The project or app identity no longer matches the saved migration access restriction.');
    }
  }
  const verifyRoles = (member: string, roles: string[]) => {
    for (const role of roles) if (!(member === plan.runtimeMember && restricted.has(role))
      && !(policy.bindings ?? []).some((binding) => binding.role === role && !binding.condition && binding.members?.includes(member))) {
      throw new Error(`Google project access ${role} did not converge after OpenTofu apply.`);
    }
    return { updatedRoles: roles, existingRoles: [] as string[], removedRoles: [] as string[], absentRoles: [] as string[] };
  };
  const iamResult = verifyRoles(plan.member, plan.grantRoles);
  const runtimeIamResult = plan.runtimeMember ? verifyRoles(plan.runtimeMember, plan.runtimeGrantRoles) : undefined;
  for (const [member, roles] of [[plan.member, plan.revokeRoles], [plan.runtimeMember, plan.runtimeRevokeRoles]] as const) {
    for (const role of roles) if (member && (policy.bindings ?? []).some((binding) => binding.role === role && !binding.condition && binding.members?.includes(member))) {
      throw new Error(`Google project access ${role} remains present; preparation has not converged.`);
    }
  }
  const verifyAccount = async (email: string, member: string, roles: string[]) => {
    const account = await client.getServiceAccount(plan.gcpProjectId, email.split('@')[0]!);
    if (!account || account.email !== email || account.disabled) throw new Error('Google service account identity could not be verified after OpenTofu apply.');
    const iam = await client.getServiceAccountIamPolicy(plan.gcpProjectId, account.uniqueId);
    for (const role of roles) if (!iam.bindings.some((binding) => binding.role === role && !binding.condition && binding.members.includes(member))) {
      throw new Error(`Google service account access ${role} did not converge after OpenTofu apply.`);
    }
    return { serviceAccountUniqueId: account.uniqueId, updatedRoles: roles, existingRoles: [] as string[] };
  };
  const runtimeServiceAccountIamResult = plan.runtimeServiceAccountEmail && plan.runtimeServiceAccountGrantRoles.length
    ? await verifyAccount(plan.runtimeServiceAccountEmail, plan.member, plan.runtimeServiceAccountGrantRoles) : undefined;
  const runtimeSelfIamResult = plan.runtimeServiceAccountEmail && plan.runtimeMember && plan.runtimeSelfGrantRoles?.length
    ? await verifyAccount(plan.runtimeServiceAccountEmail, plan.runtimeMember, plan.runtimeSelfGrantRoles) : undefined;
  if (plan.buildIdentityGrantRoles?.length) await verifyAccount(plan.deployServiceAccountEmail, plan.member, plan.buildIdentityGrantRoles);
  if (plan.buildSourceBucket) {
    const headers = { Authorization: `Bearer ${token}` };
    const project = await client.getProject(plan.gcpProjectId);
    if (!project) throw new Error('Google project identity is unavailable while verifying build resources.');
    const bucketName = plan.buildSourceBucket.name;
    const bucketResponse = await fetch(`https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucketName)}`, { headers });
    if (!bucketResponse.ok) throw new Error(`Build source bucket verification failed (HTTP ${bucketResponse.status}).`);
    const bucket = await bucketResponse.json() as { name?: string; projectNumber?: string; timeCreated?: string; iamConfiguration?: { uniformBucketLevelAccess?: { enabled?: boolean }; publicAccessPrevention?: string } };
    if (bucket.name !== bucketName || String(bucket.projectNumber) !== project.name.replace('projects/', '')
      || (isolation && (bucket.name !== isolation.bucket || bucket.timeCreated !== isolation.bucketTimeCreated))
      || bucket.iamConfiguration?.uniformBucketLevelAccess?.enabled !== true || bucket.iamConfiguration.publicAccessPrevention !== 'enforced') {
      throw new Error('The build source bucket identity or private access configuration did not converge.');
    }
    const repository = `projects/${plan.gcpProjectId}/locations/${plan.region ?? 'us-central1'}/repositories/hypervibe`;
    const registryResponse = await fetch(`https://artifactregistry.googleapis.com/v1/${repository}`, { headers });
    if (!registryResponse.ok) throw new Error(`Image repository verification failed (HTTP ${registryResponse.status}).`);
    const registry = await registryResponse.json() as { name?: string; format?: string };
    if (registry.name !== repository || registry.format !== 'DOCKER') throw new Error('The image repository identity or format did not converge.');
  }
  return { enabledApis, iamResult, runtimeIamResult, runtimeServiceAccountIamResult, runtimeSelfIamResult };
}

/**
 * Whether the shared runtime identity's Secret Accessor grant is the reviewed conditional one instead of the
 * plain grant base setup expects. Throws when the saved setup is unreadable or the live policy differs from it.
 */
export function verifySecretScopeRestriction(policy: IamPolicy, scopeSetup: Parameters<typeof readSecretScopeInput>[0] | undefined, runtimeMember: string | undefined): boolean {
  if (!scopeSetup) return false;
  const scope = readSecretScopeInput(scopeSetup);
  if (!scope) throw new Error('The saved service identity setup does not match what Hypervibe builds.');
  if (!scope.runtimeExcludedSecretIds.length || runtimeMember !== `serviceAccount:${scope.runtimeServiceAccountEmail}`) return false;
  const problems = secretScopePolicyProblems(policy, { ...scope, identities: [] });
  if (problems.length) throw new Error(`The app's Secret Manager restriction does not match the saved project setup. ${problems.join(' ')}`);
  return true;
}

async function getProjectIamPolicy(token: string, projectId: string): Promise<IamPolicy> {
  const response = await fetch(`https://cloudresourcemanager.googleapis.com/v1/projects/${projectId}:getIamPolicy`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ options: { requestedPolicyVersion: 3 } }),
  });
  if (!response.ok) throw new Error(`Google project IAM lookup failed (HTTP ${response.status}).`);
  return await response.json() as IamPolicy;
}

async function getAccessTokenFromServiceAccount(credentials: ServiceAccountCredentials): Promise<string> {
  if (!credentials.client_email || !credentials.private_key) {
    throw new Error('Admin service account credentials must include client_email and private_key');
  }

  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const payload = {
    iss: credentials.client_email,
    sub: credentials.client_email,
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
    scope: 'https://www.googleapis.com/auth/cloud-platform',
  };

  const jwt = await createJwt(header, payload, credentials.private_key);
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Admin token exchange failed: ${response.status} ${text}`);
  }

  const data = await response.json() as { access_token?: string };
  if (!data.access_token) {
    throw new Error('Admin token exchange did not return an access token');
  }
  return data.access_token;
}

async function createJwt(
  header: Record<string, string>,
  payload: Record<string, unknown>,
  privateKey: string
): Promise<string> {
  const encoder = new TextEncoder();
  const headerB64 = base64UrlEncode(JSON.stringify(header));
  const payloadB64 = base64UrlEncode(JSON.stringify(payload));
  const unsignedToken = `${headerB64}.${payloadB64}`;
  const pemContents = privateKey
    .replace('-----BEGIN PRIVATE KEY-----', '')
    .replace('-----END PRIVATE KEY-----', '')
    .replace(/\n/g, '');
  const binaryKey = Uint8Array.from(atob(pemContents), (c) => c.charCodeAt(0));
  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8',
    binaryKey,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    encoder.encode(unsignedToken)
  );
  const signatureB64 = base64UrlEncode(String.fromCharCode(...new Uint8Array(signature)));
  return `${unsignedToken}.${signatureB64}`;
}

function base64UrlEncode(str: string): string {
  return btoa(str)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}
