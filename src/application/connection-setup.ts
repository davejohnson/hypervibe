import type { Project } from '../domain/entities/project.entity.js';
import {
  authorizationPlanId,
  isConfirmedAuthorization,
  type SetupAuthorization,
} from '../domain/plan/setup-authorization.js';
import {
  type GcsPrepareAccess,
  type MemorystorePrepareAccess,
  type QueuePrepareAccess,
  type VertexAiPrepareAccess,
  type WorkerPrepareAccess,
} from '../domain/services/cloud-prepare.js';
import { runCloudPrepare } from '../domain/services/cloud-prepare.execute.js';
import { existingRepositoryGcpProjectId, runGcpBootstrap } from '../domain/services/gcp-bootstrap.service.js';
import { gcpEnvironmentBindingConflict } from '../domain/services/gcp-environment-target.js';
import { gcpEnvironmentProject } from '../domain/spec/gcp-environment-defaults.js';
import { projectStateBindingSchema, type GoogleProjectOperator } from '../domain/spec/project-engine-state.js';
import { recaptchaProvider } from '../domain/spec/recaptcha.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import { parseGitHubRepoFromRemote } from '../lib/git-remote.js';
import { parseSecretRef } from '../domain/ports/secretmanager.port.js';
import { suppliedOptionNames } from './command-options.js';
import type { CommandContext } from './context.js';
import { resolveLocalSecretRef } from './credential-reference.js';
import { selectedWorkerOperator } from './project-management-state.js';
import { prepareRecaptchaApi } from './recaptcha-api-setup.js';
import { recaptchaConnectionScope } from './recaptcha-connection.js';
import { commandError, commandSuccess, HvError, invalidCall, type CommandEnvelope } from './results.js';
import { prepareArmorAccess } from './google-armor-access.js';
import { prepareSecretScopeAccess } from './secret-scope-access.js';

export interface CloudConnectionSetupInput {
  provider: string;
  action: 'bootstrap' | 'prepare';
  project?: string;
  scope?: string;
  environment?: string;
  gcpProjectId?: string;
  gcpProjectDisplayName?: string;
  gcpOrganizationId?: string;
  region?: string;
  billingAccountName?: string;
  recoverProjectState?: string;
  deployServiceAccountEmail?: string;
  gcsAccess?: GcsPrepareAccess;
  memorystoreAccess?: MemorystorePrepareAccess;
  frontendAccess?: 'lifecycle' | 'armorPreview';
  cloudArmorExpiresAt?: string;
  recaptchaAccess?: 'assessments';
  queueAccess?: QueuePrepareAccess;
  vertexAiAccess?: VertexAiPrepareAccess;
  workerAccess?: WorkerPrepareAccess;
  budgetAccess?: true;
  secretScopeAccess?: 'lifecycle';
  adminAuth?: 'default';
  adminCredentialsJson?: string;
  adminCredentialsJsonRef?: string;
  adminAccessToken?: string;
  adminAccessTokenRef?: string;
  /** Pre-resolved indivisible setup authorization from the command boundary. */
  authorization: SetupAuthorization;
  /** Full raw input record for strict allowlist checks on single-purpose preparation modes. */
  rawInput: Record<string, unknown>;
}

function refKind(ref: string): string {
  const trimmed = ref.trim();
  if (trimmed.startsWith('file:')) return 'file';
  if (trimmed.startsWith('env:')) return 'env';
  if (trimmed.startsWith('dotenv:')) return 'dotenv';
  const secretRef = parseSecretRef(trimmed);
  if (secretRef?.provider === 'stripe-projects') return 'stripe-projects';
  if (secretRef) return 'secret-manager';
  return 'unknown';
}

