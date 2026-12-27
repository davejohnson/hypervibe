import type { Project } from '../domain/entities/project.entity.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import { parseGitHubRepoFromRemote } from '../lib/git-remote.js';
import { EnvironmentRepository } from '../adapters/db/repositories/environment.repository.js';
import { engineGcpAdapter } from './infrastructure-engine.js';
import { gcpRuntimeBinding } from './gcp-environment-runtime.js';
import { gcpServiceIdentityEmail } from '../domain/services/gcp-secret-scope.js';
import { resolveEnvironmentWorkloadAccess } from '../domain/services/workload-access.js';
import { gcpSecretScopeGate, secretScopePrepareCall } from './gcp-secret-scope.js';
import { verifiedGoogleAiAccount } from '../adapters/providers/gcp/gcp-ai-identity.js';
import {
  provisionAnthropicWorkloadIdentity,
  provisionOpenAiWorkloadIdentity,
  type AiOidcTarget,
  type AnthropicOidcProvisionResult,
  type FetchLike,
  type OpenAiOidcProvisionResult,
} from '../domain/services/ai-oidc-provisioner.js';
import {
  ANTHROPIC_WIF_SETUP_URL,
  GCP_OIDC_ISSUER,
  GITHUB_ACTIONS_OIDC_ISSUER,
  WORKLOAD_IDENTITY_PROVIDERS,
} from '../domain/services/workload-identity-federation.js';
import { contextRows, type ConnectContext } from './local-connect-page.js';
import { escapeHtml, servePastePage, type LocalPasteResult } from './local-paste-page.js';
import { CREDENTIAL_PAGES, keySetupFor } from '../domain/services/connection-roles.js';
import type { ConnectionSetupDetails } from '../domain/services/connection-guidance.js';
import { requestingAgent } from './requesting-agent.js';

export type AiOidcSetupProvider = 'openai' | 'anthropic';

export function aiOidcGuidance(provider: AiOidcSetupProvider, context: {
  project?: string; environment?: string; service?: string; scope?: string;
}) {
  const meta = WORKLOAD_IDENTITY_PROVIDERS[provider];
  const input = { action: 'connect', provider, ...context };
  const setupDocsUrl = context.environment
    ? (provider === 'openai' ? 'https://developers.openai.com/api/docs/guides/workload-identity-federation/google-cloud'
      : 'https://platform.claude.com/docs/en/manage-claude/wif-providers/gcp')
    : meta.docsUrl;
  return {
    provider: { name: provider, displayName: meta.serviceName }, connectionAction: { command: 'hv_connections', input },
    connectionSetup: {
      provider, setupMethod: 'native', setupDocsUrl, setupUrls: [meta.setupUrl],
      recommendedSetupUrl: meta.setupUrl,
      requiredPermissions: [provider === 'openai' ? 'OpenAI Organization Admin' : 'Anthropic org:admin OAuth'],
      credentialExample: 'hv_connections ' + Object.entries(input).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(' '),
      ...(context.project ? { project: context.project } : {}), ...(context.scope ? { scope: context.scope } : {}),
    } satisfies ConnectionSetupDetails,
  };
}

export interface AiOidcSpecPatch {
  secretKey: 'OPENAI_API_KEY' | 'ANTHROPIC_API_KEY';
  value: {
    ownership: 'federated';
    provider: 'openai' | 'anthropic';
    environments?: string[];
    services?: string[];
    githubActions?: { repository: true } | { environments: string[] };
    federation:
      | { identityProviderId: string; serviceAccountId: string; audience: string }
      | { federationRuleId: string; organizationId: string; serviceAccountId: string; workspaceId: string; audience: string };
  };
}

export type AiOidcSetupResult =
  | (LocalPasteResult & { status: 'waiting'; keySetup: ReturnType<typeof keySetupFor>[] })
  | (LocalPasteResult & { status: 'failed' })
  | (LocalPasteResult & {
      status: 'connected';
      provisioned: OpenAiOidcProvisionResult | AnthropicOidcProvisionResult;
      specPatch: AiOidcSpecPatch;
    });

const COMPLETED_TTL_MS = 10 * 60 * 1000;
const completedProvisions = new Map<string, {
  provisioned: OpenAiOidcProvisionResult | AnthropicOidcProvisionResult;
  specPatch: AiOidcSpecPatch;
  message: string;
  expiresAt: number;
}>();

