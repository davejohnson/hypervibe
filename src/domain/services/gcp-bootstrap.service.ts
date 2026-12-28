import { invalidGoogleSignature } from '../errors/rejected-cloud-credential.js';
import { isImpersonationDeniedError, parseImpersonationCredential } from './gcp-impersonation.js';
import { runGcpProjectRename } from './gcp-project-rename.service.js';
import { proposedGcpProjectId } from '../spec/gcp-environment-defaults.js';
import { buildGcpAddonContribution, buildGcpBootstrapConfiguration } from '../../adapters/providers/gcp/tofu/gcp-setup.backend.js';
import { GCP_PROJECT_ID_PATTERN, gcpConnectionScope } from './gcp-environment-target.js';
import {
  authorizationPlanId,
  isConfirmedAuthorization,
  PREVIEW_AUTHORIZATION,
  type SetupAuthorization,
} from '../plan/setup-authorization.js';
import { getGcpProjectSetupContribution, runGcpProjectSetup } from './gcp-project-setup.service.js';
import { AuditRepository } from '../../adapters/db/repositories/audit.repository.js';
import { ConnectionRepository } from '../../adapters/db/repositories/connection.repository.js';
import {
  GcpBootstrapClient,
  GcpBootstrapKeyCleanupRequiredError,
  type GcpBillingAccount,
  type GcpBootstrapOrganization,
  type GcpBootstrapProject,
  type GcpProjectBillingInfo,
  type GcpServiceAccount,
  type GcpServiceState,
} from '../../adapters/providers/gcp/gcp-bootstrap.client.js';
import {
  GCP_BOOTSTRAP_ACCOUNT_ID,
  GCP_BOOTSTRAP_RUNTIME_ACCOUNT_ID,
  gcpBootstrapRuntimeServiceAccountEmail,
  gcpBootstrapServiceAccountEmail,
} from '../../adapters/providers/gcp/gcp-identities.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import { parseGitHubRepoFromRemote } from '../../lib/git-remote.js';
import { isSignInWaitingError } from '../../lib/operator-login.js';
import { redactExactValues } from '../../utils/redact-exact-values.js';
import type { Project } from '../entities/project.entity.js';
import { providerRegistry } from '../registry/provider.registry.js';
import type { OrgPolicyPreflightReport } from '../ports/org-policy.port.js';
import type { ProjectSpec } from '../spec/spec.schema.js';
import { SpecStore } from '../spec/spec.store.js';
import {
  declaredGcpBootstrapAddons,
  gcpBootstrapCapabilitySummaryLines,
  type GcpBootstrapAddon,
} from './cloud-prepare.js';
import {
  getDefaultAdminAccessToken,
  isMissingDefaultCredentialsError,
  runCloudPrepare,
  verifyAndRecordBootstrapPreparation,
} from './cloud-prepare.execute.js';

export {
  GCP_BOOTSTRAP_ACCOUNT_ID,
  GCP_BOOTSTRAP_RUNTIME_ACCOUNT_ID,
  gcpBootstrapRuntimeServiceAccountEmail,
  gcpBootstrapServiceAccountEmail,
} from '../../adapters/providers/gcp/gcp-identities.js';