/** Resolve an environment's declared GCP target before admin secrets or provider operations. */
function gcpSetupSelection(ctx: CommandContext, project: Project, input: {
  environment?: string; gcpProjectId?: string; scope?: string; region?: string; planningOrConfirming?: boolean;
  prepare?: boolean; checkWorkerAccess?: boolean; recaptchaAccess?: 'assessments';
}): { environmentProjectId?: string; region?: string; allowRepositoryDefault?: boolean; workerOperator?: GoogleProjectOperator; recaptchaOperator?: GoogleProjectOperator } {
  const { environment, gcpProjectId, planningOrConfirming } = input;
  if (environment === undefined && !(planningOrConfirming && gcpProjectId !== undefined)) {
    return input.region ? { region: input.region } : {};
  }
  const spec = new SpecStore().get(project)?.spec;
  const environments = spec?.environments ?? {};
  if (environment !== undefined && !Object.hasOwn(environments, environment)) {
    throw new HvError('VALIDATION', 'The selected environment is missing from this project’s spec. Choose an existing environment.');
  }
  const hosting = environment === undefined ? undefined : environments[environment].hosting;
  if (hosting && hosting.provider !== 'cloudrun') {
    throw new HvError('VALIDATION', 'Choose a Cloud Run environment for Google Cloud setup.');
  }
  if (hosting?.gcpProjectId && input.region && input.region !== (hosting.region ?? 'us-central1')) {
    throw new HvError('VALIDATION', 'The requested Google Cloud region differs from the region declared for the selected environment.');
  }
  const region = input.region ?? hosting?.region;
  const placement = region ? { region } : {};
  const selected = environment !== undefined ? ctx.repos.environments.findByProjectAndName(project.id, environment) : null;
  const operator = input.checkWorkerAccess && selected ? selectedWorkerOperator(ctx, project, selected, hosting?.gcpProjectId, region ?? 'us-central1') : undefined;
  const environmentProjectId = operator?.environmentProjectId ?? (spec && environment !== undefined ? gcpEnvironmentProject(spec, environment,
    name => ctx.repos.environments.findByProjectAndName(project.id, name)?.platformBindings) : undefined);
  if (environment !== undefined && environmentProjectId !== undefined) {
    if (gcpProjectId !== undefined && gcpProjectId !== environmentProjectId) {
      throw new HvError('VALIDATION', 'The requested gcpProjectId differs from hosting.gcpProjectId for the selected environment.');
    }
    const conflict = gcpEnvironmentBindingConflict(selected?.platformBindings, environmentProjectId, region ?? 'us-central1');
    if (conflict) throw new HvError('VALIDATION', conflict);
    if (operator) return { ...placement, ...operator };
    if (input.recaptchaAccess && selected?.platformBindings.projectState !== undefined) {
      const state = projectStateBindingSchema.safeParse(selected.platformBindings.projectState);
      if (!state.success || state.data.stage !== 'active' || state.data.store.provider !== 'gcp' || state.data.store.project !== environmentProjectId) {
        throw new HvError('VALIDATION', 'Verify the selected environment’s Google project before granting reCAPTCHA access.');
      }
      return { environmentProjectId, ...placement, allowRepositoryDefault: false, recaptchaOperator: state.data.googleOperator };
    }
    if (input.prepare) {
      const members = selected ? [selected] : ctx.repos.environments.findByProjectId(project.id);
      const operatorOrUnknown = members.some(member => {
        if (member.platformBindings.projectState === undefined) return false;
        const state = projectStateBindingSchema.safeParse(member.platformBindings.projectState);
        return !state.success || state.data.stage === 'active' && state.data.store.provider === 'gcp'
          && state.data.store.project === environmentProjectId && state.data.googleOperator;
      });
      if (operatorOrUnknown) return { environmentProjectId, ...placement, allowRepositoryDefault: false };
    }
    return { environmentProjectId, ...placement };
  }

  // Preserve repository access when one environment uses a dedicated project and another uses the legacy scope.
  const dedicated = Object.values(environments).filter(env => env.hosting.gcpProjectId !== undefined);
  if (gcpProjectId === undefined || !dedicated.length) return placement;
  if (dedicated.some(env => env.hosting.gcpProjectId === gcpProjectId.trim())) {
    throw new HvError('VALIDATION', 'Select the environment that declares this hosting.gcpProjectId to set up its dedicated project.');
  }
  if (planningOrConfirming) {
    const repository = parseGitHubRepoFromRemote(project.gitRemoteUrl) ?? input.scope?.trim();
    const existing = repository ? existingRepositoryGcpProjectId(repository) : undefined;
    if (existing && (!existing.success || existing.value !== gcpProjectId.trim())) {
      throw new HvError('VALIDATION', 'This setup would replace existing repository GCP access. Declare hosting.gcpProjectId on the intended environment and select that environment.');
    }
  }
  return placement;
}

