import { chooseProjectLogin, projectSignIns, signOutProjectLogin } from '../application/project-login.js';
import { environmentName } from '../domain/spec/environment-names.js';
import { projectStateBindingSchema, type GoogleProjectOperator } from '../domain/spec/project-engine-state.js';
import { selectedWorkerOperator } from '../application/project-management-state.js';
import { recaptchaConnectionScope, recaptchaCredentialScopeProblem } from '../application/recaptcha-connection.js';
import { recaptchaProvider } from '../domain/spec/recaptcha.js';
import { redactExactValues } from '../utils/redact-exact-values.js';
import { connectionRoles, keyPageProviders, pastedKeyRole } from '../domain/services/connection-roles.js';
import { requiredConnectionChecklist, usesGitHubImageKey } from '../application/spec-connections.js';
import { cloudEngineForConnection, cloudEngineForProjectRemoval } from '../application/cloud-engines.js';
import { readGoogleProjectAccess, readLocalCloudAccounts } from '../application/cloud-login.js';
import { parseCredentialRef, resolveLocalSecretRef, type ResolvedCredentialSource } from '../application/credential-reference.js';
import { parseGitHubRepoFromRemote } from '../lib/git-remote.js';
import type { CommandRegistrar } from '../application/commands.js';
import { z } from 'zod';
import {
  providerRegistry,
  type ProviderMetadata,
} from '../domain/registry/provider.registry.js';
import { secretManagerRegistry } from '../domain/registry/secretmanager.registry.js';
import { runCloudPrepare } from '../domain/services/cloud-prepare.execute.js';
import { prepareRecaptchaApi } from '../application/recaptcha-api-setup.js';
import { preparePrivateBrowser } from '../application/google-private-browser.js';
import { prepareSecretScopeAccess } from '../application/secret-scope-access.js';
import { existingRepositoryGcpProjectId, runGcpBootstrap } from '../domain/services/gcp-bootstrap.service.js';
import { gcpEnvironmentBindingConflict } from '../domain/services/gcp-environment-target.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import { gcpEnvironmentProject } from '../domain/spec/gcp-environment-defaults.js';
import { connectCloudflareInBrowser, connectProviderKeyInBrowser } from '../application/local-connect-page.js';
import { getPluginConnectHandler } from '../plugin/registry.js';
import { createPluginConnectContext } from '../plugin/runtime-context.js';
import { aiOidcGuidance, connectAiOidcForProject } from '../application/ai-oidc-setup.js';
import { saveConnection, verifyConnection, deleteConnection } from '../domain/services/connection-ops.service.js';
import { normalizeConnectionScope } from '../domain/entities/connection.entity.js';
import { parseSecretRef } from '../domain/ports/secretmanager.port.js';
import {
  credentialFieldsFromSchema,
  connectionSetupDetails,
  formatConnectionGuidance,
  getConnectionGuidance,
} from '../domain/services/connection-guidance.js';
import type { ConnectionGuidance, ConnectionGuidanceContext, CredentialFieldDescriptor } from '../domain/services/connection-guidance.js';
import type { CommandContext } from '../application/context.js';
import { projectField, confirmField } from './schemas.js';
import { commandSuccess, commandError, wrapCommandHandler, HvError, invalidCall, CREDENTIAL_HANDOFF, ISSUER_LINK_GUIDANCE } from '../application/results.js';
import { suppliedOptionNames } from '../application/command-options.js';
import type { Project } from '../domain/entities/project.entity.js';
import { detectGitRemoteUrl, normalizeGitRemoteIdentity } from '../lib/git-remote.js';
import { currentWorkspaceDirectories, primaryWorkspaceDirectory, runWithWorkspaceDirectories } from '../lib/workspace-context.js';

const CONTEXTUAL_SETUP_HINT = 'Provider-owned bootstrap takes precedence. When the provider is known and a human form is needed, call hv_connections with action="describe", provider and the known non-secret scope before presenting a credential form; include project only if already known, and omit unknown optional fields. Do not supply credentials, credentialsRef or confirmation to describe; the read-only contextual call returns connectionSetup guidance. Do not repeat a generic provider list as a substitute. Do not initialize a project solely to obtain setup guidance.' + ` ${ISSUER_LINK_GUIDANCE} ${CREDENTIAL_HANDOFF}`;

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

function warningExtras(data: Record<string, unknown>): { warnings: string[] } | undefined {
  return typeof data.warning === 'string' && data.warning.trim()
    ? { warnings: [data.warning] }
    : undefined;
}

function setupDetails(provider: string, context: ConnectionGuidanceContext) {
  return { connectionSetup: connectionSetupDetails(provider, context) };
}

type ProviderDiscoveryEntry = {
  name: string;
  displayName: string;
  setupMethod?: ConnectionGuidance['setupMethod'];
  setupHelpUrl?: string;
  setupHelpUrls?: Array<{ label: string; url: string }>;
  tokenType?: string;
  requiredPermissions?: string[];
  credentialExample?: string;
  notes?: string[];
  credentialFields?: CredentialFieldDescriptor[];
  defaultScalarKey?: string;
  /** Setup the agent runs for the person (a browser sign-in); clients show guided setup instead of credential fields. */
  localSetup?: { cloud: string; connectionAction: string };
  environmentVariableAliases?: string[][];
  maturity?: ProviderMetadata['maturity'];
  lifecycle?: ProviderMetadata['lifecycle'];
};

function providerDiscoveryEntry(metadata: Pick<
  ProviderMetadata,
  'name' | 'displayName' | 'credentialsSchema' | 'credentials' | 'maturity' | 'lifecycle'
>, context: ConnectionGuidanceContext = {}): ProviderDiscoveryEntry {
  const guidance = getConnectionGuidance(metadata.name, context);
  const browserSignIn = metadata.credentials?.guidedSetupAction;
  const credentialFields = browserSignIn ? undefined : credentialFieldsFromSchema(metadata.credentialsSchema, {
    exclude: metadata.credentials?.agentManagedKeys,
  });
  return {
    name: metadata.name,
    displayName: metadata.displayName,
    ...(metadata.maturity ? { maturity: metadata.maturity } : {}),
    ...(metadata.lifecycle ? { lifecycle: metadata.lifecycle } : {}),
    ...(credentialFields !== undefined ? { credentialFields } : {}),
    ...(!browserSignIn && metadata.credentials?.defaultScalarKey ? { defaultScalarKey: metadata.credentials.defaultScalarKey } : {}),
    ...(browserSignIn ? { localSetup: { cloud: metadata.name, connectionAction: browserSignIn } } : {}),
    ...(metadata.credentials?.environmentVariableAliases?.length
      ? { environmentVariableAliases: metadata.credentials.environmentVariableAliases }
      : {}),
    ...(guidance?.setupUrl ? { setupHelpUrl: guidance.setupUrl } : {}),
    ...(guidance?.setupUrls?.length ? { setupHelpUrls: guidance.setupUrls } : {}),
    ...(guidance ? {
      setupMethod: guidance.setupMethod,
      tokenType: guidance.tokenType,
      requiredPermissions: guidance.permissions,
      credentialExample: guidance.credentialExample,
      ...(guidance.notes?.length ? { notes: guidance.notes } : {}),
    } : {}),
  };
}