// Google Resource Manager and the pinned google_project provider accept the same display-name alphabet.
const GOOGLE_PROJECT_DISPLAY_NAME = /^[a-zA-Z0-9'" !-]{4,30}$/;
const GCP_IAM_SERVICE = 'iam.googleapis.com';
const DEFAULT_GCP_REGION = 'us-central1';
const GCP_ADC_SETUP_URL =
  'https://cloud.google.com/docs/authentication/set-up-adc-local-dev-environment';
const GCP_CLOUD_CLI_INSTALL_URL = 'https://cloud.google.com/sdk/docs/install';
const BOOTSTRAP_PROVIDERS = ['cloudrun', 'cloudsql'] as const;
// Google documents new-key propagation of 60 seconds or more. Bound the wait
// across both consumers; never retry key creation or a retained credential.
const NEW_KEY_VERIFICATION_DELAYS_MS = [2000, 4000, 8000, 16000, 30000] as const;

type BootstrapProvider = typeof BOOTSTRAP_PROVIDERS[number];
type BootstrapStepState = 'not-started' | 'created' | 'reused';

export type GcpBootstrapClientPort = Pick<GcpBootstrapClient,
  | 'getProject'
  | 'listOpenBillingAccounts'
  | 'getProjectBillingInfo'
  | 'getServiceState'
  | 'getServiceAccount'
  | 'createServiceAccountKey'
  | 'getServiceAccountKey'
  | 'deleteServiceAccountKey'
> & {
  listActiveOrganizations?: GcpBootstrapClient['listActiveOrganizations'];
  getAuthenticatedUserEmail?: GcpBootstrapClient['getAuthenticatedUserEmail'];
  probeOrgPolicies?: GcpBootstrapClient['probeOrgPolicies'];
};

export interface GcpBootstrapProviderVerification {
  success: boolean;
  error?: string;
  email?: string;
  validatedCredentials?: Record<string, unknown>;
}

export interface GcpBootstrapDependencies {
  getDefaultAdminAccessToken: () => Promise<string>;
  createClient: (accessToken: string) => GcpBootstrapClientPort;
  prepareCloud: typeof runCloudPrepare;
  setupProject: typeof runGcpProjectSetup;
  verifyPreparation: typeof verifyAndRecordBootstrapPreparation;
  sleep: (milliseconds: number) => Promise<void>;
  verifyProvider: (
    provider: BootstrapProvider,
    credentials: Record<string, unknown>
  ) => Promise<GcpBootstrapProviderVerification>;
}

export interface GcpBootstrapProgress {
  project: BootstrapStepState | 'observed-active' | 'unknown';
  billing: 'not-started' | 'linked' | 'already-linked';
  iamService: 'not-started' | 'enabled' | 'already-enabled' | 'not-needed';
  serviceAccount: BootstrapStepState;
  runtimeServiceAccount: BootstrapStepState;
  credential: 'not-started' | 'created' | 'reused' | 'cleaned-up' | 'cleanup-failed';
  cloudPreparation: 'not-started' | 'succeeded' | 'failed';
  providerVerification: Record<BootstrapProvider, 'not-started' | 'verified' | 'failed'>;
  connections: 'not-stored' | 'stored';
}

export interface GcpBootstrapResult extends Record<string, unknown> {
  success: boolean;
  mode: 'preview' | 'confirm';
  scope?: string;
  error?: string;
  partialProgress?: GcpBootstrapProgress;
  requiresPlanId?: true;
  confirmCall?: Record<string, string | boolean> & { confirm: true; gcpSetupPlanId: string };
  orgPolicyPreflight?: OrgPolicyPreflightReport;
  projectRecovery?: {
    projectId: string;
    projectNumber: string;
    previousPlanId: string;
    recoverProjectState: string;
    retryCall: Record<string, string>;
  };
}

interface ServiceAccountCredential {
  type: 'service_account';
  project_id: string;
  private_key_id: string;
  client_email: string;
  private_key: string;
  [key: string]: unknown;
}

interface ReusableCredential {
  json: string;
  provider: BootstrapProvider;
  authMode: 'key' | 'impersonation';
}

interface BootstrapObservation {
  project: GcpBootstrapProject | null;
  billingAccounts: GcpBillingAccount[];
  organizations: GcpBootstrapOrganization[];
  operatorEmail: string | null;
  billing: GcpProjectBillingInfo | null;
  iamServiceState: GcpServiceState | null;
  serviceAccount: GcpServiceAccount | null | undefined;
  runtimeServiceAccount: GcpServiceAccount | null | undefined;
  reusableCredential: ReusableCredential | null;
}

const connectionRepo = new ConnectionRepository();
const auditRepo = new AuditRepository();

const defaultDependencies: GcpBootstrapDependencies = {
  getDefaultAdminAccessToken,
  createClient: (accessToken) => new GcpBootstrapClient({
    accessToken,
    fetch: globalThis.fetch,
    sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  }),
  prepareCloud: runCloudPrepare,
  setupProject: runGcpProjectSetup,
  verifyPreparation: verifyAndRecordBootstrapPreparation,
  verifyProvider: verifyProviderConnection,
  sleep: milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
};

/**
 * Preview or confirm the opinionated GCP account bootstrap for one exact
 * GitHub repository. Admin ADC is used only in memory and is never persisted.
 */
export async function runGcpBootstrap(
  params: {
    project: Project;
    gcpProjectId?: string;
    environment?: string;
    environmentProjectId?: string;
    gcpProjectDisplayName?: string;
    gcpOrganizationId?: string;
    scope?: string;
    billingAccountName?: string;
    recoverProjectState?: string;
    authorization?: SetupAuthorization;
    region?: string;
    spec?: ProjectSpec;
    preflightEnvironment?: string;
    addons?: readonly GcpBootstrapAddon[];
  },
  dependencyOverrides: Partial<GcpBootstrapDependencies> = {}
): Promise<GcpBootstrapResult> {
  const authorization = params.authorization ?? PREVIEW_AUTHORIZATION;
  const confirming = isConfirmedAuthorization(authorization);
  const submittedPlanId = authorizationPlanId(authorization);
  const mode = confirming ? 'confirm' : 'preview';
  const dependencies = { ...defaultDependencies, ...dependencyOverrides };
  const repository = resolveExactRepositoryScope(params.scope, params.project.gitRemoteUrl);
  const projectId = resolveBootstrapProjectId(params, repository.success ? repository.value : undefined);
  const progress = initialProgress();

  if (!projectId.success) {
    recordBootstrapAudit(params.project, 'gcp.bootstrap.failed', {
      outcome: 'failed',
      stage: 'project-id',
      authenticationSource: 'application-default',
    });
    return {
      success: false,
      mode,
      error: projectId.error,
      ...(mode === 'confirm' ? { partialProgress: progress } : {}),
    };
  }
  if (!repository.success) {
    recordBootstrapAudit(params.project, 'gcp.bootstrap.failed', {
      outcome: 'failed',
      stage: 'scope',
      projectId: projectId.value,
      authenticationSource: 'application-default',
    });
    return {
      success: false,
      mode,
      error: repository.error,
      ...(mode === 'confirm' ? { partialProgress: progress } : {}),
    };
  }

  const scope = gcpConnectionScope(repository.value, params.environmentProjectId);
  const serviceAccountEmail = gcpBootstrapServiceAccountEmail(projectId.value);
  const runtimeServiceAccountEmail = gcpBootstrapRuntimeServiceAccountEmail(projectId.value);
  const target = bootstrapTarget(
    projectId.value,
    serviceAccountEmail,
    runtimeServiceAccountEmail
  );
  if (params.gcpProjectDisplayName !== undefined && (!GOOGLE_PROJECT_DISPLAY_NAME.test(params.gcpProjectDisplayName)
    || params.gcpProjectDisplayName !== params.gcpProjectDisplayName.trim())) {
    return { success: false, mode, scope, error: 'Choose a Google project display name of 4–30 letters, numbers, hyphens, spaces, quotation marks or exclamation points, with no leading or trailing spaces.' };
  }
  if (params.gcpProjectDisplayName !== undefined && mode === 'confirm' && !submittedPlanId) {
    return { success: false, mode, scope, error: 'Confirm the requested Google project display name with the exact gcpSetupPlanId from its preview.' };
  }
  if (submittedPlanId !== undefined && (!submittedPlanId.trim() || params.recoverProjectState !== undefined)) {
    return { success: false, mode, scope, error: 'Use gcpSetupPlanId only when confirming the cloud plan shown by a bootstrap preview.' };
  }
  if (params.recoverProjectState !== undefined && (confirming || !params.recoverProjectState.trim()
    || !params.gcpProjectId || !params.billingAccountName?.trim())) {
    return { success: false, mode, scope, error: 'Project recovery requires the exact project ID, billing account and recovery reference from the preview. Omit confirm to request a local repair and a fresh plan.' };
  }
  if (mode === 'confirm' && params.gcpProjectDisplayName === undefined && !params.billingAccountName?.trim()) {
    const error = 'confirm=true requires an explicit billingAccountName from the open accounts shown by preview.';
    recordBootstrapAudit(params.project, 'gcp.bootstrap.failed', {
      outcome: 'failed',
      stage: 'billing-selection',
      scope,
      projectId: projectId.value,
      authenticationSource: 'application-default',
      partialProgress: progress,
    });
    return {
      success: false,
      mode,
      scope,
      error,
      partialProgress: progress,
    };
  }

  let accessToken: string | undefined;
  let adcLoaded = false;
  let client: GcpBootstrapClientPort | undefined;
  let createdKeyName: string | undefined;
  let projectRecovery: GcpBootstrapResult['projectRecovery'];
  const sensitiveValues = new Set<string>();
  let setupReview: Awaited<ReturnType<typeof runGcpProjectSetup>> | undefined;

  try {
    accessToken = await dependencies.getDefaultAdminAccessToken();
    adcLoaded = true;
    sensitiveValues.add(accessToken);
    client = dependencies.createClient(accessToken);
    let preloadedProject: GcpBootstrapProject | null | undefined;
    if (params.gcpProjectDisplayName !== undefined) {
      if (!params.billingAccountName) {
        if (!params.gcpProjectId || params.recoverProjectState) throw new Error('Rename an existing Google project with its exact gcpProjectId after billing recovery is complete.');
        return await runGcpProjectRename({ ...params, projectId: projectId.value, displayName: params.gcpProjectDisplayName, scope, authorization,
          retryCall: bootstrapPreviewRetry(params.project.name, projectId.value, params).retryCall }, client, accessToken, dependencies.setupProject);
      }
      preloadedProject = await client.getProject(projectId.value);
      if (preloadedProject !== null) {
        if (!params.gcpProjectId || params.recoverProjectState) throw new Error('Rename an existing Google project with its exact gcpProjectId after billing recovery is complete.');
        return await runGcpProjectRename({ ...params, projectId: projectId.value, displayName: params.gcpProjectDisplayName, scope, authorization,
          retryCall: bootstrapPreviewRetry(params.project.name, projectId.value, params).retryCall }, client, accessToken, dependencies.setupProject);
      }
    }
    const observation = await observeBootstrapTarget(
      client,
      scope,
      projectId.value,
      serviceAccountEmail,
      runtimeServiceAccountEmail,
      preloadedProject
    );

    const displayName = observation.project
      ? observation.project.displayName
      : (params.gcpProjectDisplayName ?? defaultProjectDisplayName(params.project.name, projectId.value));
    if (displayName) target.displayName = displayName;

    const parent = resolveBootstrapParent(observation, params.gcpOrganizationId, Boolean(params.billingAccountName));
    if (parent.organization) target.organization = parent.organization;
    const useKeylessImpersonation = Boolean(observation.operatorEmail)
      && observation.reusableCredential?.authMode !== 'key';

    // Only bundle spec-declared add-ons on brand-new project bootstrap so reconnects and
    // billing/state recoveries never alter previously approved contributions.
    const isInitialBootstrap = !observation.project && !params.recoverProjectState;
    const loadSpecForPreflight = (): ProjectSpec | undefined => {
      if (params.spec) return params.spec;
      if (isInitialBootstrap) return new SpecStore().getForInspection(params.project)?.spec;
      try {
        return new SpecStore().getForInspection(params.project)?.spec;
      } catch {
        // Existing-project billing previews must not fail on an unrecorded checkout spec edit.
        return undefined;
      }
    };
    const inspectedSpec = loadSpecForPreflight();
    const resolvedAddons: readonly GcpBootstrapAddon[] = !isInitialBootstrap
      ? []
      : params.addons ?? declaredGcpBootstrapAddons(
          inspectedSpec,
          params.environment ?? params.preflightEnvironment,
          params.environmentProjectId
        );
    const capabilityBreakdown = gcpBootstrapCapabilitySummaryLines(projectId.value, resolvedAddons, { useKeylessImpersonation });
    const rawOrgPreflight = mode === 'preview' && typeof client.probeOrgPolicies === 'function'
      ? await client.probeOrgPolicies({
          hypervibeProjectName: params.project.name,
          ...(parent.orgId ? { orgId: parent.orgId } : {}),
          ...(parent.orgId || observation.project ? { projectId: projectId.value } : {}),
          projectExists: Boolean(observation.project),
          operatorEmail: observation.operatorEmail,
          ...(inspectedSpec ? { spec: inspectedSpec } : {}),
          ...(params.environment ?? params.preflightEnvironment ? { environmentName: params.environment ?? params.preflightEnvironment } : {}),
          ...(params.region ? { region: params.region } : {}),
          useKeylessImpersonation,
        })
      : undefined;
    const orgPolicyPreflight = rawOrgPreflight
      && (rawOrgPreflight.checked.length > 0 || rawOrgPreflight.findings.length > 0 || rawOrgPreflight.mitigations.length > 0 || rawOrgPreflight.unchecked.length > 0)
      ? rawOrgPreflight
      : undefined;

    let infrastructure: Awaited<ReturnType<typeof runGcpProjectSetup>> | undefined;
    if (params.billingAccountName) {
      if (!observation.billingAccounts.some((account) => account.open && account.name === params.billingAccountName!.trim())) {
        throw new Error('The selected billingAccountName is not an open billing account visible to Application Default Credentials.');
      }
      if (observation.project && !getGcpProjectSetupContribution(params.project.id, projectId.value, 'bootstrap')?.resources['google_project.hypervibe']) {
        throw new Error('This existing Google project is not owned by the project setup state. Hypervibe will not adopt it or replace its resources through bootstrap.');
      }
      if (observation.project) assertActiveProject(observation.project, projectId.value);
      if (observation.serviceAccount) assertActiveServiceAccount(observation.serviceAccount, projectId.value, serviceAccountEmail);
      if (observation.runtimeServiceAccount) assertActiveServiceAccount(observation.runtimeServiceAccount, projectId.value, runtimeServiceAccountEmail);
      if (!displayName) {
        throw new Error('Google did not return the existing project display name. Preview setup again once it can be read.');
      }
      const configuration = buildGcpBootstrapConfiguration({ projectId: projectId.value, displayName,
        billingAccountName: params.billingAccountName.trim(), deployServiceAccountEmail: serviceAccountEmail,
        runtimeServiceAccountEmail, region: params.region,
        ...(parent.orgId ? { orgId: parent.orgId } : {}),
        ...(parent.folderId ? { folderId: parent.folderId } : {}),
        ...(useKeylessImpersonation && observation.operatorEmail ? { operatorMember: `user:${observation.operatorEmail}` } : {}) });
      const extraContributions = resolvedAddons.map((addon) => buildGcpAddonContribution(addon, {
        projectId: projectId.value,
        deployServiceAccountEmail: serviceAccountEmail,
        runtimeServiceAccountEmail,
      }));
      const projectNumber = observation.project?.name.match(/^projects\/([1-9][0-9]*)$/)?.[1];
      const observedProject = projectNumber && observation.project?.state === 'ACTIVE'
        && observation.billing?.name === `projects/${projectId.value}/billingInfo`
        ? { projectId: projectId.value, projectNumber, scope } : undefined;
      const billing = observation.billing;
      const observedUnlinkedProject = billing?.billingEnabled === false && billing.billingAccountName === '' ? observedProject : undefined;
      const observedLinkedProject = observedProject && billing?.billingEnabled && billing.billingAccountName
        ? { ...observedProject, billingAccountName: billing.billingAccountName } : undefined;
      if (params.recoverProjectState && !observedUnlinkedProject) {
        throw new Error('Project recovery requires Google to report the same active project with no billing account attached. Preview the current setup again.');
      }
      infrastructure = await dependencies.setupProject({ projectId: params.project.id, projectName: params.project.name, gcpProjectId: projectId.value,
        auth: { env: { GOOGLE_OAUTH_ACCESS_TOKEN: accessToken, GOOGLE_PROJECT: projectId.value }, redact: [accessToken] },
        ...(params.environmentProjectId ? { authenticationScope: scope } : {}),
        bootstrapConnection: { scope, deploymentAccount: serviceAccountEmail }, reviewAfterVerification: true,
        ...(capabilityBreakdown.length > 0 ? { bootstrapCapabilityAccess: capabilityBreakdown } : {}),
        ...(observedUnlinkedProject ? { observedUnlinkedProject } : {}),
        ...(observedLinkedProject ? { observedLinkedProject } : {}),
        ...(params.recoverProjectState ? { recoverProjectState: params.recoverProjectState } : {}),
        contribution: { id: 'bootstrap', configuration },
        ...(extraContributions.length > 0 ? { extraContributions } : {}),
        authorization,
        ...(extraContributions.length > 0 ? { authorizationPolicy: 'plan_bound' as const } : {}), });
      setupReview = infrastructure;
      if (!infrastructure.success) {
        const recovery = infrastructure.projectRecovery;
        if (mode === 'preview' && recovery && observedUnlinkedProject && recovery.projectId === projectId.value && recovery.projectNumber === projectNumber) {
          const retry = bootstrapPreviewRetry(params.project.name, projectId.value, params);
          projectRecovery = { projectId: recovery.projectId, projectNumber: recovery.projectNumber, previousPlanId: recovery.previousPlanId,
            recoverProjectState: recovery.token, retryCall: { ...retry.retryCall, billingAccountName: params.billingAccountName.trim(), recoverProjectState: recovery.token } };
        }
        if (mode === 'confirm') {
          // A failed apply can leave a created project behind. Report what Google can verify now.
          const after = await client.getProject(projectId.value).catch(() => undefined);
          if (after?.projectId === projectId.value && after.state === 'ACTIVE') progress.project = 'observed-active';
          else if (after !== null) progress.project = 'unknown';
        }
        throw new Error(infrastructure.error ?? 'Google project setup did not converge.');
      }
    }

    if (mode === 'preview') {
      let confirmCall: GcpBootstrapResult['confirmCall'];
      if (infrastructure?.requiresPlanId) {
        if (!infrastructure.planId || !params.billingAccountName) throw new Error('The setup preview did not return the plan ID required for confirmation.');
        confirmCall = { ...bootstrapPreviewRetry(params.project.name, projectId.value, params).retryCall,
          billingAccountName: params.billingAccountName.trim(), gcpSetupPlanId: infrastructure.planId, confirm: true };
      }
      const result: GcpBootstrapResult = {
        success: true,
        mode,
        scope,
        target,
        observed: safeObservation(observation),
        openBillingAccounts: observation.billingAccounts
          .filter((account) => account.open)
          .map(({ name, displayName }) => ({
            name,
            ...(displayName ? { displayName } : {}),
          })),
        ...(observation.organizations.length > 0 ? { activeOrganizations: observation.organizations } : {}),
        ...(parent.needsOrganizationSelection ? { needsOrganizationSelection: true } : {}),
        plannedSteps: plannedBootstrapSteps(observation, useKeylessImpersonation, resolvedAddons),
        ...(capabilityBreakdown.length > 0 ? { capabilityBreakdown, bundledAddons: resolvedAddons.map((addon) => addon.id) } : {}),
        ...(orgPolicyPreflight ? { orgPolicyPreflight } : {}),
        ...(confirmCall ? { requiresPlanId: true, confirmCall } : {}),
        ...(infrastructure ? { planId: infrastructure.planId, htmlPath: infrastructure.htmlPath, actions: infrastructure.actions } : { needsBillingSelection: true }),
        requiresConfirmation: true,
      };
      recordBootstrapAudit(params.project, 'gcp.bootstrap.previewed', {
        outcome: 'previewed',
        scope,
        projectId: projectId.value,
        serviceAccountEmail,
        runtimeServiceAccountEmail,
        authenticationSource: 'application-default',
        observed: safeObservation(observation),
      });
      return result;
    }

    const billingAccountName = params.billingAccountName!.trim();
    if (!observation.billingAccounts.some((account) => (
      account.open === true && account.name === billingAccountName
    ))) {
      throw new Error('The selected billingAccountName is not an open billing account visible to Application Default Credentials.');
    }

    if (!infrastructure?.success) throw new Error('Preview the exact Google project setup with a billing account before confirming.');
    const [verifiedProject, verifiedBilling, serviceAccount, runtimeServiceAccount] = await Promise.all([
      client.getProject(projectId.value), client.getProjectBillingInfo(projectId.value),
      client.getServiceAccount(projectId.value, GCP_BOOTSTRAP_ACCOUNT_ID),
      client.getServiceAccount(projectId.value, GCP_BOOTSTRAP_RUNTIME_ACCOUNT_ID),
    ]);
    if (!verifiedProject || !serviceAccount || !runtimeServiceAccount) throw new Error('Google project setup identities could not be verified after OpenTofu apply.');
    assertActiveProject(verifiedProject, projectId.value);
    if (verifiedProject.displayName !== displayName) throw new Error('Google did not verify the planned project display name after apply. Preview the current project before continuing.');
    if (!observation.project && parent.orgId && verifiedProject.parent !== `organizations/${parent.orgId}`) {
      throw new Error('Google did not verify the planned project organization after apply. Preview the current project before continuing.');
    }
    assertActiveServiceAccount(serviceAccount, projectId.value, serviceAccountEmail);
    assertActiveServiceAccount(runtimeServiceAccount, projectId.value, runtimeServiceAccountEmail);
    if (verifiedBilling?.billingAccountName !== billingAccountName || !verifiedBilling.billingEnabled) throw new Error('Google project billing did not converge after OpenTofu apply.');
    progress.project = observation.project ? 'reused' : 'created';
    progress.billing = observation.billing?.billingAccountName === billingAccountName ? 'already-linked' : 'linked';
    progress.iamService = observation.iamServiceState === 'ENABLED' ? 'already-enabled' : 'enabled';
    progress.serviceAccount = observation.serviceAccount ? 'reused' : 'created';
    progress.runtimeServiceAccount = observation.runtimeServiceAccount ? 'reused' : 'created';
    if (resolvedAddons.length > 0) {
      await dependencies.verifyPreparation(params.project, accessToken, projectId.value, serviceAccountEmail, runtimeServiceAccountEmail, params.region, params.environmentProjectId, resolvedAddons);
    } else {
      await dependencies.verifyPreparation(params.project, accessToken, projectId.value, serviceAccountEmail, runtimeServiceAccountEmail, params.region, params.environmentProjectId);
    }
    progress.cloudPreparation = 'succeeded';

    let credentialJson: string;
    if (observation.reusableCredential) {
      credentialJson = observation.reusableCredential.json;
      if (observation.reusableCredential.authMode === 'key') {
        addCredentialSensitiveValues(
          credentialJson,
          projectId.value,
          serviceAccountEmail,
          sensitiveValues
        );
      }
      progress.credential = 'reused';
    } else if (useKeylessImpersonation) {
      credentialJson = JSON.stringify({
        type: 'service_account',
        project_id: projectId.value,
        client_email: serviceAccountEmail,
        auth_mode: 'impersonation',
        service_account_unique_id: serviceAccount.uniqueId,
      });
      progress.credential = 'created';
    } else {
      const createdKey = await client.createServiceAccountKey(
        projectId.value,
        GCP_BOOTSTRAP_ACCOUNT_ID
      );
      createdKeyName = createdKey.name;
      sensitiveValues.add(createdKey.name);
      sensitiveValues.add(createdKey.privateKeyData);
      credentialJson = decodeCreatedCredential(
        createdKey.privateKeyData,
        projectId.value,
        serviceAccountEmail,
        createdKey.name
      );
      addCredentialSensitiveValues(
        credentialJson,
        projectId.value,
        serviceAccountEmail,
        sensitiveValues
      );
      progress.credential = 'created';
    }

    const rawCredentials: Record<BootstrapProvider, Record<string, unknown>> = {
      cloudrun: {
        projectId: projectId.value,
        credentials: credentialJson,
        runtimeServiceAccountEmail,
      },
      cloudsql: {
        projectId: projectId.value,
        credentials: credentialJson,
        region: DEFAULT_GCP_REGION,
      },
    };
    const verifiedCredentials = {} as Record<BootstrapProvider, Record<string, unknown>>;
    let propagationRetries = 0;
    const shouldRetryPropagation = (verification: GcpBootstrapProviderVerification) =>
      verification.success === false && (
        (Boolean(createdKeyName) && verification.error === invalidGoogleSignature)
        || (useKeylessImpersonation && !observation.reusableCredential && isImpersonationDeniedError(verification.error))
      );
    for (const provider of BOOTSTRAP_PROVIDERS) {
      let verification = await dependencies.verifyProvider(provider, rawCredentials[provider]);
      while (shouldRetryPropagation(verification)) {
        const delay = NEW_KEY_VERIFICATION_DELAYS_MS[propagationRetries++];
        if (delay === undefined) break;
        await dependencies.sleep(delay);
        verification = await dependencies.verifyProvider(provider, rawCredentials[provider]);
      }
      if (!verification.success
        || verification.email !== serviceAccountEmail
        || !verification.validatedCredentials) {
        progress.providerVerification[provider] = 'failed';
        throw new Error(verification.error
          ?? `${provider} did not verify the exact Hypervibe deploy service account.`);
      }
      progress.providerVerification[provider] = 'verified';
      verifiedCredentials[provider] = verification.validatedCredentials;
    }

    const secretStore = getSecretStore();
    connectionRepo.upsertVerifiedBatch(BOOTSTRAP_PROVIDERS.map((provider) => ({
      provider,
      scope,
      credentialsEncrypted: secretStore.encryptObject(verifiedCredentials[provider]),
    })));
    progress.connections = 'stored';

    const auditRecorded = recordBootstrapAudit(params.project, 'gcp.bootstrap.succeeded', {
      outcome: 'succeeded',
      scope,
      projectId: projectId.value,
      billingAccountName,
      serviceAccountEmail,
      runtimeServiceAccountEmail,
      authenticationSource: 'application-default',
      credentialSource: observation.reusableCredential
        ? `existing-${observation.reusableCredential.provider}`
        : useKeylessImpersonation
          ? 'service-account-impersonation'
          : 'new-service-account-key',
      partialProgress: progress,
    });

    return {
      success: true,
      mode,
      scope,
      target,
      message: 'GCP is ready for Hypervibe Cloud Run and Cloud SQL deploys.',
      ...(setupReview?.finishReview?.('applied') === false && { reviewStatusWarning: 'The saved review could not record the connection outcome.' }),
      planId: infrastructure.planId,
      htmlPath: infrastructure.htmlPath,
      partialProgress: progress,
      auditRecorded,
    };
  } catch (error) {
    if (isSignInWaitingError(error)) throw error;
    let cleanupKeyResourceName = error instanceof GcpBootstrapKeyCleanupRequiredError
      ? exactSafeKeyResourceName(
          error.keyResourceName,
          projectId.value,
          serviceAccountEmail
        )
      : undefined;
    if (error instanceof GcpBootstrapKeyCleanupRequiredError) {
      progress.credential = 'cleanup-failed';
    }
    if (createdKeyName && client && progress.connections !== 'stored') {
      try {
        await client.deleteServiceAccountKey(createdKeyName);
        progress.credential = 'cleaned-up';
      } catch {
        progress.credential = 'cleanup-failed';
        cleanupKeyResourceName = exactSafeKeyResourceName(
          createdKeyName,
          projectId.value,
          serviceAccountEmail
        );
      }
    }

    const retry = bootstrapPreviewRetry(params.project.name, projectId.value, params);
    const recovery = !adcLoaded && isMissingDefaultCredentialsError(
      error instanceof Error ? error.message : String(error)
    )
      ? adcBootstrapRecovery(retry, projectId.value)
      : undefined;
    const safeError = recovery
      ? `Google Application Default Credentials are unavailable to Hypervibe. Run "gcloud auth application-default login", then rerun the read-only Hypervibe bootstrap preview with ${retry.retryCommand}. Do not reuse a previous billing confirmation.`
      : redactExactValues(
          error instanceof Error ? error.message : String(error),
          sensitiveValues
        );
    recordBootstrapAudit(params.project, 'gcp.bootstrap.failed', {
      outcome: 'failed',
      scope,
      projectId: projectId.value,
      ...(params.billingAccountName?.trim()
        ? { billingAccountName: params.billingAccountName.trim() }
        : {}),
      serviceAccountEmail,
      runtimeServiceAccountEmail,
      authenticationSource: 'application-default',
      partialProgress: progress,
    });
    return {
      success: false,
      mode,
      scope,
      target,
      error: safeError,
      ...(setupReview?.planId && { planId: setupReview.planId, htmlPath: setupReview.htmlPath }),
      ...(setupReview?.finishReview?.('failed') === false && { reviewStatusWarning: 'The saved review could not record the connection failure.' }),
      partialProgress: progress,
      ...(projectRecovery ? { projectRecovery } : {}),
      ...(recovery ? { recovery } : {}),
      ...(cleanupKeyResourceName ? {
        cleanupRequired: {
          provider: 'gcp',
          resourceType: 'service-account-key',
          resourceName: cleanupKeyResourceName,
          message: 'Automatic cleanup could not be verified. Delete only this exact key from the Hypervibe deploy service account before retrying.',
          nextStep: 'After Google confirms the key is absent, rerun the read-only Hypervibe bootstrap preview.',
          ...retry,
        },
      } : {}),
    };
  }
}

function bootstrapPreviewRetry(
  projectName: string,
  gcpProjectId: string,
  selection: { environment?: string; scope?: string; region?: string; gcpProjectDisplayName?: string; gcpOrganizationId?: string }
): {
  retryCall: Record<string, string>;
  retryCommand: string;
} {
  const retryCall = {
    project: projectName,
    ...(selection.environment !== undefined ? { environment: selection.environment } : {}),
    ...(selection.scope ? { scope: selection.scope } : {}),
    ...(selection.region ? { region: selection.region } : {}),
    ...(selection.gcpProjectDisplayName && { gcpProjectDisplayName: selection.gcpProjectDisplayName }),
    ...(selection.gcpOrganizationId && { gcpOrganizationId: selection.gcpOrganizationId }),
    provider: 'cloudrun',
    action: 'bootstrap',
    gcpProjectId,
    adminAuth: 'default',
  };
  return {
    retryCall,
    retryCommand: ['hv_connections', ...Object.entries(retryCall).map(([key, value]) => `${key}=${JSON.stringify(value)}`)].join(' '),
  };
}

function adcBootstrapRecovery(
  retry: ReturnType<typeof bootstrapPreviewRetry>,
  gcpProjectId: string
): Record<string, unknown> {
  return {
    kind: 'application-default-credentials',
    recommendedSetupUrl: GCP_ADC_SETUP_URL,
    setupUrls: [{
      label: 'Set up ADC for local development',
      url: GCP_ADC_SETUP_URL,
    }, {
      label: 'Install the Google Cloud CLI',
      url: GCP_CLOUD_CLI_INSTALL_URL,
    }],
    commands: ['gcloud auth application-default login'],
    optionalQuotaProjectCommand:
      `gcloud auth application-default set-quota-project ${gcpProjectId}`,
    nextStep: 'Authenticate locally, then rerun the read-only Hypervibe bootstrap preview. Review its current billing accounts before confirming.',
    ...retry,
  };
}

function exactSafeKeyResourceName(
  keyName: string,
  projectId: string,
  serviceAccountEmail: string
): string | undefined {
  try {
    exactServiceAccountKeyId(keyName, projectId, serviceAccountEmail);
    return keyName;
  } catch {
    return undefined;
  }
}

async function observeBootstrapTarget(
  client: GcpBootstrapClientPort,
  scope: string,
  projectId: string,
  serviceAccountEmail: string,
  runtimeServiceAccountEmail: string,
  preloadedProject?: GcpBootstrapProject | null
): Promise<BootstrapObservation> {
  const [project, billingAccounts, operatorEmail] = await Promise.all([
    preloadedProject !== undefined ? Promise.resolve(preloadedProject) : client.getProject(projectId),
    client.listOpenBillingAccounts(),
    client.getAuthenticatedUserEmail ? client.getAuthenticatedUserEmail() : Promise.resolve(null),
  ]);
  if (project === null) {
    const organizations = client.listActiveOrganizations ? await client.listActiveOrganizations() : [];
    return {
      project: null,
      billingAccounts,
      organizations,
      operatorEmail,
      billing: null,
      iamServiceState: null,
      serviceAccount: null,
      runtimeServiceAccount: null,
      reusableCredential: null,
    };
  }
  const [billing, iamServiceState] = await Promise.all([
    client.getProjectBillingInfo(projectId),
    client.getServiceState(projectId, GCP_IAM_SERVICE),
  ]);
  if (billing === null) {
    throw new Error('GCP billing lookup could not verify the existing target project.');
  }
  const [serviceAccount, runtimeServiceAccount] = iamServiceState === 'ENABLED'
    ? await Promise.all([
        client.getServiceAccount(projectId, GCP_BOOTSTRAP_ACCOUNT_ID),
        client.getServiceAccount(projectId, GCP_BOOTSTRAP_RUNTIME_ACCOUNT_ID),
      ])
    : [undefined, undefined];
  if (project && project.projectId !== projectId) {
    throw new Error('GCP project lookup returned a different project identity.');
  }
  if (billing && billing.projectId !== projectId) {
    throw new Error('GCP billing lookup returned a different project identity.');
  }
  if (serviceAccount
    && (serviceAccount.projectId !== projectId || serviceAccount.email !== serviceAccountEmail)) {
    throw new Error('GCP service account lookup returned a different identity.');
  }
  if (runtimeServiceAccount
    && (runtimeServiceAccount.projectId !== projectId
      || runtimeServiceAccount.email !== runtimeServiceAccountEmail)) {
    throw new Error('GCP runtime service account lookup returned a different identity.');
  }
  return {
    project,
    billingAccounts,
    organizations: [],
    operatorEmail,
    billing,
    iamServiceState,
    serviceAccount,
    runtimeServiceAccount,
    reusableCredential: serviceAccount
      ? await findReusableCredential(client, scope, projectId, serviceAccountEmail, serviceAccount.uniqueId)
      : null,
  };
}

function resolveBootstrapParent(
  observation: BootstrapObservation,
  requestedOrgId: string | undefined,
  requireSelection: boolean
): { orgId?: string; folderId?: string; organization?: GcpBootstrapOrganization; needsOrganizationSelection?: true } {
  if (observation.project !== null) {
    const parent = observation.project.parent;
    const orgMatch = parent?.match(/^organizations\/([1-9][0-9]*)$/);
    if (orgMatch) return { orgId: orgMatch[1] };
    const folderMatch = parent?.match(/^folders\/([1-9][0-9]*)$/);
    if (folderMatch) return { folderId: folderMatch[1] };
    return {};
  }
  const active = observation.organizations;
  if (requestedOrgId !== undefined) {
    const normalized = requestedOrgId.trim().replace(/^organizations\//, '');
    if (!/^[1-9][0-9]*$/.test(normalized)) {
      throw new Error('gcpOrganizationId must be a numeric Google Cloud organization ID (or organizations/<id>).');
    }
    const matched = active.find((org) => org.orgId === normalized);
    if (!matched) {
      throw new Error('The selected gcpOrganizationId is not an active organization visible to Application Default Credentials.');
    }
    return { orgId: matched.orgId, organization: matched };
  }
  if (active.length === 1) {
    return { orgId: active[0]!.orgId, organization: active[0]! };
  }
  if (active.length > 1) {
    if (requireSelection) {
      const list = active.map((org) => org.displayName ? `${org.name} (${org.displayName})` : org.name).join(', ');
      throw new Error(`Multiple active Google Cloud organizations are visible (${list}). Pass gcpOrganizationId to select which organization should own the new project.`);
    }
    return { needsOrganizationSelection: true };
  }
  return {};
}

async function findReusableCredential(
  client: GcpBootstrapClientPort,
  scope: string,
  projectId: string,
  serviceAccountEmail: string,
  serviceAccountUniqueId?: string
): Promise<ReusableCredential | null> {
  for (const provider of BOOTSTRAP_PROVIDERS) {
    const connection = connectionRepo.findByProviderAndScope(provider, scope);
    if (connection?.status !== 'verified') continue;

    let json: string;
    let parsed: unknown;
    try {
      const stored = getSecretStore().decryptObject<Record<string, unknown>>(
        connection.credentialsEncrypted
      );
      if (stored.projectId !== projectId || typeof stored.credentials !== 'string') continue;
      json = stored.credentials;
      parsed = JSON.parse(json);
    } catch {
      continue;
    }
    const impersonation = parseImpersonationCredential(parsed);
    if (impersonation) {
      if (impersonation.project_id === projectId
        && impersonation.client_email === serviceAccountEmail
        && serviceAccountUniqueId !== undefined
        && impersonation.service_account_unique_id === serviceAccountUniqueId) {
        return { json, provider, authMode: 'impersonation' };
      }
      continue;
    }
    let credential: ServiceAccountCredential;
    try {
      credential = parseExactCredential(json, projectId, serviceAccountEmail);
    } catch {
      // A corrupt or differently scoped identity is not reusable. Confirmed
      // bootstrap replaces it only after the new identity verifies.
      continue;
    }
    const keyName = `projects/${projectId}/serviceAccounts/${serviceAccountEmail}`
      + `/keys/${credential.private_key_id}`;
    if (await client.getServiceAccountKey(keyName) !== null) return { json, provider, authMode: 'key' };
  }
  return null;
}

function decodeCreatedCredential(
  privateKeyData: string,
  projectId: string,
  serviceAccountEmail: string,
  keyName: string
): string {
  let json: string;
  try {
    const bytes = Buffer.from(privateKeyData, 'base64');
    if (bytes.length === 0) throw new Error('empty');
    json = bytes.toString('utf8');
    bytes.fill(0);
  } catch {
    throw new Error('GCP returned invalid service account credential data.');
  }
  parseExactCredential(
    json,
    projectId,
    serviceAccountEmail,
    exactServiceAccountKeyId(keyName, projectId, serviceAccountEmail)
  );
  return json;
}

function parseExactCredential(
  json: string,
  projectId: string,
  serviceAccountEmail: string,
  expectedKeyId?: string
): ServiceAccountCredential {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error('GCP service account credential is not valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('GCP service account credential has an invalid shape.');
  }
  const credential = parsed as Partial<ServiceAccountCredential>;
  if (credential.type !== 'service_account'
    || credential.project_id !== projectId
    || typeof credential.private_key_id !== 'string'
    || !/^[A-Za-z0-9_-]+$/.test(credential.private_key_id)
    || (expectedKeyId !== undefined && credential.private_key_id !== expectedKeyId)
    || credential.client_email !== serviceAccountEmail
    || typeof credential.private_key !== 'string'
    || credential.private_key.trim().length === 0) {
    throw new Error('GCP service account credential does not match the requested Hypervibe deploy identity.');
  }
  return credential as ServiceAccountCredential;
}

function exactServiceAccountKeyId(
  keyName: string,
  projectId: string,
  serviceAccountEmail: string
): string {
  const prefix = `projects/${projectId}/serviceAccounts/${serviceAccountEmail}/keys/`;
  const keyId = keyName.startsWith(prefix) ? keyName.slice(prefix.length) : '';
  if (!/^[A-Za-z0-9_-]+$/.test(keyId)) {
    throw new Error('GCP returned a different service account key identity.');
  }
  return keyId;
}

function addCredentialSensitiveValues(
  json: string,
  projectId: string,
  serviceAccountEmail: string,
  sensitiveValues: Set<string>
): void {
  sensitiveValues.add(json);
  const credential = parseExactCredential(json, projectId, serviceAccountEmail);
  sensitiveValues.add(credential.private_key);
}


async function verifyProviderConnection(
  provider: BootstrapProvider,
  credentials: Record<string, unknown>
): Promise<GcpBootstrapProviderVerification> {
  const validation = providerRegistry.validateCredentials(provider, credentials);
  if (!validation.success || !validation.data
    || typeof validation.data !== 'object' || Array.isArray(validation.data)) {
    return { success: false, error: validation.error ?? `${provider} credentials are invalid.` };
  }
  const validatedCredentials = validation.data as Record<string, unknown>;
  try {
    const adapter = await providerRegistry.createAdapter<{
      verify?: () => Promise<{ success: boolean; error?: string; email?: string }>;
    }>(provider, validatedCredentials);
    if (typeof adapter.verify !== 'function') {
      return { success: false, error: `${provider} does not expose credential verification.` };
    }
    const verified = await adapter.verify();
    return {
      ...verified,
      ...(verified.success ? { validatedCredentials } : {}),
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function assertActiveProject(project: GcpBootstrapProject, projectId: string): void {
  if (project.projectId !== projectId || project.state !== 'ACTIVE') {
    throw new Error('GCP project observation did not match the active requested project.');
  }
}

function assertActiveServiceAccount(
  account: GcpServiceAccount,
  projectId: string,
  serviceAccountEmail: string
): void {
  if (account.projectId !== projectId
    || account.email !== serviceAccountEmail
    || account.disabled === true) {
    throw new Error('GCP service account observation did not match the active requested identity.');
  }
}

function resolveBootstrapProjectId(
  params: { project: Project; gcpProjectId?: string; environmentProjectId?: string; confirm?: boolean },
  repository?: string,
): ReturnType<typeof resolveGcpProjectId> {
  const { gcpProjectId, environmentProjectId } = params;
  if (environmentProjectId !== undefined) {
    if (environmentProjectId !== environmentProjectId.trim() || !GCP_PROJECT_ID_PATTERN.test(environmentProjectId)) {
      return { success: false, error: 'The selected environment must declare a valid hosting.gcpProjectId.' };
    }
    if (gcpProjectId !== undefined && gcpProjectId !== environmentProjectId) {
      return { success: false, error: 'The requested gcpProjectId differs from the project declared by the selected environment.' };
    }
    return resolveGcpProjectId(params.confirm ? gcpProjectId : environmentProjectId);
  }
  if (gcpProjectId === undefined && !params.confirm && repository) return defaultGcpProjectId(params.project, repository);
  return resolveGcpProjectId(gcpProjectId);
}

export function existingRepositoryGcpProjectId(scope: string): ReturnType<typeof resolveGcpProjectId> | undefined {
  const connections = BOOTSTRAP_PROVIDERS
    .map((provider) => connectionRepo.findByProviderAndScope(provider, scope))
    .filter((connection) => connection !== null);
  if (connections.length > 0) {
    try {
      const ids = new Set(connections.map((connection) => {
        if (connection.status !== 'verified') throw new Error();
        const credentials = getSecretStore().decryptObject<{ projectId?: string }>(connection.credentialsEncrypted);
        const id = resolveGcpProjectId(credentials.projectId);
        if (!id.success) throw new Error();
        return id.value;
      }));
      if (ids.size === 1) return resolveGcpProjectId([...ids][0]);
    } catch { /* Existing unreadable access is not an empty project. */ }
    return { success: false, error: 'The repository GCP connections are unverified, unreadable, or identify different projects. Verify them or pass the exact intended gcpProjectId; no new project name was selected.' };
  }
  return undefined;
}

function defaultGcpProjectId(project: Project, scope: string): ReturnType<typeof resolveGcpProjectId> {
  const existing = existingRepositoryGcpProjectId(scope);
  if (existing) return existing;
  return resolveGcpProjectId(proposedGcpProjectId(project.name, scope.toLowerCase()));
}

function defaultProjectDisplayName(appName: string, projectId: string): string {
  const name = appName.normalize('NFKD').replace(/\p{M}/gu, '').replace(/[^a-zA-Z0-9'" !-]+/g, ' ').trim().slice(0, 30).trimEnd();
  return GOOGLE_PROJECT_DISPLAY_NAME.test(name) ? name : projectId;
}

function resolveGcpProjectId(
  value?: string
): { success: true; value: string } | { success: false; error: string } {
  const normalized = value?.trim();
  if (!normalized || !GCP_PROJECT_ID_PATTERN.test(normalized)) {
    return {
      success: false,
      error: 'GCP bootstrap requires an explicit valid gcpProjectId.',
    };
  }
  return { success: true, value: normalized };
}

function resolveExactRepositoryScope(
  explicitScope: string | undefined,
  gitRemoteUrl: string | undefined
): { success: true; value: string } | { success: false; error: string } {
  const explicit = explicitScope?.trim();
  const repository = parseGitHubRepoFromRemote(gitRemoteUrl);
  if (explicit && repository && explicit.toLowerCase() !== repository.toLowerCase()) {
    return {
      success: false,
      error: 'GCP bootstrap scope does not match the selected project GitHub repository.',
    };
  }
  const value = repository || explicit;
  if (!value || !/^[\w.-]+\/[\w.-]+$/.test(value)) {
    return {
      success: false,
      error: 'GCP bootstrap requires one exact GitHub owner/repository scope. Pass scope explicitly or configure a GitHub origin remote.',
    };
  }
  return { success: true, value };
}

function initialProgress(): GcpBootstrapProgress {
  return {
    project: 'not-started',
    billing: 'not-started',
    iamService: 'not-started',
    serviceAccount: 'not-started',
    runtimeServiceAccount: 'not-started',
    credential: 'not-started',
    cloudPreparation: 'not-started',
    providerVerification: {
      cloudrun: 'not-started',
      cloudsql: 'not-started',
    },
    connections: 'not-stored',
  };
}

function bootstrapTarget(
  projectId: string,
  serviceAccountEmail: string,
  runtimeServiceAccountEmail: string
): Record<string, unknown> {
  return {
    projectId,
    accountId: GCP_BOOTSTRAP_ACCOUNT_ID,
    serviceAccountEmail,
    runtimeAccountId: GCP_BOOTSTRAP_RUNTIME_ACCOUNT_ID,
    runtimeServiceAccountEmail,
  };
}

function safeObservation(observation: BootstrapObservation): Record<string, unknown> {
  return {
    project: observation.project === null ? 'absent' : 'present',
    projectState: observation.project?.state ?? 'absent',
    ...(observation.project?.displayName && { projectDisplayName: observation.project.displayName }),
    billing: observation.billing?.billingEnabled === true ? 'linked' : 'not-linked',
    billingAccountName: observation.billing?.billingAccountName || null,
    iamService: observation.project === null
      ? 'not-applicable'
      : observation.iamServiceState ?? 'unknown',
    serviceAccount: observation.serviceAccount === undefined
      ? 'unknown'
      : observation.serviceAccount === null ? 'absent' : 'present',
    runtimeServiceAccount: observation.runtimeServiceAccount === undefined
      ? 'unknown'
      : observation.runtimeServiceAccount === null ? 'absent' : 'present',
    reusableCredential: observation.reusableCredential !== null,
    ...(observation.reusableCredential
      ? { reusableCredentialProvider: observation.reusableCredential.provider }
      : {}),
  };
}

function plannedBootstrapSteps(
  observation: BootstrapObservation,
  useKeylessImpersonation = false,
  addons: readonly GcpBootstrapAddon[] = []
): string[] {
  const enableIamBeforeBilling = observation.project !== null
    && observation.iamServiceState !== 'ENABLED';
  return [
    ...(observation.project === null ? ['create-project'] : []),
    ...(enableIamBeforeBilling ? ['enable-iam-api'] : []),
    'link-selected-billing-account',
    ...(observation.project === null ? ['enable-iam-api'] : []),
    ...(observation.serviceAccount === undefined
      ? ['ensure-deploy-service-account']
      : observation.serviceAccount === null ? ['create-deploy-service-account'] : []),
    ...(observation.runtimeServiceAccount === undefined
      ? ['ensure-runtime-service-account']
      : observation.runtimeServiceAccount === null ? ['create-runtime-service-account'] : []),
    ...(observation.reusableCredential === null
      ? [useKeylessImpersonation ? 'configure-keyless-impersonation' : 'create-repository-credential']
      : []),
    'prepare-cloud-run-and-cloud-sql-access',
    ...addons.map((addon) => `prepare-addon-${addon.id}`),
    'verify-both-provider-connections',
    'store-both-repository-connections',
  ];
}

function recordBootstrapAudit(
  project: Project,
  action: string,
  details: Record<string, unknown>
): boolean {
  try {
    auditRepo.create({
      action,
      resourceType: 'project',
      resourceId: project.id,
      details,
    });
    return true;
  } catch {
    return false;
  }
}