/**
 * Single application entry point for `hv_connections` Google Cloud bootstrap
 * and preparation operations. Resolves `SetupAuthorization` once and forwards
 * it unchanged to every setup capability.
 */
function gcpCloudTarget(projectId: unknown) {
  return typeof projectId === 'string' && projectId.trim() ? { cloudTarget: { provider: 'gcp' as const, projectId: projectId.trim() } } : {};
}

export async function executeCloudConnectionSetup(
  ctx: CommandContext,
  input: CloudConnectionSetupInput
): Promise<CommandEnvelope> {
  const {
    provider,
    action,
    project: projectRef,
    scope,
    environment,
    gcpProjectId,
    gcpProjectDisplayName,
    gcpOrganizationId,
    region,
    billingAccountName,
    recoverProjectState,
    deployServiceAccountEmail,
    gcsAccess,
    memorystoreAccess,
    frontendAccess, cloudArmorExpiresAt,
    recaptchaAccess,
    queueAccess,
    vertexAiAccess,
    workerAccess,
    budgetAccess,
    secretScopeAccess,
    adminAuth,
    adminCredentialsJson,
    adminCredentialsJsonRef,
    adminAccessToken,
    adminAccessTokenRef,
    authorization,
    rawInput,
  } = input;

  if (cloudArmorExpiresAt && frontendAccess !== 'armorPreview') return invalidCall('Use the deadline only with the saved Cloud Armor review.');
  const recaptchaApi = action === 'prepare' && provider === recaptchaProvider;
  const confirmed = isConfirmedAuthorization(authorization);
  const submittedPlanId = authorizationPlanId(authorization);

  if (recaptchaApi) {
    const allowed = ['action', 'provider', 'project', 'scope', 'environment', 'confirm', 'gcpSetupPlanId'];
    if (!projectRef || suppliedOptionNames(rawInput).some(name => !allowed.includes(name))) {
      return commandError('VALIDATION', 'Select the app and its reCAPTCHA environment or exact repository#gcp:project scope. This setup uses your current Google sign-in.');
    }
    const project = ctx.resolveProjectOrThrow({ project: projectRef });
    const target = recaptchaConnectionScope(project, environment, scope);
    if ('error' in target) return commandError('VALIDATION', target.error);
    const result = await prepareRecaptchaApi(project, target.scope, authorization);
    if (result.enabled) return commandSuccess(result, { hint: 'Verify the Google reCAPTCHA connection, then preview the website key.' });
    if (!result.planId) return commandError('PROVIDER_ERROR', 'Google reCAPTCHA setup did not return a saved plan. Preview again.');
    const message = `Enable the Google reCAPTCHA API in ${result.gcpProjectId}? This prepares the project for keys and their usage charges. This step turns on the API.`;
    const retryInput = {
      project: project.name,
      provider,
      action,
      scope: target.scope,
      ...(environment && { environment }),
      gcpSetupPlanId: result.planId,
    };
    return {
      ...commandSuccess({ ...result, ...gcpCloudTarget(result.gcpProjectId) }, { agentInstruction: { action: 'ask_user', message } }),
      confirmation: { message, retryInput, completeInput: true },
    };
  }

  if (action === 'prepare' && adminCredentialsJson && adminCredentialsJsonRef) {
    return invalidCall('Pass either adminCredentialsJson or adminCredentialsJsonRef, not both.');
  }
  if (action === 'prepare' && adminAccessToken && adminAccessTokenRef) {
    return invalidCall('Pass either adminAccessToken or adminAccessTokenRef, not both.');
  }
  if (action === 'prepare' && region && provider !== 'cloudrun') {
    return commandError('VALIDATION', 'region is supported only when preparing the shared cloudrun connection.');
  }
  if (action === 'prepare' && gcsAccess && provider !== 'cloudrun') {
    return commandError('VALIDATION', 'gcsAccess is supported only when preparing the shared cloudrun connection.');
  }
  if (frontendAccess && (!environment || !projectRef || suppliedOptionNames(rawInput).some(key =>
    !['action', 'provider', 'project', 'environment', 'region', 'gcpProjectId', 'frontendAccess', 'cloudArmorExpiresAt', 'gcpSetupPlanId'].includes(key)))) {
    return commandError('VALIDATION', 'Select the project and environment. Use the saved deployment identity and approve HTTPS frontend access on the review page.');
  }
  if (frontendAccess && (provider !== 'cloudrun' || action !== 'prepare' || secretScopeAccess || queueAccess || vertexAiAccess || workerAccess || gcsAccess || memorystoreAccess || budgetAccess)) {
    return commandError('VALIDATION', 'Review frontendAccess by itself when preparing the Cloud Run connection for a Google HTTPS frontend.');
  }
  if (frontendAccess === 'armorPreview') {
    if (gcpProjectId !== undefined || region !== undefined) return invalidCall('Use only the Google project saved for this environment.');
    const result = await prepareArmorAccess(ctx, projectRef!, environment!, authorization, cloudArmorExpiresAt);
    const { message, expiresAt, planId, ...access } = result;
    if (confirmed) return commandSuccess({ ...access, expiresAt, planId }, { next: ['hv_plan'] });
    return {
      ...commandSuccess(result, { agentInstruction: { action: 'ask_user', message } }),
      confirmation: { message, completeInput: true, retryInput: {
        project: projectRef!, environment: environment!, provider, action, frontendAccess, cloudArmorExpiresAt: expiresAt, gcpSetupPlanId: planId,
      } },
    };
  }
  if (action === 'prepare' && memorystoreAccess && provider !== 'cloudrun') {
    return commandError('VALIDATION', 'memorystoreAccess is supported only when preparing the shared cloudrun connection.');
  }
  if (budgetAccess && (action !== 'prepare' || provider !== 'cloudrun' || gcsAccess || memorystoreAccess || queueAccess || vertexAiAccess || workerAccess || secretScopeAccess)) {
    return commandError('VALIDATION', 'Review Google project billing warning access separately with action="prepare" and provider="cloudrun".');
  }
  if (action === 'prepare' && workerAccess && provider !== 'cloudrun') {
    return commandError('VALIDATION', 'workerAccess is supported only when preparing the shared cloudrun connection.');
  }
  if (workerAccess === 'check' && (action !== 'prepare' || confirmed || submittedPlanId !== undefined || gcsAccess || memorystoreAccess || queueAccess || vertexAiAccess || budgetAccess || secretScopeAccess)) {
    return commandError('VALIDATION', 'Use action="prepare" to check worker permissions on their own. Omit confirmation and other preparation options.');
  }
  if (action === 'prepare' && secretScopeAccess) {
    if (provider !== 'cloudrun' || !environment) return commandError('VALIDATION', 'secretScopeAccess is supported only when preparing cloudrun for one named environment.');
    const other = suppliedOptionNames({ gcsAccess, memorystoreAccess, frontendAccess, queueAccess, vertexAiAccess, workerAccess, budgetAccess, deployServiceAccountEmail, adminCredentialsJson, adminCredentialsJsonRef });
    if (other.length) return commandError('VALIDATION', `secretScopeAccess is reviewed on its own and signs in with adminAuth="default" or an access token; remove: ${other.join(', ')}.`);
  }
  if (action === 'prepare' && queueAccess && provider !== 'cloudrun') {
    return commandError('VALIDATION', 'queueAccess is supported only when preparing the shared cloudrun connection.');
  }
  if (vertexAiAccess && (action !== 'prepare' || provider !== 'cloudrun' || gcsAccess || memorystoreAccess || queueAccess || workerAccess || budgetAccess || frontendAccess || secretScopeAccess)) {
    return commandError('VALIDATION', 'Review Vertex AI access separately with action="prepare" and provider="cloudrun".');
  }
  if (action === 'prepare' && queueAccess === 'remove' && (gcsAccess || memorystoreAccess || vertexAiAccess)) {
    return commandError(
      'VALIDATION',
      'queueAccess="remove" is an exact removal-only operation and cannot be combined with GCS, Memorystore, or Vertex AI grants.'
    );
  }
  const adminJsonSupplied = adminCredentialsJson !== undefined || adminCredentialsJsonRef !== undefined;
  const adminTokenSupplied = adminAccessToken !== undefined || adminAccessTokenRef !== undefined;
  const adminDefaultSupplied = adminAuth === 'default';
  if (action === 'prepare' && [adminJsonSupplied, adminTokenSupplied, adminDefaultSupplied].filter(Boolean).length > 1) {
    return commandError('VALIDATION', 'Pass one admin authentication method for action="prepare": default Google credentials, service-account JSON, or an access token.');
  }
  if (action === 'prepare' && workerAccess !== 'check' && !confirmed && (adminJsonSupplied || adminTokenSupplied || adminDefaultSupplied)) {
    return commandError('VALIDATION', 'Admin credentials are accepted only with confirm=true for action="prepare".', {
      hint: 'Run the credential-free preview first, then pass adminAuth="default" or exactly one admin credential reference with confirm=true.',
    });
  }
  if (action === 'prepare' && !frontendAccess && !recaptchaAccess && confirmed && !adminJsonSupplied && !adminTokenSupplied && !adminDefaultSupplied) {
    return commandError('VALIDATION', 'confirm=true requires one admin authentication method for action="prepare".', {
      hint: 'Prefer adminAuth="default" to use existing Google Application Default Credentials. Explicit adminCredentialsJsonRef or adminAccessTokenRef remain available when intentional.',
    });
  }
  if (action === 'bootstrap' && provider !== 'cloudrun') {
    return invalidCall('action="bootstrap" is supported only with provider="cloudrun". It creates both Cloud Run and Cloud SQL connections.');
  }
  if (action === 'bootstrap' && confirmed && !gcpProjectId?.trim()) {
    return commandError('VALIDATION', 'Confirmed bootstrap requires the exact gcpProjectId returned by the preview.');
  }
  if (action === 'bootstrap' && !projectRef?.trim()) {
    return commandError('VALIDATION', 'project is required for action="bootstrap" so Hypervibe never stores GCP access against an inferred project.');
  }
  if (action === 'bootstrap' && adminAuth !== 'default') {
    return commandError('VALIDATION', 'adminAuth="default" is required for action="bootstrap".', {
      hint: 'Hypervibe uses your current Google Application Default Credentials in memory for this one-time setup and never stores them.',
    });
  }
  if (action === 'bootstrap' && confirmed && gcpProjectDisplayName === undefined && !billingAccountName?.trim()) {
    return commandError('VALIDATION', 'confirm=true requires the exact billingAccountName returned by the bootstrap preview.', {
      hint: 'Run the same bootstrap call without confirm first, then choose one exact openBillingAccounts[].name value.',
    });
  }

  const project = projectRef ? ctx.resolveProjectOrThrow({ project: projectRef }) : null;
  const projectContext = project ? { project: { id: project.id, name: project.name } } : {};

  if (action === 'bootstrap') {
    const targetProject = project ?? ctx.resolveProjectOrThrow({ project: projectRef });
    const payload = await runGcpBootstrap({
      project: targetProject,
      ...gcpSetupSelection(ctx, targetProject, { environment, gcpProjectId, scope, region, planningOrConfirming: Boolean(billingAccountName || confirmed || gcpProjectDisplayName) }),
      ...(environment !== undefined ? { environment } : {}),
      gcpProjectId,
      scope,
      billingAccountName,
      ...(gcpProjectDisplayName !== undefined && { gcpProjectDisplayName }),
      ...(gcpOrganizationId !== undefined && { gcpOrganizationId }),
      ...(recoverProjectState ? { recoverProjectState } : {}),
      authorization,
    });
    if (!payload.success) {
      if (payload.projectRecovery) {
        const recovery = payload.projectRecovery;
        const message = `Google reports that project ${recovery.projectId} (${recovery.projectNumber}) is active with no billing account attached. Repair Hypervibe’s local record for this project and preview the setup again?`;
        return {
          ...commandError('CONFIRM_REQUIRED', String(payload.error), {
            details: payload,
            hint: `After approval, repeat the bootstrap preview with --recover-project-state ${recovery.recoverProjectState} or use projectRecovery.retryCall. Review the new plan before applying any cloud changes.`,
            agentInstruction: { action: 'ask_user', message },
          }),
          confirmation: { message, retryInput: recovery.retryCall, completeInput: true },
        };
      }
      return commandError('PROVIDER_ERROR', String(payload.error ?? 'GCP setup failed.'), {
        details: payload,
      });
    }
    const bootstrapTarget = gcpCloudTarget((payload.target as { projectId?: unknown } | undefined)?.projectId ?? gcpProjectId);
    if (payload.mode === 'preview') {
      if (payload.requiresPlanId) {
        const confirmCall = payload.confirmCall;
        if (!confirmCall || !payload.planId || confirmCall.gcpSetupPlanId !== payload.planId) {
          return commandError('PROVIDER_ERROR', 'The bootstrap preview did not identify the exact cloud plan to confirm. Preview again.');
        }
        const planId = confirmCall.gcpSetupPlanId;
        const isRename = gcpProjectDisplayName !== undefined
          && (payload.observed as { project?: string } | undefined)?.project !== 'absent';
        const message = isRename
          ? `Change the display name of Google project ${confirmCall.gcpProjectId} to “${gcpProjectDisplayName}”?`
          : `Apply the changes shown in Google Cloud setup plan ${planId} for ${confirmCall.gcpProjectId}?`;
        return {
          ...commandSuccess({ project: { id: targetProject.id, name: targetProject.name }, ...bootstrapTarget, ...payload }, {
            hint: isRename ? 'Review the Google project display name and use the exact confirmCall after approval.' : `Review the fresh setup plan and its costs and permissions. After approval, omit recoverProjectState and use the returned confirmCall, or repeat the bootstrap CLI call with --confirm --gcp-setup-plan-id ${planId}.`,
            agentInstruction: { action: 'ask_user', message: isRename ? message : `Show the changes and costs in plan ${planId}. After approval, submit its exact confirmCall.` },
          }),
          confirmation: { message, retryInput: confirmCall, completeInput: true },
        };
      }
      const accountNames = Array.isArray(payload.openBillingAccounts)
        ? payload.openBillingAccounts
          .map((account) => account && typeof account === 'object'
            ? (account as Record<string, unknown>).name
            : undefined)
          .filter((name): name is string => typeof name === 'string')
        : [];
      const hint = recoverProjectState
        ? 'Review the fresh setup plan and its costs and permissions. After approval, omit recoverProjectState and repeat the other inputs with confirm=true.'
        : billingAccountName
        ? 'Review the exact saved infrastructure plan and its costs and permissions. After approval, repeat these inputs with confirm=true; do not create a new preview in between.'
        : accountNames.length === 0
          ? 'No open billing accounts are visible. Give this Google login access to an open billing account, then repeat discovery.'
          : `Ask which billing account should pay (${accountNames.join(', ')}), then preview again with that billingAccountName. Infrastructure can create costs; choosing billing does not approve it.`;
      const agentMessage = billingAccountName
        ? 'Show the saved setup plan and ask for approval of its exact changes before confirming. Billing selection alone is not approval.'
        : 'Ask the user to choose a billing account. Never choose it for them; preview its infrastructure separately before confirmation.';
      return commandSuccess(
        { project: { id: targetProject.id, name: targetProject.name }, ...bootstrapTarget, ...payload },
        {
          hint,
          agentInstruction: {
            action: 'ask_user',
            message: agentMessage,
          },
        }
      );
    }
    return commandSuccess(
      { project: { id: targetProject.id, name: targetProject.name }, ...bootstrapTarget, ...payload },
      { next: ['hv_plan'] }
    );
  }

  // action === 'prepare'
  const targetProject = project ?? ctx.resolveProjectOrThrow();
  const selection = gcpSetupSelection(ctx, targetProject, {
    environment,
    gcpProjectId,
    region,
    planningOrConfirming: true,
    prepare: true,
    checkWorkerAccess: workerAccess === 'check',
    recaptchaAccess,
  });
  if (recaptchaAccess && (!environment || !selection.environmentProjectId ||
      new SpecStore().get(targetProject)?.spec.environments[environment]?.recaptcha?.googleProjectId !== selection.environmentProjectId)) {
    return commandError('VALIDATION', 'Choose an environment that runs the app and its reCAPTCHA key in the same Google project.');
  }
  if (selection.workerOperator && deployServiceAccountEmail && deployServiceAccountEmail !== selection.workerOperator.deployment.email) {
    return commandError('VALIDATION', 'The requested deployment account differs from the operator for the selected environment.');
  }
  const resolvedAdminCredentialsJson = adminCredentialsJsonRef
    ? resolveLocalSecretRef(adminCredentialsJsonRef)
    : adminCredentialsJson;
  const resolvedAdminAccessToken = adminAccessTokenRef
    ? resolveLocalSecretRef(adminAccessTokenRef)
    : adminAccessToken;
  if (secretScopeAccess) {
    const scoped = await prepareSecretScopeAccess(ctx, {
      project: targetProject,
      spec: new SpecStore().get(targetProject)?.spec,
      environmentName: environment!,
      requestedGcpProjectId: gcpProjectId,
      adminAccessToken: resolvedAdminAccessToken,
      authorization,
    });
    if (!scoped.success) return commandError('PROVIDER_ERROR', String(scoped.error ?? 'Service identity setup failed'), { details: scoped });
    const scopedTarget = gcpCloudTarget((scoped as { gcpProjectId?: unknown }).gcpProjectId ?? selection.environmentProjectId ?? gcpProjectId);
    return commandSuccess({ project: { id: targetProject.id, name: targetProject.name }, ...scopedTarget, ...scoped }, { next: confirmed ? ['hv_plan'] : ['hv_connections'] });
  }
  const payload = await runCloudPrepare({
    project: targetProject,
    ...selection,
    ...(environment !== undefined ? { environmentName: environment } : {}),
    provider,
    gcpProjectId,
    deployServiceAccountEmail,
    gcsAccess,
    memorystoreAccess,
    frontendAccess,
    recaptchaAccess,
    queueAccess,
    vertexAiAccess,
    workerAccess,
    budgetAccess,
    authorization,
    adminAuth: (frontendAccess || recaptchaAccess) && confirmed ? 'default' : adminAuth,
    adminCredentialsJson: resolvedAdminCredentialsJson,
    adminAccessToken: resolvedAdminAccessToken,
    adminCredentialSource: adminAuth === 'default'
      ? 'application-default'
      : adminCredentialsJsonRef
        ? `service-account-${refKind(adminCredentialsJsonRef)}`
        : adminCredentialsJson
          ? 'service-account-inline'
          : adminAccessTokenRef
            ? `access-token-${refKind(adminAccessTokenRef)}`
            : adminAccessToken
              ? 'access-token-inline'
              : undefined,
  });
  if (!payload.success) {
    return commandError('PROVIDER_ERROR', String(payload.error ?? 'Cloud preparation failed'), { details: payload });
  }
  const prepareTarget = gcpCloudTarget(
    (payload.target as { projectId?: unknown } | undefined)?.projectId
    ?? (payload as { gcpProjectId?: unknown }).gcpProjectId
    ?? selection.environmentProjectId
    ?? gcpProjectId,
  );
  if ((frontendAccess || recaptchaAccess) && !confirmed) {
    if (payload.mode !== 'preview' || typeof payload.planId !== 'string') {
      return commandError('PROVIDER_ERROR', 'The Google access preview did not return a saved plan.');
    }
    const message = recaptchaAccess
      ? `Allow all services using the shared app identity for ${targetProject.name} (${environment}) to create and annotate reCAPTCHA checks in ${selection.environmentProjectId}? Google may charge for checks. This does not deploy code or change keys.`
      : 'Approve the Google certificate and load-balancer permissions for the deployment identity in ' + (selection.environmentProjectId ?? gcpProjectId ?? targetProject.name) + '.';
    return {
      ...commandSuccess({ ...projectContext, ...prepareTarget, ...payload }, { agentInstruction: { action: 'ask_user', message } }),
      confirmation: {
        message,
        retryInput: {
          action: 'prepare',
          provider,
          project: projectRef!,
          environment: environment!,
          ...(recaptchaAccess && { recaptchaAccess }),
          ...(frontendAccess && { frontendAccess }),
          ...(gcpProjectId && { gcpProjectId }),
          ...(region && { region }),
          gcpSetupPlanId: payload.planId,
        },
        completeInput: true,
      },
    };
  }
  if (workerAccess === 'check') return commandSuccess({ ...projectContext, ...prepareTarget, ...payload });
  return commandSuccess(
    { ...projectContext, ...prepareTarget, ...payload },
    payload.mode === 'preview'
      ? { hint: 'Recommended: re-run with confirm=true and adminAuth="default" to use existing Google Application Default Credentials. Explicit adminCredentialsJsonRef or adminAccessTokenRef remain available when intentional.' }
      : { next: ['hv_plan'] }
  );
}