/** Build the exact non-secret `secrets.<KEY>` entry ready for `hv_spec`. */
export function buildAiOidcSpecPatch(
  provisioned: OpenAiOidcProvisionResult | AnthropicOidcProvisionResult,
  target: AiOidcTarget
): AiOidcSpecPatch {
  const targetBinding = target.kind === 'github-actions'
    ? { githubActions: target.environment ? { environments: [target.environment] } : { repository: true as const } }
    : { environments: [target.environment], ...(target.service ? { services: [target.service] } : {}) };

  if (provisioned.provider === 'openai') {
    return {
      secretKey: 'OPENAI_API_KEY',
      value: {
        ownership: 'federated',
        provider: 'openai',
        ...targetBinding,
        federation: {
          identityProviderId: provisioned.identityProviderId,
          serviceAccountId: provisioned.serviceAccountId,
          audience: provisioned.audience,
        },
      },
    };
  }
  return {
    secretKey: 'ANTHROPIC_API_KEY',
    value: {
      ownership: 'federated',
      provider: 'anthropic',
      ...targetBinding,
      federation: {
        federationRuleId: provisioned.federationRuleId,
        organizationId: provisioned.organizationId,
        serviceAccountId: provisioned.serviceAccountId,
        workspaceId: provisioned.workspaceId,
        audience: provisioned.audience,
      },
    },
  };
}

function targetSummary(target: AiOidcTarget): { label: string; scope: string; issuer: string; trustRow: string } {
  if (target.kind === 'github-actions') {
    const scope = target.environment ? `${target.repository}:${target.environment}` : target.repository;
    return {
      label: `GitHub Actions (${target.repository}${target.environment ? ` / ${target.environment}` : ''})`,
      scope,
      issuer: GITHUB_ACTIONS_OIDC_ISSUER,
      trustRow: `repository == ${target.repository}${target.environment ? `, environment == ${target.environment}` : ''}`,
    };
  }
  return {
    label: target.service ? `${target.service} in ${target.environment} (Google Cloud Run)` : `Google Cloud Run (${target.environment})`,
    scope: JSON.stringify([target.environment, target.service, target.gcpServiceAccountEmail, target.subject]),
    issuer: GCP_OIDC_ISSUER,
    trustRow: `${target.gcpServiceAccountEmail} (Google ID ${target.subject})`,
  };
}

function pruneCompleted(): void {
  const now = Date.now();
  for (const [k, v] of completedProvisions) {
    if (v.expiresAt <= now) completedProvisions.delete(k);
  }
}

/**
 * Opens a one-time local page on 127.0.0.1 to accept a one-time OpenAI Admin API key
 * or short-lived Anthropic org:admin OAuth token, provisions keyless OIDC resources via
 * the vendor's official Admin API, discards the admin credential immediately in memory
 * (never saved to disk), and returns only the non-secret federation IDs + hv_spec patch.
 */