export function registerConnectionsTools(commands: CommandRegistrar, ctx: CommandContext): void {
  const providerNames = [...new Set([...providerRegistry.names(), ...secretManagerRegistry.names()])];
  if (providerNames.length === 0) {
    throw new Error('No providers registered. Ensure adapters are imported before registering tools.');
  }

  // Providers whose key is pasted on Hypervibe's local page, named from their registered roles.
  const keyPages = keyPageProviders();
  const keyPageNames = keyPages.map((page) => page.issuer).join(' and ');

  commands.register(
    'hv_connections',
    'Manage encrypted provider connections. {} lists every connection/provider; {project} lists saved connections with contextual setup links (use repositoryContext for the current repo, view="requirements" for needed connections). When a form is needed, call hv_connections with action="describe", provider and the known non-secret scope before presenting a credential form (Do not supply credentials, credentialsRef or confirmation to describe; Do not initialize a project solely to obtain setup guidance). Copy the returned recommendedSetupUrl verbatim and share setupDocsUrl when present. Prefer action="connect" for browser sign-in or local key pages (GitHub, AWS, Azure, Cloudflare, ' + keyPages.map((page) => page.issuer).join(', ') + ', GitHub packageReadToken) and action="bootstrap" with provider="cloudrun" for opinionated GCP setup; otherwise prefer credentialsRef. Credentials are never returned.',
    {
      view: z.enum(['catalog', 'requirements', 'cloud-accounts', 'sign-ins', 'google-project-access']).optional().describe('Read-only view: catalog (default), requirements (needs project/repo, optional environment), cloud-accounts (local AWS/Azure/GCP sign-ins), sign-ins (project cloud sign-ins), or google-project-access (project and environment only, checks whether the selected Google account can manage access).'),
      role: z.union([z.string(), z.array(z.string()).min(1)]).optional().describe('Credential field selector for describe or connect (e.g. GitHub packageReadToken).'),
      provider: z.string().optional().describe(`Provider name (omit to list; available: ${providerNames.join(', ')}). remove also accepts unregistered providers.`),
      action: z.enum(['add', 'describe', 'verify', 'remove', 'prepare', 'bootstrap', 'connect', 'login', 'logout', 'remove-project']).optional().describe('With provider (default "add"): "describe" (read-only setup guidance), "connect" (browser sign-in or local key page for GitHub/AWS/Azure/Cloudflare/' + keyPageNames + '; role="packageReadToken" for GitHub image-pull key), "bootstrap" (one-time GCP setup), "prepare" (explicit GCP IAM/API grants), "verify", "remove", "login"/"logout" (with project + cloudrun/aws/azure to manage local browser sign-in), or "remove-project" (delete GCP project or remove AWS/Azure setup after all environments are torn down; preview then confirm with previewId).'),
      credentials: z.record(z.string(), z.unknown()).optional().describe('action="add": provider credentials object (omit for native CLI auth; prefer connect or credentialsRef).'),
      credentialsRef: z.string().optional().describe('action="add": credential reference (env:NAME, dotenv:/abs/.env#KEY, file:/abs/path, aws-secrets://name#key, or stripe-projects://<env>/<provider>/<service>).'),
      credentialsKey: z.string().optional().describe('action="add": wrap scalar credentialsRef under this key (e.g. apiToken, packageReadToken). With action="connect" on github, opens the local key page.'),
      credentialsMap: z.record(z.string(), z.string()).optional().describe('action="add": map provider credential keys to dotenv or secret-manager source fields.'),
      scope: z.string().optional().describe('Optional scope (e.g. "example.com", "owner/repo", "org/*"). action="bootstrap" derives an exact repo scope from project and never creates global GCP access.'),
      project: projectField.describe('Hypervibe project name/id. Required explicitly for action="bootstrap". With no provider, lists with context; specify environment for GCP bootstrap/prepare.'),
      repositoryContext: z.boolean().optional().describe('Read-only discovery/describe: resolve current repo without importing spec/bindings (do not combine with project).'),
      gcpProjectId: z.string().optional().describe('Exact GCP project ID (defaults to environment hosting.gcpProjectId or repo connection; confirm bootstrap with preview ID).'),
      gcpProjectDisplayName: z.string().optional().describe('GCP project display name (4–30 chars) for new bootstrap projects or renaming a bootstrapped project.'),
      gcpOrganizationId: z.string().optional().describe('action="bootstrap": GCP org ID for new projects (auto-selected if one active org; required if multiple).'),
      region: z.string().trim().min(1).optional().describe('GCP bootstrap/prepare region for shared build resources (default us-central1).'),
      billingAccountName: z.string().optional().describe('action="bootstrap": exact open billing account name chosen from discovery; preview then confirm separately.'),
      recoverProjectState: z.string().trim().min(1).optional().describe('Recovery reference from a GCP bootstrap preview to repair local state and re-preview (omit confirm).'),
      gcpSetupPlanId: z.string().min(1).optional().describe('Saved GCP setup/access plan ID to continue using its browser approval (omit confirm).'),
      deployServiceAccountEmail: z.string().optional().describe('action="prepare": deploy service account email (defaults to Cloud Run connection SA).'),
      gcsAccess: z.enum(['inspect', 'lifecycle', 's3']).optional().describe('GCP prepare: grant GCS storage.viewer ("inspect"), storage.admin + runtime objectUser ("lifecycle"), or storage.hmacKeyAdmin ("s3").'),
      frontendAccess: z.literal('lifecycle').optional().describe('GCP prepare: grant Google-managed HTTPS frontend lifecycle access.'),
      recaptchaAccess: z.literal('assessments').optional().describe('GCP prepare: review runtime identity access for reCAPTCHA assessments.'),
      memorystoreAccess: z.enum(['inspect', 'lifecycle']).optional().describe('GCP prepare: grant roles/redis.viewer ("inspect") or roles/redis.admin ("lifecycle").'),
      queueAccess: z.enum(['lifecycle', 'remove']).optional().describe('GCP prepare: grant Pub/Sub queue lifecycle access or remove that exact role.'),
      vertexAiAccess: z.enum(['user']).optional().describe('GCP prepare: enable Vertex AI and grant roles/aiplatform.user to the runtime identity.'),
      purpose: z.string().max(160).optional().describe('action="connect": short phrase after "so it can" shown on the connect page.'),
      environment: z.string().optional().describe('Filter view="requirements", select the Google Cloud environment for google-project-access, bootstrap or prepare, or label the connect page.'),
      service: z.string().trim().min(1).optional().describe('Select the Cloud Run service for private browser access or keyless OpenAI or Anthropic setup.'),
      iapAccess: z.enum(['prepare', 'grant', 'revoke']).optional().describe('Cloud Run prepare with project, environment and service. Prepare Google sign-in, or grant or revoke browser access for the project’s signed-in Google account. Each change needs its saved review.'),
      setupPreviewId: z.string().uuid().optional().describe('Approved AWS or Azure setup preview ID.'),
      awsAccountId: z.string().regex(/^\d{12}$/).optional().describe('12-digit AWS account ID for approved connect or remove-project.'),
      azureSubscriptionId: z.string().uuid().optional().describe('Azure subscription UUID for connect or remove-project confirmation.'),
      azureApproved: z.literal(true).optional().describe('provider="azure" action="connect": set true only after user approves preview.'),
      budgetAccess: z.literal(true).optional().describe('GCP prepare: grant billing warning and notification channel access.'),
      workerAccess: z.enum(['check', 'lifecycle', 'queue']).optional().describe('GCP prepare: check worker state and direct project grants for the runtime account, or preview/apply SQL-waker ("lifecycle") or Cloud Tasks ("queue") worker setup.'),
      secretScopeAccess: z.enum(['lifecycle']).optional().describe('GCP prepare with environment: enforce per-service Secret Manager IAM identities (requires adminAuth or adminAccessTokenRef).'),
      adminAuth: z.literal('default').optional().describe('Use existing Google Application Default Credentials for bootstrap, worker check, or confirmed prepare.'),
      adminCredentialsJson: z.string().optional().describe('action="prepare": one-time admin SA JSON (not stored).'),
      adminCredentialsJsonRef: z.string().optional().describe('action="prepare": env:NAME or file:/abs/path to one-time admin SA JSON (not stored).'),
      adminAccessToken: z.string().optional().describe('action="prepare": one-time OAuth admin token (not stored).'),
      adminAccessTokenRef: z.string().optional().describe('action="prepare": env:NAME or file:/abs/path to one-time OAuth admin token (not stored).'),
      previewId: z.string().uuid().optional().describe('action="remove-project": previewId from preview, required with confirm=true.'),
      confirm: confirmField.describe('For action="bootstrap" or action="prepare", omit for a read-only preview and set true only after reviewing that preview.'),
    },
    wrapCommandHandler(async (input) => {
      if (input.action === 'login' || input.action === 'logout') {
        const { provider, project } = input;
        if (!project?.trim() || (provider !== 'cloudrun' && provider !== 'aws' && provider !== 'azure')
          || suppliedOptionNames(input).some(name => !['action', 'project', 'provider'].includes(name))) {
          return commandError('VALIDATION', `To sign ${input.action === 'login' ? 'in' : 'out'}, use only action="${input.action}", project and provider (cloudrun, aws or azure).`);
        }
        const owner = ctx.resolveProject({ project, readOnly: 'identity' });
        if (!owner) return commandError('NOT_FOUND', 'Check the project name. For a new checkout, read hv_spec and follow its instructions to record the project on this computer before signing in.');
        return input.action === 'login' ? chooseProjectLogin(ctx, owner, provider) : signOutProjectLogin(ctx, owner, provider);
      }
      if (input.view === 'google-project-access') {
        const { project, environment } = input;
        if (!project?.trim() || !environment?.trim() || suppliedOptionNames(input).some(name => !['view', 'project', 'environment'].includes(name))) {
          return commandError('VALIDATION', 'Use view="google-project-access" with only project and environment.');
        }
        return commandSuccess(await readGoogleProjectAccess(ctx, project, environment));
      }
      if (input.view === 'sign-ins') {
        if (!input.project?.trim() || suppliedOptionNames(input).some(name => !['view', 'project'].includes(name))) {
          return commandError('VALIDATION', 'Use view="sign-ins" with project alone to list that project\'s cloud sign-ins on this computer.');
        }
        const owner = ctx.resolveProject({ project: input.project, readOnly: 'identity' });
        if (!owner) return commandError('NOT_FOUND', 'Check the project name.');
        return commandSuccess(projectSignIns(ctx, owner));
      }
      if (input.view === 'cloud-accounts') {
        if (suppliedOptionNames(input).some(name => name !== 'view')) {
          return commandError('VALIDATION', 'Use view="cloud-accounts" alone to check local cloud sign-ins.');
        }
        return commandSuccess(await readLocalCloudAccounts());
      }
      const {
        provider,
        view,
        role,
        action,
        credentials,
        credentialsRef,
        credentialsKey,
        credentialsMap,
        scope: requestedScope,
        project: projectRef,
        repositoryContext,
        gcpProjectId,
        gcpProjectDisplayName,
        gcpOrganizationId,
        region,
        billingAccountName,
        recoverProjectState,
        gcpSetupPlanId,
        deployServiceAccountEmail,
        gcsAccess,
        memorystoreAccess, frontendAccess, recaptchaAccess,
        queueAccess,
        vertexAiAccess,
        workerAccess, budgetAccess,
        secretScopeAccess,
        purpose,
        environment,
        service,
        awsAccountId,
        azureSubscriptionId,
        azureApproved,
        setupPreviewId,
        adminAuth,
        adminCredentialsJson,
        adminCredentialsJsonRef,
        adminAccessToken,
        adminAccessTokenRef,
        previewId,
        confirm: explicitConfirmation,
      } = input;
      let scope = requestedScope;
      if (input.iapAccess) {
        const allowed = ['action', 'provider', 'project', 'environment', 'service', 'iapAccess', 'gcpSetupPlanId'];
        if (provider !== 'cloudrun' || action !== 'prepare' || !projectRef || !environment || !service ||
            suppliedOptionNames(input).some(name => !allowed.includes(name)) ||
            (gcpSetupPlanId !== undefined && !/^setup-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(gcpSetupPlanId))) {
          return commandError('VALIDATION', 'Review private browser access by itself with project, environment and service. Continue with the approved setup plan ID only.');
        }
        const result = await preparePrivateBrowser(ctx, projectRef, environment, service, input.iapAccess, gcpSetupPlanId);
        if (result.applied) return commandSuccess(result);
        const retryInput = { project: projectRef, environment, service, provider, action,
          iapAccess: input.iapAccess, gcpSetupPlanId: result.planId };
        return {
          ...commandSuccess(result, { agentInstruction: { action: 'ask_user', message: result.message } }),
          confirmation: { message: result.message, retryInput, completeInput: true },
        };
      }
      if (service !== undefined && (!environment || (action !== 'describe' && action !== 'connect')
        || (provider !== 'openai' && provider !== 'anthropic'))) {
        return commandError('VALIDATION', 'Choose an environment and service together for OpenAI or Anthropic setup.');
      }
      if (recaptchaAccess) {
        const allowed = ['project', 'environment', 'action', 'provider', 'recaptchaAccess', 'gcpSetupPlanId', 'gcpProjectId', 'region'];
        if (!projectRef || !environment || action !== 'prepare' || provider !== 'cloudrun' ||
            suppliedOptionNames(input).some(name => !allowed.includes(name))) {
          return commandError('VALIDATION', 'Select one Cloud Run environment and review reCAPTCHA access separately. Use the saved browser approval to continue.');
        }
      }
      if (setupPreviewId && (action !== 'connect' || (provider !== 'aws' && provider !== 'azure'))) {
        return commandError('VALIDATION', 'Use setupPreviewId with action="connect" for the AWS or Azure setup you reviewed.');
      }
      if (gcpProjectDisplayName !== undefined && (action !== 'bootstrap' || provider !== 'cloudrun')) {
        return commandError('VALIDATION', 'Use gcpProjectDisplayName with action="bootstrap" and provider="cloudrun".');
      }
      if (gcpOrganizationId !== undefined && (action !== 'bootstrap' || provider !== 'cloudrun')) {
        return commandError('VALIDATION', 'Use gcpOrganizationId with action="bootstrap" and provider="cloudrun".');
      }
      if (action === 'remove-project' || previewId !== undefined) {
        // Deletes cloud setup, so it accepts nothing but its own fields: the engine names which input identifies the target.
        const engine = provider ? cloudEngineForProjectRemoval(provider) : undefined;
        const removal = engine?.projectRemoval;
        if (action !== 'remove-project' || !engine?.removeProject || !removal) {
          return commandError('VALIDATION', 'action="remove-project" needs provider="cloudrun" (with gcpProjectId and adminAuth="default"), provider="aws" (with awsAccountId) or provider="azure", plus project; previewId is only for confirming it.');
        }
        const allowed = ['provider', 'action', 'project', removal.idInput, ...(removal.adminAuth ? ['adminAuth'] : []), 'previewId', 'confirm'];
        const cloudProjectId = { gcpProjectId, awsAccountId, azureSubscriptionId }[removal.idInput]?.trim() ?? '';
        if (suppliedOptionNames(input).some((name) => !allowed.includes(name)) || !projectRef?.trim() || (!cloudProjectId && !removal.idFromPreview) || (removal.adminAuth && adminAuth !== removal.adminAuth)) {
          return commandError('VALIDATION', removal.usage);
        }
        const owner = ctx.resolveProjectOrThrow({ project: projectRef });
        const result = await engine.removeProject({ project: owner, cloudProjectId, previewId, confirm: explicitConfirmation === true });
        const { success: _success, error, ...data } = result;
        if (!result.success) {
          return commandError(result.status === 'blocked' ? 'VALIDATION' : 'PROVIDER_ERROR', error ?? removal.failure, { details: data, next: ['hv_connections'] });
        }
        // Removing cloud setup is the user's decision: the preview goes to them, and no ready-made confirm call is handed back.
        return commandSuccess({ project: { id: owner.id, name: owner.name }, ...data }, result.mode === 'preview' ? {
          hint: `To confirm, call this again with the same fields plus ${removal.idFromPreview ? `${removal.idInput} (the id in the preview), ` : ''}previewId and confirm=true. The preview lasts ten minutes.`,
          agentInstruction: { action: 'ask_user', message: removal.ask(cloudProjectId, owner.name) },
        } : undefined);
      }
      const requireBrowserApproval = gcpSetupPlanId !== undefined && explicitConfirmation === undefined;
      const confirm = requireBrowserApproval || explicitConfirmation;
      if (requireBrowserApproval && !/^setup-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(gcpSetupPlanId!)) {
        return commandError('VALIDATION', 'Use the exact saved plan ID from the browser review.');
      }
      if (action === 'prepare' && provider === recaptchaProvider) {
        const allowed = ['action', 'provider', 'project', 'scope', 'environment', 'confirm', 'gcpSetupPlanId'];
        if (!projectRef || suppliedOptionNames(input).some(name => !allowed.includes(name))) {
          return commandError('VALIDATION', 'Select the app and its reCAPTCHA environment or exact repository#gcp:project scope. This setup uses your current Google sign-in.');
        }
        if (explicitConfirmation !== undefined) {
          return commandError('VALIDATION', 'Approve the saved reCAPTCHA API plan in the browser, then continue with its plan ID.');
        }
        const project = ctx.resolveProjectOrThrow({ project: projectRef });
        const target = recaptchaConnectionScope(project, environment, scope);
        if ('error' in target) return commandError('VALIDATION', target.error);
        const result = await prepareRecaptchaApi(project, target.scope, gcpSetupPlanId);
        if (result.enabled) return commandSuccess(result, { hint: 'Verify the Google reCAPTCHA connection, then preview the website key.' });
        if (!result.planId) return commandError('PROVIDER_ERROR', 'Google reCAPTCHA setup did not return a saved plan. Preview again.');
        const message = `Enable the Google reCAPTCHA API in ${result.gcpProjectId}? This prepares the project for keys and their usage charges. This step turns on the API.`;
        const retryInput = { project: project.name, provider, action, scope: target.scope, ...(environment && { environment }),
          gcpSetupPlanId: result.planId };
        return {
          ...commandSuccess(result, { agentInstruction: { action: 'ask_user', message } }),
          confirmation: { message, retryInput, completeInput: true },
        };
      }
      if (gcpSetupPlanId !== undefined && (!confirm || provider !== 'cloudrun' || recoverProjectState !== undefined
        || (action !== 'bootstrap' && action !== 'prepare'))) {
        return commandError('VALIDATION', 'Use gcpSetupPlanId for a Cloud Run bootstrap or preparation plan. Omit recoverProjectState. Omit confirm to use its saved browser approval.');
      }
      if (recoverProjectState !== undefined && (action !== 'bootstrap' || provider !== 'cloudrun'
        || confirm === true || !billingAccountName?.trim() || !gcpProjectId?.trim())) {
        return commandError('VALIDATION', 'Use recoverProjectState only for a Cloud Run bootstrap preview with its exact project ID and billing account. Omit confirm.');
      }
      if (view && provider) return commandError('VALIDATION', 'view is only available when listing connections. Omit provider.');
      const selectedRoles = role === undefined ? undefined : [...new Set(Array.isArray(role) ? role : [role])];
      // A provider's main credential is a valid selection even when nothing is pasted for it (GitHub's is the browser
      // sign-in): earlier setup actions named it, and the answer is then the sign-in guidance.
      const mainCredential = provider ? providerRegistry.getMetadata(provider)?.credentials?.defaultScalarKey : undefined;
      const knownRoles = selectedRoles?.filter(name => name !== mainCredential) ?? [];
      if (selectedRoles && (!provider || (action !== 'describe' && action !== 'connect') || connectionRoles(provider, knownRoles).length !== knownRoles.length)) {
        return commandError('VALIDATION', 'Use role with a registered credential field and action="describe" or action="connect".');
      }
      if (repositoryContext && projectRef !== undefined) {
        return invalidCall('Choose project or repositoryContext, not both.');
      }
      if (repositoryContext !== undefined && provider && action !== 'describe') {
        return commandError('VALIDATION', 'repositoryContext is accepted only for discovery or describe.');
      }
      const resolveGuidanceContext = async (useCheckout = false) => {
        let project: Project | null;
        let repositoryUrl: string | undefined;
        if (!repositoryContext && (!useCheckout || projectRef)) {
          project = projectRef ? await ctx.resolveProjectOrThrow({ project: projectRef, readOnly: true }) : null;
        } else {
          const directories = currentWorkspaceDirectories() ?? [primaryWorkspaceDirectory()];
          if (directories.length !== 1) throw new HvError('VALIDATION', 'repositoryContext requires one unambiguous client repository. Select a project explicitly when multiple repositories are open.');
          // Explicit workspace context disables the legacy sole-project fallback.
          project = await runWithWorkspaceDirectories(directories, async () => ctx.resolveProject({ readOnly: true }));
          if (!project) {
            repositoryUrl = detectGitRemoteUrl(directories[0]) ?? undefined;
            if (repositoryUrl && !normalizeGitRemoteIdentity(repositoryUrl)) {
              throw new HvError('VALIDATION', 'The current repository origin is not a supported remote URL. Supply an explicit non-secret scope for setup guidance.');
            }
          }
        }
        const context: ConnectionGuidanceContext = {
          ...(project ? { project: project.name, repositoryUrl: project.gitRemoteUrl } : {}),
          ...(repositoryUrl ? { repositoryUrl } : {}),
        };
        return { project, context };
      };
      if (!provider) {
        const mutationInput = action !== undefined
          || credentials !== undefined
          || credentialsRef !== undefined
          || credentialsKey !== undefined
          || credentialsMap !== undefined
          || scope !== undefined
          || region !== undefined
          || gcpProjectId !== undefined
          || billingAccountName !== undefined
          || deployServiceAccountEmail !== undefined
          || gcsAccess !== undefined
          || frontendAccess !== undefined || memorystoreAccess !== undefined
          || queueAccess !== undefined
          || vertexAiAccess !== undefined
          || workerAccess !== undefined || budgetAccess !== undefined
          || secretScopeAccess !== undefined
          || adminAuth !== undefined
          || adminCredentialsJson !== undefined
          || adminCredentialsJsonRef !== undefined
          || adminAccessToken !== undefined
          || adminAccessTokenRef !== undefined
          || confirm !== undefined;
        if (mutationInput) {
          return commandError('VALIDATION', 'provider is required when connection operation parameters are supplied.', {
          hint: 'Use hv_connections({}) to list globally, hv_connections({project}) to list in validated project context, or pass provider to add, verify, remove, prepare, or bootstrap.',
          });
        }
        const { project, context } = await resolveGuidanceContext();
        if (view !== 'requirements') {
          if (environment !== undefined) return commandError('VALIDATION', 'Use view="requirements" to filter project connection requirements by environment.');
          return listConnections(project, context);
        }
        if (!project) return commandError('VALIDATION', 'Select a project or an initialized repository to list its connection requirements.');
        const spec = new SpecStore().preview(project);
        if (environment !== undefined && !Object.hasOwn(spec?.environments ?? {}, environment)) {
          return commandError('NOT_FOUND', `Environment "${environment}" has no recorded spec in ${project.name}.`);
        }
        const required = spec ? requiredConnectionChecklist(ctx, spec, {
          environments: environment ? [environment] : undefined, gitRemoteUrl: project.gitRemoteUrl,
        }).required : [];
        return commandSuccess({ project: { id: project.id, name: project.name }, connections: spec?.environmentNames ? required.map(entry => ({ ...entry, environments: entry.environments.map(key => environmentName(spec.environmentNames, key)) })) : required },
          { hint: 'Follow each returned connectionAction with hv_connections. For other missing connections use action="describe" with the provider, project and scope.' });
      }

      const requestedAction = action ?? 'add';
      if ((provider === 'openai' || provider === 'anthropic') && (requestedAction === 'describe' || requestedAction === 'connect')) {
        const allowed = ['provider', 'project', 'action', 'environment', 'service', 'scope', 'purpose', 'repositoryContext'];
        if (suppliedOptionNames(input).some(key => !allowed.includes(key))) {
          return invalidCall('Provide only the AI setup target. Enter any administrator credential privately on the setup page.');
        }
        if (requestedAction === 'describe') {
          const { project: contextProject } = await resolveGuidanceContext();
          return commandSuccess(aiOidcGuidance(provider, {
            ...(contextProject ? { project: contextProject.name } : {}),
            ...(environment ? { environment } : {}), ...(service ? { service } : {}), ...(scope ? { scope } : {}),
          }), { next: ['hv_connections'] });
        }
      }
      const connecting = requestedAction === 'connect' ? cloudEngineForConnection(provider) : undefined;
      if (connecting?.connect) {
        const { project: connectProject } = await resolveGuidanceContext().catch(() => ({ project: undefined }));
        if (!connectProject) return commandError('VALIDATION', `provider="${provider}" action="connect" needs the project (run it from the app repository or pass project).`, { next: ['hv_connections'] });
        const specResult = new SpecStore().preview(connectProject);
        const step = await connecting.connect({ project: connectProject, ...(specResult ? { spec: specResult } : {}),
          input: { awsAccountId, azureSubscriptionId, azureApproved, setupPreviewId } });
        if (step.status === 'invalid') return commandError('VALIDATION', step.message ?? 'The connection input is invalid.', { next: ['hv_connections'] });
        if (step.status === 'failed') return commandError('PROVIDER_ERROR', step.message ?? 'The connection did not complete.', { next: ['hv_connections'] });
        if (step.status === 'connected') return commandSuccess(step.result, { ...(step.next ? { next: step.next } : {}) });
        return commandSuccess(step.result, { ...(step.hint ? { hint: step.hint } : {}),
          ...(step.ask ? { agentInstruction: { action: 'ask_user', message: step.ask } } : {}), next: ['hv_connections'] });
      }
      const pluginConnect = requestedAction === 'connect' ? getPluginConnectHandler(provider) : undefined;
      if (pluginConnect?.provider.connect) {
        const { project: contextProject } = await resolveGuidanceContext().catch(() => ({ project: undefined }));
        const repository = contextProject?.gitRemoteUrl ? parseGitHubRepoFromRemote(contextProject.gitRemoteUrl) : undefined;
        const result = await pluginConnect.provider.connect(
          createPluginConnectContext(ctx, pluginConnect.pluginName, pluginConnect.allowedProviders),
          {
            ...(scope?.trim() ? { scope: scope.trim() } : {}),
            context: {
              ...(contextProject?.name ? { project: contextProject.name } : {}),
              ...(repository ? { repository } : {}),
              ...(environment ? { environment } : {}),
              ...(purpose ? { purpose } : {}),
            },
          }
        );
        if (result.status === 'failed') {
          return commandError('VALIDATION', result.message, { next: ['hv_connections'] });
        }
        const { connectedHint, connectedNext, ...payload } = result;
        return result.status === 'connected'
          ? commandSuccess(payload, {
            ...(connectedHint ? { hint: connectedHint } : {}),
            next: connectedNext ?? ['hv_connections'],
          })
          : commandSuccess(payload, {
            hint: result.url ? 'Share the private page link. Call action="connect" again after the user finishes.' : result.message,
            next: ['hv_connections'],
          });
      }
      // One key pasted on Hypervibe's local page: a provider's management key, or the GitHub package key when it is named.
      const requestedKey = credentialsKey?.trim() || (typeof role === 'string' ? role : role?.length === 1 ? role[0] : undefined);
      const keyRole = requestedAction === 'connect' ? pastedKeyRole(provider, requestedKey) : undefined;
      if (keyRole) {
        const { project: contextProject } = provider === 'github' ? await resolveGuidanceContext(true)
          : await resolveGuidanceContext().catch(() => ({ project: undefined }));
        const keyScope = scope?.trim() || undefined;
        if (provider === 'github') {
          const spec = contextProject && new SpecStore().preview(contextProject);
          if (!spec || !usesGitHubImageKey(spec, environment)) return commandError('VALIDATION',
            'This key is for a hosting environment that pulls its deployment image from GitHub. Select the project and environment that needs the key. For GitHub access, use provider="github" action="connect".');
          const signedIn = ctx.repos.connections.findByProviderAndScope('github', normalizeConnectionScope(keyScope) ?? null);
          if (signedIn?.status !== 'verified') {
            return commandError('VALIDATION', `The GitHub package key is added to a GitHub connection, and none is verified ${keyScope ? `for ${keyScope}` : 'yet'}. Sign in first with hv_connections provider="github" action="connect"${keyScope ? ', or leave scope out to add the key to the sign-in' : ''}, then call this again.`, { next: ['hv_connections'] });
          }
        }
        const repository = contextProject?.gitRemoteUrl ? parseGitHubRepoFromRemote(contextProject.gitRemoteUrl) : undefined;
        const result = await connectProviderKeyInBrowser({ provider, ...(provider === 'github' ? { credentialKey: keyRole.credentialKey } : {}),
          ...(keyScope ? { scope: keyScope } : {}), context: {
            ...(contextProject?.name ? { project: contextProject.name } : {}), ...(repository ? { repository } : {}),
            ...(environment ? { environment } : {}), ...(purpose ? { purpose } : {}),
          } });
        return result.status === 'connected'
          ? commandSuccess(result, provider === 'github'
            ? { hint: 'Run hv_plan and hv_apply to send the key to the deploy workflow.', next: ['hv_plan'] }
            : { next: ['hv_launch', 'hv_plan'] })
          : commandSuccess(result, {
            hint: result.url ? 'Share the private page link. Call action="connect" again after the user finishes.' : result.message,
            next: ['hv_connections'],
          });
      }
      if (requestedAction === 'connect' && provider === 'github') {
        const { project } = await resolveGuidanceContext();
        let repository = scope?.trim() || parseGitHubRepoFromRemote(project?.gitRemoteUrl) || undefined;
        if (!repository) {
          const roots = currentWorkspaceDirectories() ?? [primaryWorkspaceDirectory()];
          if (roots.length === 1 && (!project || project.id === (await runWithWorkspaceDirectories(roots,
            async () => ctx.resolveProject({ readOnly: 'identity' })))?.id)) {
            repository = parseGitHubRepoFromRemote(detectGitRemoteUrl(roots[0]) ?? undefined) ?? undefined;
          }
        }
        const { connectGitHub } = await import('../application/github-sign-in.js');
        const result = await connectGitHub({ ...(repository ? { repository } : {}) });
        if (result.status === 'failed') return commandError('PROVIDER_ERROR', result.message, { next: ['hv_connections'] });
        if (result.status === 'waiting') return commandSuccess(result, {
          hint: `Show the user the code ${result.userCode} and the link ${result.verificationUrl}. They enter the code and click Authorize. Then call action="connect" provider="github" again; it waits for the approval.`,
          agentInstruction: { action: 'ask_user', message: `Ask the user to open ${result.verificationUrl}, enter the code ${result.userCode} and click Authorize.` },
          next: ['hv_connections'],
        });
        const access = result.repositoryAccess;
        if (access?.state === 'choose') return commandSuccess(result, {
          hint: `GitHub is connected as ${result.login}, but Hypervibe has not been let into ${access.repository}. Give the user this link to choose repositories: ${access.chooseUrl} . Then call action="connect" provider="github" again to check.`,
          agentInstruction: { action: 'ask_user', message: `Ask the user to open ${access.chooseUrl}, choose the account that owns ${access.repository}, and include that repository.` },
          next: ['hv_connections'],
        });
        return commandSuccess(result, { ...(access?.state === 'unknown' ? { warnings: [`GitHub is connected, but access to ${access.repository} could not be checked just now.`] } : {}),
          next: ['hv_launch', 'hv_plan'] });
      }
      if (requestedAction === 'connect' && (provider === 'openai' || provider === 'anthropic')) {
        const { project: contextProject } = await resolveGuidanceContext();
        const outcome = await connectAiOidcForProject({
          provider,
          ...(service ? { service } : {}),
          ...(contextProject ? { project: contextProject } : {}),
          ...(environment ? { environment } : {}),
          ...(scope ? { scope } : {}),
          ...(purpose ? { purpose } : {}),
        });
        if (!outcome.ok) return commandError('VALIDATION', outcome.error, { next: ['hv_connections'] });
        const result = outcome.result;
        if (result.status === 'failed') return commandError('PROVIDER_ERROR', result.message, { next: ['hv_connections'] });
        if (result.status === 'connected') {
          return commandSuccess(result, {
            hint: `Save specPatch.value under secrets.${result.specPatch.secretKey} with hv_spec, then run hv_plan and hv_apply to sync the non-secret OIDC variables.`,
            next: ['hv_spec', 'hv_plan'],
          });
        }
        const label = provider === 'openai' ? 'OpenAI' : 'Anthropic';
        return commandSuccess(result, {
          hint: result.url ? `Have the user finish keyless ${label} setup on the private page, then repeat this exact call with the same target.` : result.message,
          next: ['hv_connections'],
        });
      }
      if (requestedAction === 'connect') {
        if (provider !== 'cloudflare' || !scope?.trim()) {
          return commandError('VALIDATION', `action="connect" supports provider="github" (browser sign-in, or role="packageReadToken" for the package key page), ${keyPages.map((page) => `provider="${page.provider}"`).join(' or ')} (a page that takes the key), provider="cloudflare" with scope set to the domain to manage, provider="openai" or provider="anthropic" (one-click keyless OIDC setup), and provider="aws" or provider="azure".`, { next: ['hv_connections'] });
        }
        const { project: contextProject } = await resolveGuidanceContext().catch(() => ({ project: undefined }));
        const repository = contextProject?.gitRemoteUrl ? parseGitHubRepoFromRemote(contextProject.gitRemoteUrl) : undefined;
        const result = await connectCloudflareInBrowser({ domain: scope, context: {
          ...(contextProject?.name ? { project: contextProject.name } : {}), ...(repository ? { repository } : {}),
          ...(environment ? { environment } : {}), ...(purpose ? { purpose } : {}),
        } });
        return result.status === 'connected'
          ? commandSuccess(result, { next: ['hv_launch', 'hv_plan'] })
          : commandSuccess(result, {
            hint: result.url ? 'Share the private page link. Call action="connect" again after the user finishes.' : result.message,
            next: ['hv_connections'],
          });
      }
      // Stale connections for unregistered providers must stay removable.
      if (requestedAction !== 'remove' && !providerNames.includes(provider)) {
        return commandError('VALIDATION', `Unknown provider: ${provider}.`, {
          hint: `Available providers: ${providerNames.join(', ')}`,
        });
      }
      if (requestedAction === 'describe') {
        const incompatible = suppliedOptionNames({ credentials, credentialsRef, credentialsKey, credentialsMap,
          gcpProjectId, region, billingAccountName, deployServiceAccountEmail,
          gcsAccess, memorystoreAccess, frontendAccess, queueAccess, vertexAiAccess, workerAccess, budgetAccess, secretScopeAccess, adminAuth, adminCredentialsJson,
          adminCredentialsJsonRef, adminAccessToken, adminAccessTokenRef, confirm });
        if (incompatible.length) return invalidCall(`describe does not accept: ${incompatible.join(', ')}.`);
        const requestedImageKey = provider === 'github' && selectedRoles?.includes('packageReadToken');
        const { context: repositoryGuidance, project } = await resolveGuidanceContext(requestedImageKey);
        const spec = requestedImageKey && project ? new SpecStore().preview(project) : undefined;
        const formRoles = requestedImageKey && (!spec || !usesGitHubImageKey(spec, environment))
          ? selectedRoles?.filter(name => name !== 'packageReadToken') : selectedRoles;
        const context: ConnectionGuidanceContext = {
          ...repositoryGuidance,
          ...(environment ? { environment } : {}),
          ...(scope ? { scope } : {}),
        };
        const metadata = providerRegistry.getMetadata(provider) ?? secretManagerRegistry.getMetadata(provider)!;
        const connectionSetup = connectionSetupDetails(provider, { ...context, ...(formRoles ? { requiredCredentialKeys: formRoles } : {}) });
        return commandSuccess({
          provider: role ? { name: provider, displayName: metadata.displayName } : providerDiscoveryEntry(metadata, context),
          connectionSetup,
        }, {
          hint: 'Setup guidance only. No credential was resolved, connection verified or setup preview created. Provider-owned bootstrap takes precedence.',
        });
      }
      const sharedGcpFields = {
        gcpProjectId,
        region,
        adminAuth,
      };
      const prepareOnlyFields = {
        deployServiceAccountEmail,
        gcsAccess,
        memorystoreAccess, frontendAccess,
        queueAccess,
        vertexAiAccess,
        workerAccess, budgetAccess,
        secretScopeAccess,
        adminCredentialsJson,
        adminCredentialsJsonRef,
        adminAccessToken,
        adminAccessTokenRef,
      };
      const bootstrapOnlyFields = { billingAccountName };
      const credentialFields = { credentials, credentialsRef, credentialsKey, credentialsMap };
      const incompatible = suppliedOptionNames(requestedAction === 'prepare'
        ? { ...credentialFields, ...bootstrapOnlyFields, scope }
        : requestedAction === 'bootstrap'
          ? { ...credentialFields, ...prepareOnlyFields }
        : requestedAction === 'remove' || requestedAction === 'verify'
          ? {
            ...credentialFields,
            ...sharedGcpFields,
            ...prepareOnlyFields,
            ...bootstrapOnlyFields,
            confirm,
          }
          : {
            ...sharedGcpFields,
            ...prepareOnlyFields,
            ...bootstrapOnlyFields,
            confirm,
          });
      if (incompatible.length > 0) {
        return commandError(
          'VALIDATION',
          `action="${requestedAction}" received options for another connection action: ${incompatible.join(', ')}.`,
          { hint: `Remove the listed options and pass only fields documented for action="${requestedAction}".` }
        );
      }
      if (requestedAction === 'add' && !credentialsRef && (credentialsKey !== undefined || credentialsMap !== undefined)) {
        return commandError('VALIDATION', 'credentialsKey and credentialsMap require credentialsRef for action="add".');
      }
      if (requestedAction === 'add' && credentialsKey !== undefined && credentialsMap !== undefined) {
        return invalidCall('Pass either credentialsKey or credentialsMap for action="add", not both.');
      }
      if (requestedAction === 'prepare' && adminCredentialsJson && adminCredentialsJsonRef) {
        return invalidCall('Pass either adminCredentialsJson or adminCredentialsJsonRef, not both.');
      }
      if (requestedAction === 'prepare' && adminAccessToken && adminAccessTokenRef) {
        return invalidCall('Pass either adminAccessToken or adminAccessTokenRef, not both.');
      }
      if (requestedAction === 'prepare' && region && provider !== 'cloudrun') {
        return commandError('VALIDATION', 'region is supported only when preparing the shared cloudrun connection.');
      }
      if (requestedAction === 'prepare' && gcsAccess && provider !== 'cloudrun') {
        return commandError('VALIDATION', 'gcsAccess is supported only when preparing the shared cloudrun connection.');
      }
      if (frontendAccess && (!environment || !projectRef || suppliedOptionNames(input).some(key =>
        !['action', 'provider', 'project', 'environment', 'region', 'gcpProjectId', 'frontendAccess', 'gcpSetupPlanId'].includes(key)))) {
        return commandError('VALIDATION', 'Select the project and environment. Use the saved deployment identity and approve HTTPS frontend access on the review page.');
      }
      if (frontendAccess && (provider !== 'cloudrun' || requestedAction !== 'prepare' || secretScopeAccess || queueAccess || vertexAiAccess || workerAccess || gcsAccess || memorystoreAccess || budgetAccess)) {
        return commandError('VALIDATION', 'Review frontendAccess by itself when preparing the Cloud Run connection for a Google HTTPS frontend.');
      }
      if (requestedAction === 'prepare' && memorystoreAccess && provider !== 'cloudrun') {
        return commandError('VALIDATION', 'memorystoreAccess is supported only when preparing the shared cloudrun connection.');
      }
      if (budgetAccess && (requestedAction !== 'prepare' || provider !== 'cloudrun' || gcsAccess || memorystoreAccess || queueAccess || vertexAiAccess || workerAccess || secretScopeAccess)) {
        return commandError('VALIDATION', 'Review Google project billing warning access separately with action="prepare" and provider="cloudrun".');
      }
      if (requestedAction === 'prepare' && workerAccess && provider !== 'cloudrun') {
        return commandError('VALIDATION', 'workerAccess is supported only when preparing the shared cloudrun connection.');
      }
      if (workerAccess === 'check' && (requestedAction !== 'prepare' || confirm || gcpSetupPlanId || gcsAccess || memorystoreAccess || queueAccess || vertexAiAccess || budgetAccess || secretScopeAccess)) {
        return commandError('VALIDATION', 'Use action="prepare" to check worker permissions on their own. Omit confirmation and other preparation options.');
      }
      if (requestedAction === 'prepare' && secretScopeAccess) {
        if (provider !== 'cloudrun' || !environment) return commandError('VALIDATION', 'secretScopeAccess is supported only when preparing cloudrun for one named environment.');
        const other = suppliedOptionNames({ gcsAccess, memorystoreAccess, frontendAccess, queueAccess, vertexAiAccess, workerAccess, budgetAccess, deployServiceAccountEmail, adminCredentialsJson, adminCredentialsJsonRef });
        if (other.length) return commandError('VALIDATION', `secretScopeAccess is reviewed on its own and signs in with adminAuth="default" or an access token; remove: ${other.join(', ')}.`);
      }
      if (requestedAction === 'prepare' && queueAccess && provider !== 'cloudrun') {
        return commandError('VALIDATION', 'queueAccess is supported only when preparing the shared cloudrun connection.');
      }
      if (vertexAiAccess && (requestedAction !== 'prepare' || provider !== 'cloudrun' || gcsAccess || memorystoreAccess || queueAccess || workerAccess || budgetAccess || frontendAccess || secretScopeAccess)) {
        return commandError('VALIDATION', 'Review Vertex AI access separately with action="prepare" and provider="cloudrun".');
      }
      if (requestedAction === 'prepare' && queueAccess === 'remove' && (gcsAccess || memorystoreAccess || vertexAiAccess)) {
        return commandError(
          'VALIDATION',
          'queueAccess="remove" is an exact removal-only operation and cannot be combined with GCS, Memorystore, or Vertex AI grants.'
        );
      }
      const adminJsonSupplied = adminCredentialsJson !== undefined || adminCredentialsJsonRef !== undefined;
      const adminTokenSupplied = adminAccessToken !== undefined || adminAccessTokenRef !== undefined;
      const adminDefaultSupplied = adminAuth === 'default';
      if (requestedAction === 'prepare' && [adminJsonSupplied, adminTokenSupplied, adminDefaultSupplied].filter(Boolean).length > 1) {
        return commandError('VALIDATION', 'Pass one admin authentication method for action="prepare": default Google credentials, service-account JSON, or an access token.');
      }
      if (requestedAction === 'prepare' && workerAccess !== 'check' && !confirm && (adminJsonSupplied || adminTokenSupplied || adminDefaultSupplied)) {
        return commandError('VALIDATION', 'Admin credentials are accepted only with confirm=true for action="prepare".', {
          hint: 'Run the credential-free preview first, then pass adminAuth="default" or exactly one admin credential reference with confirm=true.',
        });
      }
      if (requestedAction === 'prepare' && !frontendAccess && !recaptchaAccess && confirm && !adminJsonSupplied && !adminTokenSupplied && !adminDefaultSupplied) {
        return commandError('VALIDATION', 'confirm=true requires one admin authentication method for action="prepare".', {
          hint: 'Prefer adminAuth="default" to use existing Google Application Default Credentials. Explicit adminCredentialsJsonRef or adminAccessTokenRef remain available when intentional.',
        });
      }
      if (requestedAction === 'bootstrap' && provider !== 'cloudrun') {
        return invalidCall('action="bootstrap" is supported only with provider="cloudrun". It creates both Cloud Run and Cloud SQL connections.');
      }
      if (requestedAction === 'bootstrap' && confirm && !gcpProjectId?.trim()) {
        return commandError('VALIDATION', 'Confirmed bootstrap requires the exact gcpProjectId returned by the preview.');
      }
      if (requestedAction === 'bootstrap' && !projectRef?.trim()) {
        return commandError('VALIDATION', 'project is required for action="bootstrap" so Hypervibe never stores GCP access against an inferred project.');
      }
      if (requestedAction === 'bootstrap' && adminAuth !== 'default') {
        return commandError('VALIDATION', 'adminAuth="default" is required for action="bootstrap".', {
          hint: 'Hypervibe uses your current Google Application Default Credentials in memory for this one-time setup and never stores them.',
        });
      }
      if (requestedAction === 'bootstrap' && confirm && gcpProjectDisplayName === undefined && !billingAccountName?.trim()) {
        return commandError('VALIDATION', 'confirm=true requires the exact billingAccountName returned by the bootstrap preview.', {
          hint: 'Run the same bootstrap call without confirm first, then choose one exact openBillingAccounts[].name value.',
        });
      }
      const project = projectRef
        ? ctx.resolveProjectOrThrow({ project: projectRef })
        : null;
      if (provider === recaptchaProvider && ['add', 'verify', 'remove'].includes(requestedAction)) {
        const selected = recaptchaConnectionScope(project, environment, scope, requestedAction === 'remove' ? undefined : ctx);
        if ('error' in selected) return commandError('VALIDATION', selected.error);
        scope = selected.scope;
      }
      const guidanceContext = { scope, environment, project: project?.name, repositoryUrl: project?.gitRemoteUrl };
      const projectContext = project
        ? { project: { id: project.id, name: project.name } }
        : {};

      // Browser approval authorizes a specific saved plan. Every setup path must carry that scope with confirmation.
      const setupConfirmation = { confirm, ...(gcpSetupPlanId && { gcpSetupPlanId }),
        ...(requireBrowserApproval && { requireBrowserApproval: true }) };
      if (requestedAction === 'bootstrap') {
        const targetProject = project!;
        const payload = await runGcpBootstrap({
          project: targetProject,
          ...gcpSetupSelection(ctx, targetProject, { environment, gcpProjectId, scope, region, planningOrConfirming: Boolean(billingAccountName || confirm || gcpProjectDisplayName) }),
          ...(environment !== undefined ? { environment } : {}),
          gcpProjectId,
          scope,
          billingAccountName,
          ...(gcpProjectDisplayName !== undefined && { gcpProjectDisplayName }),
          ...(gcpOrganizationId !== undefined && { gcpOrganizationId }),
          ...(recoverProjectState ? { recoverProjectState } : {}),
          ...setupConfirmation,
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
              ...commandSuccess({ project: { id: targetProject.id, name: targetProject.name }, ...payload }, {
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
            { project: { id: targetProject.id, name: targetProject.name }, ...payload },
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
          { project: { id: targetProject.id, name: targetProject.name }, ...payload },
          { next: ['hv_plan'] }
        );
      }

      if (requestedAction === 'prepare') {
        const targetProject = project ?? ctx.resolveProjectOrThrow();
        const selection = gcpSetupSelection(ctx, targetProject, { environment, gcpProjectId, region, planningOrConfirming: true, prepare: true,
          checkWorkerAccess: workerAccess === 'check', recaptchaAccess });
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
          const scoped = await prepareSecretScopeAccess(ctx, { project: targetProject, spec: new SpecStore().get(targetProject)?.spec, environmentName: environment!,
            requestedGcpProjectId: gcpProjectId, adminAccessToken: resolvedAdminAccessToken, confirmation: setupConfirmation });
          if (!scoped.success) return commandError('PROVIDER_ERROR', String(scoped.error ?? 'Service identity setup failed'), { details: scoped });
          return commandSuccess({ project: { id: targetProject.id, name: targetProject.name }, ...scoped }, { next: confirm ? ['hv_plan'] : ['hv_connections'] });
        }
        const payload = await runCloudPrepare({
          project: targetProject,
          ...selection,
          ...(environment !== undefined ? { environmentName: environment } : {}),
          provider,
          gcpProjectId,
          deployServiceAccountEmail,
          gcsAccess,
          memorystoreAccess, frontendAccess, recaptchaAccess,
          queueAccess,
          vertexAiAccess,
          workerAccess, budgetAccess,
          ...setupConfirmation,
          adminAuth: (frontendAccess || recaptchaAccess) && confirm ? 'default' : adminAuth,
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
        if ((frontendAccess || recaptchaAccess) && !confirm) {
          if (payload.mode !== 'preview' || typeof payload.planId !== 'string') {
            return commandError('PROVIDER_ERROR', 'The Google access preview did not return a saved plan.');
          }
          const message = recaptchaAccess
            ? `Allow all services using the shared app identity for ${targetProject.name} (${environment}) to create and annotate reCAPTCHA checks in ${selection.environmentProjectId}? Google may charge for checks. This does not deploy code or change keys.`
            : 'Approve the Google certificate and load-balancer permissions for the deployment identity in ' + (selection.environmentProjectId ?? gcpProjectId ?? targetProject.name) + '.';
          return { ...commandSuccess({ ...projectContext, ...payload }, { agentInstruction: { action: 'ask_user', message } }),
            confirmation: { message, retryInput: { action: 'prepare', provider, project: projectRef!, environment: environment!,
              ...(recaptchaAccess && { recaptchaAccess }), ...(frontendAccess && { frontendAccess }),
              ...(gcpProjectId && { gcpProjectId }), ...(region && { region }), gcpSetupPlanId: payload.planId }, completeInput: true } };
        }
        if (workerAccess === 'check') return commandSuccess({ ...projectContext, ...payload });
        return commandSuccess({ ...projectContext, ...payload }, payload.mode === 'preview'
          ? { hint: 'Recommended: re-run with confirm=true and adminAuth="default" to use existing Google Application Default Credentials. Explicit adminCredentialsJsonRef or adminAccessTokenRef remain available when intentional.' }
          : { next: ['hv_plan'] });
      }

      if (requestedAction === 'remove') {
        const result = deleteConnection(provider, scope);
        if (!result.success) {
          return commandError('NOT_FOUND', result.error!);
        }
        return commandSuccess({ ...projectContext, provider, scope: scope || 'global', removed: true });
      }

      if (requestedAction === 'add') {
        if (credentials && credentialsRef) {
          return invalidCall('Pass either credentials or credentialsRef, not both.');
        }
        const nativeCliAuth = providerRegistry.getMetadata(provider)?.credentials?.supportsNativeCliAuth === true
          || secretManagerRegistry.getMetadata(provider)?.credentials?.supportsNativeCliAuth === true;
        if (!credentials && !credentialsRef && !nativeCliAuth) {
          return commandError('VALIDATION', 'credentials are required for action="add".', {
            details: setupDetails(provider, guidanceContext),
            hint: `Recommended: use credentialsRef="env:NAME" for exported tokens, credentialsRef="dotenv:/absolute/path/.env#KEY" for existing .env files, or credentialsRef="file:/absolute/path" for JSON credentials. Raw credentials={...} is still accepted if intentional. ${formatConnectionGuidance(provider, guidanceContext)}`,
          });
        }

        let credentialsToSave: Record<string, unknown>;
        const credentialsResolution: Record<string, ResolvedCredentialSource> = {};
        try {
          // Only a secret-manager lookup needs project context to select its connection.
          const projectForSecretRef = credentialsRef && parseSecretRef(credentialsRef.trim()) ? project ?? ctx.resolveProject({}) : null;
          credentialsToSave = credentialsRef
            ? await parseCredentialRef(provider, credentialsRef, credentialsKey, credentialsMap, {
              ...(projectForSecretRef ? { projectId: projectForSecretRef.id } : {}),
              onResolved: (key, source) => { credentialsResolution[key] = source; },
            })
            : credentials ?? { authMode: 'default' };
        } catch (error) {
          return commandError('VALIDATION', error instanceof Error ? error.message : String(error), {
            details: setupDetails(provider, guidanceContext),
            hint: `Use credentialsRef="env:NAME" for exported tokens, credentialsRef="dotenv:/absolute/path/.env#KEY" for existing .env files, credentialsRef="file:/absolute/path" for JSON credentials, a secret-manager ref like aws-secrets://name#key, or stripe-projects://<environment>/<provider>/<service> for an already-pulled active Stripe Projects environment. Raw credentials={...} is still accepted if intentional. ${formatConnectionGuidance(provider, guidanceContext)}`,
          });
        }

        if (provider === recaptchaProvider) {
          const problem = recaptchaCredentialScopeProblem(credentialsToSave, scope);
          if (problem) return commandError('VALIDATION', problem);
        }
        const credentialsSource = credentialsRef
          ? refKind(credentialsRef)
          : !credentials && nativeCliAuth
            ? 'native-cli'
            : 'inline';
        const saved = await saveConnection(provider, credentialsToSave, scope, { credentialsSource, credentialsRef, credentialsKey, credentialsMap,
          ...(Object.keys(credentialsResolution).length ? { credentialsResolution } : {}) });
        if (!saved.success) {
          return commandError('VALIDATION', saved.error!, {
            details: setupDetails(provider, guidanceContext),
            hint: `Fix the credentials object to match the provider schema and retry. ${formatConnectionGuidance(provider, guidanceContext)}`,
          });
        }

        // Auto-verify so one call does add + verify.
        const verified = saved.verification ?? await verifyConnection(provider, scope);
        if (verified.kind === 'changed') return commandError('VALIDATION', verified.error);
        if (verified.kind !== 'verified') {
          return commandError('PROVIDER_ERROR', verified.error ?? 'Verification failed.', {
            details: { connection: saved.connection, ...setupDetails(provider, guidanceContext) },
            hint: `The connection was saved but failed verification. Confirm the token type and permissions, then re-run hv_connections provider="${provider}" action="verify" or action="add" with corrected credentials. ${formatConnectionGuidance(provider, guidanceContext)}`,
          });
        }

        const roles = connectionRoles(provider, Object.keys(credentialsToSave));
        const data = {
          ...projectContext,
          provider,
          scope: scope || 'global',
          status: 'verified',
          message: verified.message,
          credentialsSource,
          ...(roles.length ? { configuredRoles: redactExactValues(roles.map(role => {
            const source = credentialsResolution[role.credentialKey!];
            const sourceField = source?.sourceField ?? source?.sourceKey;
            return { issuer: role.issuer, ...(sourceField ? { sourceField } : {}),
              destinationRole: role.destinationRole, connectionField: role.credentialKey, scope: scope ?? 'global' };
          }), Object.values(credentialsToSave).filter((value): value is string => typeof value === 'string')) } : {}),
          ...verified.data,
          ...(saved.dependenciesInstalled ? { dependenciesInstalled: saved.dependenciesInstalled } : {}),
          ...(saved.dependencyErrors ? { dependencyErrors: saved.dependencyErrors } : {}),
        };
        return commandSuccess(data, warningExtras(data));
      }

      // action === 'verify'
      const verified = await verifyConnection(provider, scope);
      switch (verified.kind) {
        case 'verified':
        {
          const data = {
            ...projectContext,
            provider,
            scope: scope || 'global',
            status: 'verified',
            message: verified.message,
            ...verified.data,
          };
          return commandSuccess(data, warningExtras(data));
        }
        case 'not_found':
          return commandError('NOT_FOUND', verified.error, {
            details: setupDetails(provider, guidanceContext),
            hint: `Add the connection first with hv_connections provider="${provider}" action="add". ${formatConnectionGuidance(provider, guidanceContext)}`,
          });
        case 'unknown_provider':
          return commandError('UNSUPPORTED', verified.error);
        case 'changed':
          return commandError('VALIDATION', verified.error);
        default:
          return commandError('PROVIDER_ERROR', verified.error, {
            details: setupDetails(provider, guidanceContext),
            hint: `Confirm the token type and permissions, then re-run hv_connections provider="${provider}" action="add" with corrected credentials. ${formatConnectionGuidance(provider, guidanceContext)}`,
          });
      }
    })
  );

  async function listConnections(project: Project | null, guidanceContext: ConnectionGuidanceContext) {
      const connections = ctx.repos.connections.findAll().map((c) => ({
        provider: c.provider,
        scope: c.scope ?? 'global',
        status: c.status,
        lastVerifiedAt: c.lastVerifiedAt,
      }));

      const availableProviders: Record<string, ProviderDiscoveryEntry[]> = {};
      for (const p of providerRegistry.all()) {
        const category = p.metadata.category;
        availableProviders[category] = availableProviders[category] ?? [];
        availableProviders[category].push(providerDiscoveryEntry(p.metadata, guidanceContext));
      }
      for (const p of secretManagerRegistry.all()) {
        availableProviders['secrets'] = availableProviders['secrets'] ?? [];
        availableProviders['secrets'].push(providerDiscoveryEntry(p.metadata, guidanceContext));
      }

      const discoveryHint = CONTEXTUAL_SETUP_HINT + ' This list is credential discovery only, not completed scoped setup. If a concrete task is blocked, use hv_connections with provider only when a safe credentialsRef is already available, the provider declares a native/default credential chain, or the user requested the bounded first-GCP bootstrap. Otherwise offer to help connect credentials the user already controls or prepare a value-free handoff naming the provider, scope, and blocked task for the person who manages that access. Do not assume provider membership or run hv_plan, hv_apply, or hv_deploy to bypass the missing connection.';
      return commandSuccess(
        {
          ...(project ? { project: { id: project.id, name: project.name } } : {}),
          connections,
          availableProviders,
        },
        {
          hint: connections.length === 0
            ? `No connections yet. Recommended: hv_connections provider="<name>" credentialsRef="env:NAME", credentialsRef="dotenv:/absolute/path/.env#KEY", or credentialsRef="file:/absolute/path" for JSON credentials. Raw credentials={...} is still accepted if the user intentionally wants chat entry. ${discoveryHint}`
            : discoveryHint,
        }
      );
  }
}
