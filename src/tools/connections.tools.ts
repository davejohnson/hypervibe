import { chooseProjectLogin, projectSignIns, signOutProjectLogin } from '../application/project-login.js';
import { environmentName } from '../domain/spec/environment-names.js';
import { recaptchaConnectionScope, recaptchaCredentialScopeProblem } from '../application/recaptcha-connection.js';
import { recaptchaProvider } from '../domain/spec/recaptcha.js';
import { redactExactValues } from '../utils/redact-exact-values.js';
import { connectionRoles, keyPageProviders, pastedKeyRole } from '../domain/services/connection-roles.js';
import { requiredConnectionChecklist, usesGitHubImageKey } from '../application/spec-connections.js';
import { cloudEngineForConnection, cloudEngineForProjectRemoval } from '../application/cloud-engines.js';
import { readGoogleDnsZone, readGoogleProjectAccess, readLocalCloudAccounts } from '../application/cloud-login.js';
import { parseCredentialRef, type ResolvedCredentialSource } from '../application/credential-reference.js';
import { executeCloudConnectionSetup } from '../application/connection-setup.js';
import { preparePrivateBrowser } from '../application/google-private-browser.js';
import { prepareGoogleDnsApi } from '../application/google-dns-setup.js';
import { resolveConnectionSetupAuthorization } from '../application/setup-authorization.js';
import { isValidSetupPlanId, PREVIEW_AUTHORIZATION } from '../domain/plan/setup-authorization.js';
import { parseGitHubRepoFromRemote } from '../lib/git-remote.js';
import type { CommandRegistrar } from '../application/commands.js';
import { z } from 'zod';
import {
  providerRegistry,
  type ProviderMetadata,
} from '../domain/registry/provider.registry.js';
import { secretManagerRegistry } from '../domain/registry/secretmanager.registry.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import { connectProviderKeyInBrowser } from '../application/local-connect-page.js';
import {
  CLOUDFLARE_PLUGIN_PACKAGE,
  missingCloudflarePluginMessage,
} from '../domain/plan/cloudflare-plugin.contract.js';
import { hasActiveCloudflareIntegration } from '../domain/registry/cloudflare-integration.registry.js';
import {
  SENDGRID_PLUGIN_PACKAGE,
  missingSendGridPluginMessage,
} from '../domain/plan/sendgrid-plugin.contract.js';
import { hasActiveSendGridIntegration } from '../domain/registry/sendgrid-integration.registry.js';
import { getPluginConnectHandler } from '../plugin/registry.js';
import { createPluginConnectContext } from '../plugin/runtime-context.js';
import { aiOidcGuidance, connectAiOidcForProject } from '../application/ai-oidc-setup.js';
import { saveConnection, verifyConnection, deleteConnection } from '../domain/services/connection-ops.service.js';
import { isTransientFailureDiagnostic, type FailureDiagnostic } from '../domain/errors/failure-diagnostic.js';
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
    'Manage encrypted provider connections. {} lists every connection/provider; {project} lists saved connections with contextual setup links (use repositoryContext for the current repo, view="requirements" for needed connections). When a form is needed, call hv_connections with action="describe", provider and the known non-secret scope before presenting a credential form (Do not supply credentials, credentialsRef or confirmation to describe; Do not initialize a project solely to obtain setup guidance). Copy the returned recommendedSetupUrl verbatim and share setupDocsUrl when present. Prefer action="connect" for browser sign-in or local key pages (GitHub, AWS, Azure, Cloudflare, SendGrid, ' + keyPages.map((page) => page.issuer).join(', ') + ', GitHub packageReadToken) and action="bootstrap" with provider="cloudrun" for opinionated GCP setup; otherwise prefer credentialsRef. Credentials are never returned.',
    {
      view: z.enum(['catalog', 'requirements', 'cloud-accounts', 'sign-ins', 'google-project-access', 'google-dns-zone']).optional().describe('Read-only view: catalog (default), requirements (needs project/repo, optional environment), cloud-accounts (local AWS/Azure/GCP sign-ins), sign-ins (project cloud sign-ins), google-project-access (project and environment only, checks whether the selected Google account can manage access), or google-dns-zone (project, environment and exact domain in scope, including before delegation).'),
      role: z.union([z.string(), z.array(z.string()).min(1)]).optional().describe('Credential field selector for describe or connect (e.g. GitHub packageReadToken).'),
      provider: z.string().optional().describe(`Provider name (omit to list; available: ${providerNames.join(', ')}). remove also accepts unregistered providers.`),
      action: z.enum(['add', 'describe', 'verify', 'remove', 'prepare', 'bootstrap', 'connect', 'login', 'logout', 'remove-project']).optional().describe('With provider (default "add"): "describe" (read-only setup guidance), "connect" (browser sign-in or local key page for GitHub/AWS/Azure/Cloudflare/SendGrid/' + keyPageNames + '; role="packageReadToken" for GitHub image-pull key), "bootstrap" (one-time GCP setup), "prepare" (explicit GCP IAM/API grants), "verify", "remove", "login"/"logout" (with project + cloudrun/aws/azure to manage local browser sign-in), or "remove-project" (delete GCP project or remove AWS/Azure setup after all environments are torn down; preview then confirm with previewId).'),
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
      iapAccess: z.enum(['prepare', 'grant', 'revoke', 'grant-clients', 'revoke-clients']).optional().describe('Cloud Run prepare with project, environment and service. Prepare Google sign-in, grant or revoke the signed-in person’s access, or review the configured desktop client and worker health check with grant-clients or revoke-clients. Each change needs its own browser approval.'),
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
      if (input.view === 'google-dns-zone') {
        const { project, environment, scope } = input;
        if (!project?.trim() || !environment?.trim() || !scope?.trim()
          || suppliedOptionNames(input).some(name => !['view', 'project', 'environment', 'scope'].includes(name))) {
          return commandError('VALIDATION', 'Use view="google-dns-zone" with only project, environment and the exact domain in scope.');
        }
        return commandSuccess(await readGoogleDnsZone(ctx, project, environment, scope));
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
      if (action === 'prepare' && provider && providerRegistry.getMetadata(provider)?.lifecycle?.dns?.projectSetup === 'google-dns-api') {
        const allowed = ['action', 'provider', 'project', 'environment', 'gcpSetupPlanId'];
        if (!projectRef?.trim() || !environment?.trim() || suppliedOptionNames(input).some(name => !allowed.includes(name)) ||
            (gcpSetupPlanId !== undefined && !isValidSetupPlanId(gcpSetupPlanId))) {
          return commandError('VALIDATION', 'Review Cloud DNS with project and environment only. Continue with the approved setup plan ID.');
        }
        const result = await prepareGoogleDnsApi(ctx, projectRef, environment,
          gcpSetupPlanId === undefined ? PREVIEW_AUTHORIZATION : { mode: 'browser_approval', planId: gcpSetupPlanId });
        if (result.enabled) return commandSuccess(result);
        const retryInput = { project: projectRef, environment, provider, action, gcpSetupPlanId: result.planId };
        return {
          ...commandSuccess(result, { agentInstruction: { action: 'ask_user', message: result.message } }),
          confirmation: { message: result.message, retryInput, completeInput: true },
        };
      }
      if (input.iapAccess) {
        const allowed = ['action', 'provider', 'project', 'environment', 'service', 'iapAccess', 'gcpSetupPlanId'];
        if (provider !== 'cloudrun' || action !== 'prepare' || !projectRef || !environment || !service ||
            suppliedOptionNames(input).some(name => !allowed.includes(name)) ||
            (gcpSetupPlanId !== undefined && !isValidSetupPlanId(gcpSetupPlanId))) {
          return commandError('VALIDATION', 'Review private browser access by itself with project, environment and service. Continue with the approved setup plan ID only.');
        }
        const authorization = gcpSetupPlanId !== undefined
          ? { mode: 'browser_approval' as const, planId: gcpSetupPlanId }
          : PREVIEW_AUTHORIZATION;
        const result = await preparePrivateBrowser(ctx, projectRef, environment, service, input.iapAccess, authorization);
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
      const recaptchaApiPrepare = action === 'prepare' && provider === recaptchaProvider;
      const setupAuth = resolveConnectionSetupAuthorization({
        provider,
        action,
        confirm: explicitConfirmation,
        gcpSetupPlanId,
        recoverProjectState,
        recaptchaApi: recaptchaApiPrepare,
      });
      if (!setupAuth.ok) {
        return commandError('VALIDATION', setupAuth.error);
      }
      const confirm = setupAuth.authorization.mode !== 'preview' ? true : explicitConfirmation;
      if (recaptchaApiPrepare) {
        return executeCloudConnectionSetup(ctx, {
          provider: recaptchaProvider,
          action: 'prepare',
          project: projectRef,
          scope,
          environment,
          authorization: setupAuth.authorization,
          rawInput: input,
        });
      }
      if (recoverProjectState !== undefined && (action !== 'bootstrap' || provider !== 'cloudrun'
        || confirm === true || !billingAccountName?.trim() || !gcpProjectId?.trim())) {
        return commandError('VALIDATION', 'Use recoverProjectState only for a Cloud Run bootstrap preview with its exact project ID and billing account. Omit confirm.');
      }
      if (view && provider) return commandError('VALIDATION', 'view is only available when listing connections. Omit provider.');
      if (provider && action !== 'remove') {
        if (provider === 'sendgrid' && !hasActiveSendGridIntegration()) {
          const msg = missingSendGridPluginMessage(action === 'connect' ? 'Connecting SendGrid' : 'Managing SendGrid connections');
          return commandError('UNSUPPORTED', msg, {
            details: { pluginMissing: true, package: SENDGRID_PLUGIN_PACKAGE },
            hint: msg,
          });
        }
        if (provider === 'cloudflare' && !hasActiveCloudflareIntegration()) {
          const msg = missingCloudflarePluginMessage(action === 'connect' ? 'Connecting Cloudflare' : 'Managing Cloudflare connections');
          return commandError('UNSUPPORTED', msg, {
            details: { pluginMissing: true, package: CLOUDFLARE_PLUGIN_PACKAGE },
            hint: msg,
          });
        }
      }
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
      if (requestedAction === 'connect' && provider === 'sendgrid' && !hasActiveSendGridIntegration()) {
        const msg = missingSendGridPluginMessage('Connecting SendGrid');
        return commandError('UNSUPPORTED', msg, {
          details: { pluginMissing: true, package: SENDGRID_PLUGIN_PACKAGE },
          hint: msg,
        });
      }
      const pluginConnect = requestedAction === 'connect' ? getPluginConnectHandler(provider) : undefined;
      if (pluginConnect?.provider.connect) {
        const requestedPluginKey = credentialsKey?.trim() || (typeof role === 'string' ? role : role?.length === 1 ? role[0] : undefined);
        if (requestedPluginKey) {
          const validKeys = (pluginConnect.provider.roles ?? []).map((entry) => entry.credentialKey).filter(Boolean);
          if (validKeys.length > 0 && !validKeys.includes(requestedPluginKey)) {
            return commandError('VALIDATION', `action="connect" for provider="${provider}" does not accept key "${requestedPluginKey}". Supported keys: ${validKeys.join(', ')}.`, { next: ['hv_connections'] });
          }
        }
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
        if (provider === 'cloudflare' && !hasActiveCloudflareIntegration()) {
          const msg = missingCloudflarePluginMessage('Connecting Cloudflare');
          return commandError('UNSUPPORTED', msg, {
            details: { pluginMissing: true, package: CLOUDFLARE_PLUGIN_PACKAGE },
            hint: msg,
          });
        }
        return commandError('VALIDATION', `action="connect" supports provider="github" (browser sign-in, or role="packageReadToken" for the package key page), ${keyPages.map((page) => `provider="${page.provider}"`).join(' or ')} (a page that takes the key), provider="openai" or provider="anthropic" (one-click keyless OIDC setup), provider="aws" or provider="azure", and installed plugin providers with a connect flow (such as provider="cloudflare" with scope set to the domain, or provider="sendgrid").`, { next: ['hv_connections'] });
      }
      // Re-read live provider registrations so removing a plugin while the server is
      // running immediately fails closed instead of hitting stale metadata.
      const activeProviderNames = [...new Set([...providerRegistry.names(), ...secretManagerRegistry.names()])];
      // Stale connections for unregistered providers must stay removable.
      if (requestedAction !== 'remove' && provider === 'sendgrid' && !hasActiveSendGridIntegration()) {
        const msg = missingSendGridPluginMessage('Managing SendGrid connections');
        return commandError('UNSUPPORTED', msg, {
          details: { pluginMissing: true, package: SENDGRID_PLUGIN_PACKAGE },
          hint: msg,
        });
      }
      if (requestedAction !== 'remove' && !activeProviderNames.includes(provider)) {
        if (provider === 'cloudflare' && !hasActiveCloudflareIntegration()) {
          const msg = missingCloudflarePluginMessage('Managing Cloudflare connections');
          return commandError('UNSUPPORTED', msg, {
            details: { pluginMissing: true, package: CLOUDFLARE_PLUGIN_PACKAGE },
            hint: msg,
          });
        }
        return commandError('VALIDATION', `Unknown provider: ${provider}.`, {
          hint: `Available providers: ${activeProviderNames.join(', ')}`,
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
        const metadata = providerRegistry.getMetadata(provider) ?? secretManagerRegistry.getMetadata(provider);
        if (!metadata) {
          if (provider === 'cloudflare' && !hasActiveCloudflareIntegration()) {
            const msg = missingCloudflarePluginMessage('Managing Cloudflare connections');
            return commandError('UNSUPPORTED', msg, {
              details: { pluginMissing: true, package: CLOUDFLARE_PLUGIN_PACKAGE },
              hint: msg,
            });
          }
          return commandError('VALIDATION', `Unknown provider: ${provider}.`, {
            hint: `Available providers: ${activeProviderNames.join(', ')}`,
          });
        }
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
      if (requestedAction === 'bootstrap' || requestedAction === 'prepare') {
        return executeCloudConnectionSetup(ctx, {
          provider,
          action: requestedAction,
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
          frontendAccess,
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
          authorization: setupAuth.authorization,
          rawInput: input,
        });
      }
      if (requestedAction === 'add' && !credentialsRef && (credentialsKey !== undefined || credentialsMap !== undefined)) {
        return commandError('VALIDATION', 'credentialsKey and credentialsMap require credentialsRef for action="add".');
      }
      if (requestedAction === 'add' && credentialsKey !== undefined && credentialsMap !== undefined) {
        return invalidCall('Pass either credentialsKey or credentialsMap for action="add", not both.');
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
          const diagnostic = 'diagnostic' in verified ? verified.diagnostic : undefined;
          const transient = isTransientFailureDiagnostic(diagnostic);
          return commandError('PROVIDER_ERROR', verified.error ?? 'Verification failed.', {
            details: {
              connection: saved.connection,
              ...(transient ? {} : setupDetails(provider, guidanceContext)),
              ...(diagnostic ? { diagnostic } : {}),
            },
            hint: verificationFailureHint(provider, scope, diagnostic, guidanceContext, true),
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
        default: {
          const diagnostic = 'diagnostic' in verified ? verified.diagnostic : undefined;
          const transient = isTransientFailureDiagnostic(diagnostic);
          return commandError('PROVIDER_ERROR', verified.error, {
            details: {
              ...(transient ? {} : setupDetails(provider, guidanceContext)),
              ...(diagnostic ? { diagnostic } : {}),
            },
            hint: verificationFailureHint(provider, scope, diagnostic, guidanceContext, false),
          });
        }
      }
    })
  );

  function verificationFailureHint(
    provider: string,
    scope: string | undefined,
    diagnostic: FailureDiagnostic | undefined,
    guidanceContext: ConnectionGuidanceContext,
    savedJustNow: boolean
  ): string {
    if (isTransientFailureDiagnostic(diagnostic)) {
      const wait = diagnostic?.category === 'rate_limit' && diagnostic.retryAfterSeconds !== undefined && diagnostic.retryAfterSeconds > 0
        ? ` after waiting about ${diagnostic.retryAfterSeconds} seconds`
        : ' once connectivity or the provider recovers';
      const scopeArg = scope ? ` scope=${JSON.stringify(scope)}` : '';
      const prefix = savedJustNow ? 'The connection was saved, but verification hit a transient error.' : 'Verification hit a transient error.';
      return `${prefix} The saved credential was not proven invalid — retry hv_connections provider="${provider}"${scopeArg} action="verify"${wait} instead of replacing credentials.`;
    }
    const prefix = savedJustNow
      ? `The connection was saved but failed verification. Confirm the token type and permissions, then re-run hv_connections provider="${provider}" action="verify" or action="add" with corrected credentials.`
      : `Confirm the token type and permissions, then re-run hv_connections provider="${provider}" action="add" with corrected credentials.`;
    return `${prefix} ${formatConnectionGuidance(provider, guidanceContext)}`;
  }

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