export async function setupAiOidcInBrowser(params: {
  provider: AiOidcSetupProvider;
  projectName: string;
  target: AiOidcTarget;
  recheckTarget?: () => Promise<void>;
  /** Optional OpenAI project ID (proj_...) or Anthropic workspace ID (wrkspc_...). */
  vendorContainerId?: string;
  context?: Partial<ConnectContext>;
  waitMs?: number;
  openBrowser?: (url: string) => void;
  fetchImpl?: FetchLike;
  baseUrl?: string;
}): Promise<AiOidcSetupResult> {
  pruneCompleted();
  const targetInfo = targetSummary(params.target);
  const sessionKey = JSON.stringify(['ai-oidc', params.provider, params.projectName, targetInfo.scope, params.vendorContainerId]);

  const prior = completedProvisions.get(sessionKey);
  if (prior) {
    completedProvisions.delete(sessionKey);
    return {
      status: 'connected',
      provider: params.provider,
      scope: targetInfo.scope,
      message: prior.message,
      provisioned: prior.provisioned,
      specPatch: prior.specPatch,
    };
  }

  const context: ConnectContext = { ...params.context, agent: params.context?.agent ?? requestingAgent() };
  const accept = async (credential: string): Promise<{ ok: true; message: string } | { ok: false; error: string }> => {
    try {
      await params.recheckTarget?.();
      const provisioned = params.provider === 'openai'
        ? await provisionOpenAiWorkloadIdentity({
            adminApiKey: credential,
            projectName: params.projectName,
            target: params.target,
            ...(params.vendorContainerId ? { openaiProjectId: params.vendorContainerId } : {}),
            ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
            ...(params.baseUrl ? { baseUrl: params.baseUrl } : {}),
          })
        : await provisionAnthropicWorkloadIdentity({
            adminOAuthToken: credential,
            projectName: params.projectName,
            target: params.target,
            ...(params.vendorContainerId ? { workspaceId: params.vendorContainerId } : {}),
            ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
            ...(params.baseUrl ? { baseUrl: params.baseUrl } : {}),
          });
      const specPatch = buildAiOidcSpecPatch(provisioned, params.target);
      const message = params.provider === 'openai'
        ? `Keyless OpenAI OIDC is configured for ${targetInfo.label} (no static API key stored).`
        : `Keyless Anthropic OIDC is configured for ${targetInfo.label} (no static API key stored).`;
      completedProvisions.set(sessionKey, {
        provisioned,
        specPatch,
        message,
        expiresAt: Date.now() + COMPLETED_TTL_MS,
      });
      return { ok: true, message };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'Keyless OIDC setup failed. Check your credential and try again.',
      };
    }
  };

  const isOpenAi = params.provider === 'openai';
  const google = params.target.kind === 'cloudrun';
  const rows: Array<[string, string]> = [
    ...contextRows(context),
    ['Target', targetInfo.label],
    ['OIDC issuer', targetInfo.issuer],
    [google ? 'Google account' : 'Trusted claim', targetInfo.trustRow],
  ];
  if (params.vendorContainerId) rows.push([isOpenAi ? 'OpenAI project' : 'Anthropic workspace', params.vendorContainerId]);
  const targetNote = params.vendorContainerId ? '' : ` To choose a specific ${isOpenAi ? 'OpenAI project' : 'Anthropic workspace'}, close this page and supply its ID first.`;
  const stop = 'Close this page before submitting to cancel. To revoke access later, remove the provider trust rule.';
  const antCommand = 'ant auth login --profile admin --admin && ant auth print-credentials --profile admin --access-token';
  const result = await servePastePage({
    key: sessionKey,
    provider: params.provider,
    scope: targetInfo.scope,
    accept,
    ...(params.waitMs !== undefined ? { waitMs: params.waitMs } : {}),
    ...(params.openBrowser ? { openBrowser: params.openBrowser } : {}),
    spec: isOpenAi
      ? {
          tabTitle: 'Set up keyless OpenAI OIDC',
          eyebrow: 'Keyless OpenAI (OIDC)',
          titleHtml: `Set up keyless OpenAI access for <span class="nowrap">${escapeHtml(params.projectName)}</span>`,
          leadHtml: 'Give the target below access to OpenAI with short-lived tokens. This creates or reuses a service account and trust rule. Updating your app is a separate step.' + targetNote,
          rows,
          link: {
            url: CREDENTIAL_PAGES.openaiAdmin.setupUrl,
            label: 'Create a temporary OpenAI Admin key',
            hintHtml: 'Use an Organization Admin key. Delete it in OpenAI after setup or if you cancel.',
          },
          input: {
            label: 'OpenAI Organization Admin key',
            placeholder: 'OpenAI Admin key',
            button: 'Set up keyless OIDC',
            missing: 'Paste the OpenAI Organization Admin key.',
          },
          details: {
            summary: 'What Hypervibe will create in OpenAI',
            items: [
              { name: 'OIDC Workload Identity Provider', why: `trust short-lived tokens from ${targetInfo.issuer}` },
              { name: 'Project service account (zero static keys)', why: 'separate non-human identity; any auto-generated API key is deleted immediately' },
              { name: 'Federation rule', why: `restrict access strictly to ${targetInfo.trustRow}` },
            ],
            note: 'Your Admin key is used once in memory and never saved to disk. ' + stop,
          },
          done: {
            title: 'Keyless OpenAI OIDC is ready',
            note: 'The Admin key was discarded from memory and only non-secret federation IDs were returned.',
          },
          agent: context.agent,
          storedWhere: 'Used once in memory and discarded — never saved to disk',
        }
      : {
          tabTitle: 'Set up keyless Anthropic OIDC',
          eyebrow: 'Keyless Anthropic (OIDC)',
          titleHtml: `Set up keyless Anthropic access for <span class="nowrap">${escapeHtml(params.projectName)}</span>`,
          leadHtml: 'Give the target below access to Anthropic with short-lived tokens. This creates or reuses a developer service account and trust rule. Updating your app is a separate step.' + targetNote
            + `<br>Prefer manual setup? <a href="${ANTHROPIC_WIF_SETUP_URL}" target="_blank" rel="noopener noreferrer">Use Anthropic Console</a> and close this page.`,
          rows,
          sourceHintHtml: 'Run this Anthropic CLI command to get a short-lived <code>org:admin</code> OAuth token. Paste it only on this page.',
          sourceCopy: { label: 'Command', value: antCommand },
          input: {
            label: 'Anthropic org:admin OAuth token',
            placeholder: 'Anthropic OAuth token',
            button: 'Set up keyless OIDC',
            missing: 'Paste the short-lived Anthropic org:admin OAuth token.',
          },
          details: {
            summary: 'What Hypervibe will create in Anthropic',
            items: [
              { name: 'Federation issuer', why: `trust short-lived tokens from ${targetInfo.issuer}` },
              { name: 'Developer service account', why: 'separate non-human identity with zero static API keys' },
              { name: 'Federation rule', why: `restrict access to ${targetInfo.trustRow} with audience https://api.anthropic.com` },
            ],
            note: 'Your short-lived OAuth token is used once in memory and never saved to disk. ' + stop,
          },
          done: {
            title: 'Keyless Anthropic OIDC is ready',
            note: 'The short-lived OAuth token was discarded from memory and only non-secret federation IDs were returned.',
          },
          agent: context.agent,
          storedWhere: 'Used once in memory and discarded — never saved to disk',
        },
  });

  if (result.status === 'failed') return { ...result, status: result.status };
  if (result.status === 'waiting') {
    // Anthropic requires a short-lived OAuth credential, never a static API key.
    const keySetup = isOpenAi ? [keySetupFor('OpenAI Organization Admin key', CREDENTIAL_PAGES.openaiAdmin)] : [];
    return { ...result, status: result.status, keySetup };
  }
  const done = completedProvisions.get(sessionKey);
  completedProvisions.delete(sessionKey);
  if (!done) {
    return { status: 'failed', provider: params.provider, scope: targetInfo.scope, message: 'OIDC provisioning finished without a result. Retry action="connect".' };
  }
  return {
    ...result,
    status: 'connected',
    provisioned: done.provisioned,
    specPatch: done.specPatch,
  };
}

