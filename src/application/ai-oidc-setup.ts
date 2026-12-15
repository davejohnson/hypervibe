import type { Project } from '../domain/entities/project.entity.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import { parseGitHubRepoFromRemote } from '../lib/git-remote.js';
import { EnvironmentRepository } from '../adapters/db/repositories/environment.repository.js';
import { engineGcpAdapter } from './infrastructure-engine.js';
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
} from '../domain/services/workload-identity-federation.js';
import { contextRows, type ConnectContext } from './local-connect-page.js';
import { escapeHtml, servePastePage, type LocalPasteResult } from './local-paste-page.js';
import { CREDENTIAL_PAGES } from '../domain/services/connection-roles.js';
import { requestingAgent } from './requesting-agent.js';

export type AiOidcSetupProvider = 'openai' | 'anthropic';

export interface AiOidcSpecPatch {
  secretKey: 'OPENAI_API_KEY' | 'ANTHROPIC_API_KEY';
  value: {
    ownership: 'federated';
    provider: 'openai' | 'anthropic';
    environments?: string[];
    githubActions?: { repository: true } | { environments: string[] };
    federation:
      | { identityProviderId: string; serviceAccountId: string; audience: string }
      | { federationRuleId: string; organizationId: string; serviceAccountId: string; workspaceId: string; audience: string };
  };
}

export type AiOidcSetupResult =
  | (LocalPasteResult & { status: 'waiting'; keySetup: { key: string; recommendedSetupUrl: string }[] })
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
    : { environments: [target.environment] };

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
    label: `Google Cloud Run (${target.environment})`,
    scope: `${target.environment}:${target.gcpServiceAccountEmail}`,
    issuer: GCP_OIDC_ISSUER,
    trustRow: `email == ${target.gcpServiceAccountEmail}`,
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
  const sessionKey = `ai-oidc:${params.provider}:${params.projectName}:${targetInfo.scope}:${params.vendorContainerId ?? ''}`;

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
          leadHtml: `${escapeHtml(context.agent)} will create your OpenAI OIDC provider, keyless service account, and trust rule automatically so no static OpenAI API key ever sits in GitHub or the cloud.`,
          rows: [
            ...contextRows(context),
            ['Target', targetInfo.label],
            ['OIDC issuer', targetInfo.issuer],
            ['Trusted claim', targetInfo.trustRow],
          ],
          link: {
            url: CREDENTIAL_PAGES.openaiAdmin,
            label: 'Create a temporary OpenAI Admin key',
            hintHtml: 'Create an <strong>Organization Admin key</strong> (you can delete it right after this completes). Standard project API keys cannot manage Workload Identity.',
          },
          input: {
            label: 'OpenAI Organization Admin key',
            placeholder: 'Paste your OpenAI Admin key (sk-admin-...)',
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
            note: 'Your Admin key is used once in memory and never saved to disk. You may revoke it in OpenAI as soon as setup finishes.',
          },
          done: {
            title: 'Keyless OpenAI OIDC is ready',
            note: 'The Admin key was discarded from memory and only non-secret federation IDs were returned.',
          },
          agent: context.agent,
          checkedAgainst: 'api.openai.com',
          storedWhere: 'Used once in memory and discarded — never saved to disk',
        }
      : {
          tabTitle: 'Set up keyless Anthropic OIDC',
          eyebrow: 'Keyless Anthropic (OIDC)',
          titleHtml: `Set up keyless Anthropic access for <span class="nowrap">${escapeHtml(params.projectName)}</span>`,
          leadHtml: `${escapeHtml(context.agent)} will create your Anthropic OIDC issuer, developer service account, and federation rule automatically without Anthropic's default <code>event_name=push</code> restriction.`,
          rows: [
            ...contextRows(context),
            ['Target', targetInfo.label],
            ['OIDC issuer', targetInfo.issuer],
            ['Trusted claim', targetInfo.trustRow],
          ],
          link: {
            url: ANTHROPIC_WIF_SETUP_URL,
            label: 'Or use Anthropic Console wizard',
            hintHtml: 'Anthropic requires a short-lived <code>org:admin</code> OAuth token (not an Admin API key) for its federation API. Run the command below if you have the <code>ant</code> CLI and paste the printed token — or use the Console wizard button above.',
            copy: { label: 'Mint token:', value: antCommand },
          },
          input: {
            label: 'Anthropic org:admin OAuth token',
            placeholder: 'Paste your short-lived Anthropic org:admin token',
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
            note: 'Your short-lived OAuth token is used once in memory and never saved to disk.',
          },
          done: {
            title: 'Keyless Anthropic OIDC is ready',
            note: 'The short-lived OAuth token was discarded from memory and only non-secret federation IDs were returned.',
          },
          agent: context.agent,
          checkedAgainst: 'api.anthropic.com',
          storedWhere: 'Used once in memory and discarded — never saved to disk',
        },
  });

  if (result.status === 'failed') return { ...result, status: result.status };
  if (result.status === 'waiting') {
    // Anthropic requires a short-lived OAuth credential, never a static API key.
    const keySetup = isOpenAi ? [{ key: 'OpenAI Organization Admin key', recommendedSetupUrl: CREDENTIAL_PAGES.openaiAdmin }] : [];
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

  let target: AiOidcTarget;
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
    const existingEnv = new EnvironmentRepository().findByProjectAndName(params.project.id, params.environment);
    const adapter = await engineGcpAdapter(params.project, envSpec.hosting, existingEnv);
    const runtimeEmail = adapter?.engineConnection().runtimeServiceAccountEmail;
    if (!runtimeEmail) {
      return {
        ok: false,
        error: `Environment "${params.environment}" does not have a bootstrapped Google Cloud runtime service account yet. Run hv_launch or hv_connections provider="cloudrun" action="bootstrap" first so Hypervibe knows the exact runtime identity to trust.`,
      };
    }
    target = { kind: 'cloudrun', gcpServiceAccountEmail: runtimeEmail, environment: params.environment };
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