/**
 * Resolve the exact OIDC target (GitHub Actions repository or Cloud Run runtime service account)
 * for a Hypervibe project and open the one-time local browser setup page.
 */
export async function connectAiOidcForProject(params: {
  provider: AiOidcSetupProvider;
  project?: Project;
  environment?: string;
  service?: string;
  scope?: string;
  purpose?: string;
  waitMs?: number;
  openBrowser?: (url: string) => void;
  fetchImpl?: FetchLike;
  baseUrl?: string;
}): Promise<{ ok: true; result: AiOidcSetupResult } | { ok: false; error: string }> {
  const scopeVal = params.scope?.trim();
  const isContainerScope = scopeVal
    ? (params.provider === 'openai' ? scopeVal.startsWith('proj_') : scopeVal.startsWith('wrkspc_'))
    : false;
  const vendorContainerId = isContainerScope ? scopeVal : undefined;
  const repoScope = !isContainerScope ? scopeVal : undefined;
  if (params.environment && repoScope) return { ok: false, error: 'For Cloud Run, use the OpenAI project ID or Anthropic workspace ID as scope, or omit it.' };

  let target: AiOidcTarget;
  let recheckTarget: (() => Promise<void>) | undefined;
  let projectName = params.project?.name;
  let repository = repoScope || parseGitHubRepoFromRemote(params.project?.gitRemoteUrl) || undefined;

  if (params.environment) {
    if (!params.project) {
      return {
        ok: false,
        error: `Setting up keyless ${params.provider === 'openai' ? 'OpenAI' : 'Anthropic'} for environment "${params.environment}" requires a project. Pass project or run from the app repository.`,
      };
    }
    const spec = new SpecStore().preview(params.project);
    const envSpec = spec?.environments?.[params.environment];
    if (!envSpec) {
      return {
        ok: false,
        error: `Environment "${params.environment}" is not declared in ${params.project.name}'s spec.`,
      };
    }
    if (envSpec.hosting.provider === 'railway') {
      return {
        ok: false,
        error: `Environment "${params.environment}" uses Railway, which has no workload identity. Omit environment to set up GitHub Actions OIDC, or use a delegated static key for Railway.`,
      };
    }
    if (envSpec.hosting.provider !== 'cloudrun') {
      return {
        ok: false,
        error: `Automatic one-click OIDC setup currently supports GitHub Actions and Google Cloud Run environments. For ${envSpec.hosting.provider}, follow the issuer and claim instructions from hv_plan.`,
      };
    }
    const { project, environment, service } = params;
    const resolveAccount = async () => {
      const current = new SpecStore().preview(project);
      const declared = current?.environments[environment];
      if (!current || declared?.hosting.provider !== 'cloudrun') throw new Error('Select a Cloud Run environment.');
      const workloadAccess = resolveEnvironmentWorkloadAccess(current, environment);
      const names = Object.keys(workloadAccess.workloads);
      const soleIdentity = names.length === 1 ? workloadAccess.workloads[names[0]!]?.identity : undefined;
      if (!service && (names.length !== 1 || (soleIdentity?.kind === 'dedicated' && soleIdentity.reasons.includes('explicit')))) {
        throw new Error('Choose one service for AI access. Pass its name as service.');
      }
      if (service && workloadAccess.workloads[service]?.identity.kind !== 'dedicated') {
        if (declared.hosting.gcpRuntimeSecretGrants) {
          throw new Error(`Give ${service} its own Google identity with gcpRuntimeIdentity="dedicated". Review ${secretScopePrepareCall(project, environment)} and apply the workload plan before connecting AI access.`);
        }
        throw new Error(`Give ${service} its own Google identity before connecting AI access. Limit a credential to that service and finish the reviewed service identity setup.`);
      }
      const environments = new EnvironmentRepository();
      const deployed = environments.findByProjectAndName(project.id, environment);
      if (!deployed) throw new Error('Deploy the selected service before setting up AI access.');
      const adapter = await engineGcpAdapter(project, declared.hosting, deployed);
      if (!adapter) throw new Error('Connect the selected Google Cloud project first.');
      const connection = adapter.engineConnection();
      const projectId = connection.projectId;
      const runtime = gcpRuntimeBinding(deployed, projectId)?.email ?? connection.runtimeServiceAccountEmail;
      if (!runtime) throw new Error('The Google runtime account is missing.');
      const token = await adapter.engineAccessToken();
      let email = runtime;
      let subject: string | undefined;
      if (service) {
        email = gcpServiceIdentityEmail(projectId, environment, service);
        const access = await gcpSecretScopeGate({ repos: { environments } }, project, current, environment,
          { gcpProjectId: projectId, runtimeServiceAccountEmail: runtime, accessToken: async () => token });
        if (access.blocked) throw new Error(access.blocked);
        subject = access.dedicatedRuntimeAccounts?.[email];
        if (email === runtime || access.identities[service] !== email || (declared.services[service]?.gcpRuntimeIdentity && !subject)) {
          throw new Error('Finish and verify the Google service identity setup before connecting AI access.');
        }
      }
      const account = await verifiedGoogleAiAccount({ projectId, region: declared.hosting.region, email, service: service ?? names[0],
        exclusive: Boolean(service), bindings: deployed.platformBindings, token });
      if (subject && subject !== account.subject) throw new Error('The Google account changed while checking AI access.');
      return account;
    };
    const account = await resolveAccount();
    target = { kind: 'cloudrun', environment, ...account, ...(service ? { service } : {}) };
    recheckTarget = async () => {
      const latest = await resolveAccount();
      if (latest.subject !== account.subject || latest.gcpServiceAccountEmail !== account.gcpServiceAccountEmail) {
        throw new Error('The Google account changed. Start setup again to review the new identity.');
      }
    };
  } else {
    if (!repository) {
      const spec = params.project ? new SpecStore().preview(params.project) : undefined;
      repository = spec?.github?.repository;
    }
    if (!repository || !/^[^/\s]+\/[^/\s]+$/.test(repository)) {
      return {
        ok: false,
        error: `Pass project (with a GitHub repository) or scope="owner/repo" so Hypervibe knows which GitHub repository to trust in ${params.provider === 'openai' ? 'OpenAI' : 'Anthropic'}.`,
      };
    }
    projectName = projectName ?? repository.split('/')[1] ?? repository;
    target = { kind: 'github-actions', repository };
  }

  const result = await setupAiOidcInBrowser({
    provider: params.provider,
    projectName: projectName ?? 'app',
    target,
    ...(recheckTarget ? { recheckTarget } : {}),
    ...(vendorContainerId ? { vendorContainerId } : {}),
    context: {
      ...(params.project?.name ? { project: params.project.name } : {}),
      ...(repository ? { repository } : {}),
      ...(params.environment ? { environment: params.environment } : {}),
      ...(params.purpose ? { purpose: params.purpose } : {}),
    },
    ...(params.waitMs !== undefined ? { waitMs: params.waitMs } : {}),
    ...(params.openBrowser ? { openBrowser: params.openBrowser } : {}),
    ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
    ...(params.baseUrl ? { baseUrl: params.baseUrl } : {}),
  });
  return { ok: true, result };
}

