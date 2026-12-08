/**
 * Keyless Workload Identity Federation (OIDC) definitions for OpenAI and Anthropic
 * in GitHub Actions.
 *
 * Primary-source references verified 2026-12-07:
 * - OpenAI: https://developers.openai.com/api/docs/guides/workload-identity-federation/github-actions
 *           https://developers.openai.com/api/reference/workload-identity-federation
 * - Anthropic: https://platform.claude.com/docs/en/manage-claude/workload-identity-federation
 *              https://platform.claude.com/docs/en/manage-claude/wif-reference
 */

export const GITHUB_ACTIONS_OIDC_ISSUER = 'https://token.actions.githubusercontent.com';
export const OPENAI_WIF_DEFAULT_AUDIENCE = 'https://api.openai.com/v1';
export const OPENAI_WIF_TOKEN_ENDPOINT = 'https://auth.openai.com/oauth/token';
export const ANTHROPIC_WIF_TOKEN_ENDPOINT = 'https://api.anthropic.com/v1/oauth/token';

export const OPENAI_WIF_SETUP_URL = 'https://platform.openai.com/settings/organization/security/workload-identity-provider';
export const OPENAI_WIF_DOCS_URL = 'https://developers.openai.com/api/docs/guides/workload-identity-federation/github-actions';
export const ANTHROPIC_WIF_SETUP_URL = 'https://platform.claude.com/keys/workload-identity';
export const ANTHROPIC_WIF_DOCS_URL = 'https://platform.claude.com/docs/en/manage-claude/workload-identity-federation';

export type WorkloadIdentityProvider = 'openai' | 'anthropic';

export interface OpenAIFederationConfig {
  identityProviderId: string;
  serviceAccountId: string;
  audience: string;
}

export interface AnthropicFederationConfig {
  federationRuleId: string;
  organizationId: string;
  serviceAccountId?: string;
  workspaceId?: string;
  audience?: string;
}

export interface FederatedVariableState {
  /** Variables that must be set to these exact non-secret values. */
  set: Record<string, string>;
  /** Optional variables omitted from desired state that must be unset (never left empty). */
  unset: string[];
}

export interface KeylessCredentialGuidance {
  provider: WorkloadIdentityProvider;
  serviceName: string;
  keyName: string;
  setupUrl: string;
  docsUrl: string;
  issuer: string;
  audience?: string;
  claimsToTrust: string[];
  collectFields: Array<{ name: string; variable: string; required: boolean; hint: string }>;
  conflictingSecrets: readonly string[];
  summary: string;
}

export const WORKLOAD_IDENTITY_PROVIDERS: Record<WorkloadIdentityProvider, {
  serviceName: string;
  defaultKeyName: string;
  setupUrl: string;
  docsUrl: string;
  tokenEndpoint: string;
  conflictingSecrets: readonly string[];
  allVariables: readonly string[];
}> = {
  openai: {
    serviceName: 'OpenAI',
    defaultKeyName: 'OPENAI_API_KEY',
    setupUrl: OPENAI_WIF_SETUP_URL,
    docsUrl: OPENAI_WIF_DOCS_URL,
    tokenEndpoint: OPENAI_WIF_TOKEN_ENDPOINT,
    conflictingSecrets: ['OPENAI_API_KEY'],
    allVariables: [
      'OPENAI_IDENTITY_PROVIDER_ID',
      'OPENAI_SERVICE_ACCOUNT_ID',
      'OPENAI_WIF_AUDIENCE',
    ],
  },
  anthropic: {
    serviceName: 'Anthropic',
    defaultKeyName: 'ANTHROPIC_API_KEY',
    setupUrl: ANTHROPIC_WIF_SETUP_URL,
    docsUrl: ANTHROPIC_WIF_DOCS_URL,
    tokenEndpoint: ANTHROPIC_WIF_TOKEN_ENDPOINT,
    conflictingSecrets: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
    allVariables: [
      'ANTHROPIC_FEDERATION_RULE_ID',
      'ANTHROPIC_ORGANIZATION_ID',
      'ANTHROPIC_SERVICE_ACCOUNT_ID',
      'ANTHROPIC_WORKSPACE_ID',
      'ANTHROPIC_WIF_AUDIENCE',
    ],
  },
};

export function workloadIdentityProviderForKey(key: string): WorkloadIdentityProvider | undefined {
  if (key === 'OPENAI_API_KEY') return 'openai';
  if (key === 'ANTHROPIC_API_KEY' || key === 'ANTHROPIC_AUTH_TOKEN') return 'anthropic';
  return undefined;
}

/** Reject static API key values from non-secret federation identifier fields. */
export function looksLikeStaticAiApiKey(value: string): boolean {
  const trimmed = value.trim();
  return /^sk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{8,}$/i.test(trimmed);
}

/** Resolve exact GitHub Actions variables to set and optional ones to unset. */
export function desiredFederatedVariables(
  spec:
    | { provider: 'openai'; federation: OpenAIFederationConfig }
    | { provider: 'anthropic'; federation: AnthropicFederationConfig }
): FederatedVariableState {
  if (spec.provider === 'openai') {
    return {
      set: {
        OPENAI_IDENTITY_PROVIDER_ID: spec.federation.identityProviderId,
        OPENAI_SERVICE_ACCOUNT_ID: spec.federation.serviceAccountId,
        OPENAI_WIF_AUDIENCE: spec.federation.audience,
      },
      unset: [],
    };
  }
  const set: Record<string, string> = {
    ANTHROPIC_FEDERATION_RULE_ID: spec.federation.federationRuleId,
    ANTHROPIC_ORGANIZATION_ID: spec.federation.organizationId,
  };
  const unset: string[] = [];
  if (spec.federation.serviceAccountId) {
    set.ANTHROPIC_SERVICE_ACCOUNT_ID = spec.federation.serviceAccountId;
  } else {
    unset.push('ANTHROPIC_SERVICE_ACCOUNT_ID');
  }
  if (spec.federation.workspaceId) {
    set.ANTHROPIC_WORKSPACE_ID = spec.federation.workspaceId;
  } else {
    unset.push('ANTHROPIC_WORKSPACE_ID');
  }
  if (spec.federation.audience) {
    set.ANTHROPIC_WIF_AUDIENCE = spec.federation.audience;
  } else {
    unset.push('ANTHROPIC_WIF_AUDIENCE');
  }
  return { set, unset };
}

/**
 * Build keyless-first setup instructions for OpenAI or Anthropic in GitHub Actions.
 * Shows the direct vendor console URL, exact GitHub OIDC issuer, audience, claims
 * for this repository, and the non-secret IDs to record in hv_spec.
 */
export function buildKeylessCredentialGuidance(params: {
  provider: WorkloadIdentityProvider;
  repository: string;
  targetBranch?: string;
  environments?: readonly string[];
}): KeylessCredentialGuidance {
  const meta = WORKLOAD_IDENTITY_PROVIDERS[params.provider];
  const claimsToTrust: string[] = [`repository == "${params.repository}"`];
  if (params.targetBranch) {
    claimsToTrust.push(`ref == "refs/heads/${params.targetBranch}" (optional: narrow to the default branch)`);
  }
  if (params.environments && params.environments.length > 0) {
    claimsToTrust.push(`environment in [${params.environments.map((env) => `"${env}"`).join(', ')}]`);
  }

  if (params.provider === 'openai') {
    const collectFields = [
      { name: 'identityProviderId', variable: 'OPENAI_IDENTITY_PROVIDER_ID', required: true, hint: 'OpenAI Workload Identity Provider ID' },
      { name: 'serviceAccountId', variable: 'OPENAI_SERVICE_ACCOUNT_ID', required: true, hint: 'Target OpenAI project service account ID' },
      { name: 'audience', variable: 'OPENAI_WIF_AUDIENCE', required: true, hint: `Exact audience configured on the provider (recommended: ${OPENAI_WIF_DEFAULT_AUDIENCE})` },
    ];
    const summary = [
      `Keyless option (recommended): set up OpenAI Workload Identity Federation instead of storing a static ${meta.defaultKeyName}.`,
      `Open ${meta.setupUrl} and create an OIDC Workload Identity Provider with issuer "${GITHUB_ACTIONS_OIDC_ISSUER}" and audience "${OPENAI_WIF_DEFAULT_AUDIENCE}", then add a service account mapping trusting ${claimsToTrust.join('; ')}.`,
      `Record the non-secret IDs (${collectFields.map((f) => f.name).join(', ')}) in secrets.OPENAI_API_KEY with ownership="federated", provider="openai", and githubActions.repository=true.`,
      `Fallback: declare secrets.OPENAI_API_KEY with ownership="delegated" and githubActions.repository=true, then supply a static API key via secretRefs.`,
    ].join(' ');
    return {
      provider: 'openai',
      serviceName: meta.serviceName,
      keyName: meta.defaultKeyName,
      setupUrl: meta.setupUrl,
      docsUrl: meta.docsUrl,
      issuer: GITHUB_ACTIONS_OIDC_ISSUER,
      audience: OPENAI_WIF_DEFAULT_AUDIENCE,
      claimsToTrust,
      collectFields,
      conflictingSecrets: meta.conflictingSecrets,
      summary,
    };
  }

  const collectFields = [
    { name: 'federationRuleId', variable: 'ANTHROPIC_FEDERATION_RULE_ID', required: true, hint: 'Anthropic federation rule ID (fdrl_...)' },
    { name: 'organizationId', variable: 'ANTHROPIC_ORGANIZATION_ID', required: true, hint: 'Anthropic organization UUID' },
    { name: 'serviceAccountId', variable: 'ANTHROPIC_SERVICE_ACCOUNT_ID', required: false, hint: 'Optional target service account ID (svac_...)' },
    { name: 'workspaceId', variable: 'ANTHROPIC_WORKSPACE_ID', required: false, hint: 'Required when the federation rule covers more than one workspace (wrkspc_...)' },
  ];
  const summary = [
    `Keyless option (recommended): set up Anthropic Workload Identity Federation instead of storing a static ${meta.defaultKeyName}.`,
    `Open ${meta.setupUrl}, choose Connect workload -> GitHub Actions (issuer "${GITHUB_ACTIONS_OIDC_ISSUER}"), and trust ${claimsToTrust.join('; ')}.`,
    `Record the non-secret IDs (${collectFields.map((f) => f.name).join(', ')}) in secrets.ANTHROPIC_API_KEY with ownership="federated", provider="anthropic", and your githubActions target.`,
    `Note: remove any existing ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN secret in GitHub Actions because static keys override federation. Fallback: keep ownership="delegated" and supply a static API key via secretRefs.`,
  ].join(' ');
  return {
    provider: 'anthropic',
    serviceName: meta.serviceName,
    keyName: meta.defaultKeyName,
    setupUrl: meta.setupUrl,
    docsUrl: meta.docsUrl,
    issuer: GITHUB_ACTIONS_OIDC_ISSUER,
    claimsToTrust,
    collectFields,
    conflictingSecrets: meta.conflictingSecrets,
    summary,
  };
}

/**
 * Plain-language translation of OpenAI and Anthropic token-exchange errors so
 * workflow failures explain what to fix without exposing tokens.
 */
export function explainWorkloadIdentityError(
  provider: WorkloadIdentityProvider,
  status: number,
  body: unknown
): string {
  const record = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  const nestedError = record.error && typeof record.error === 'object'
    ? record.error as Record<string, unknown>
    : undefined;
  const code = typeof record.error === 'string'
    ? record.error
    : typeof nestedError?.type === 'string'
      ? nestedError.type
      : '';
  const detail = typeof record.error_description === 'string'
    ? record.error_description
    : typeof nestedError?.message === 'string'
      ? nestedError.message
      : typeof record.message === 'string'
        ? record.message
        : '';
  const combined = `${code} ${detail}`.toLowerCase();

  if (provider === 'openai') {
    if (combined.includes('invalid_subject_token')) {
      return `OpenAI rejected the GitHub OIDC token (HTTP ${status}: ${detail || code}). Check that your OpenAI Workload Identity Provider uses issuer "${GITHUB_ACTIONS_OIDC_ISSUER}" and the exact audience stored in OPENAI_WIF_AUDIENCE.`;
    }
    if (combined.includes('invalid_grant')) {
      return `OpenAI did not match a service account mapping for this workflow (HTTP ${status}: ${detail || code}). Check that OPENAI_IDENTITY_PROVIDER_ID, OPENAI_SERVICE_ACCOUNT_ID, and the repository/branch/environment mapping claims match this workflow.`;
    }
    return `OpenAI token exchange failed (HTTP ${status}${code ? ` ${code}` : ''})${detail ? `: ${detail}` : ''}. Verify your Workload Identity Provider and service account mapping at ${OPENAI_WIF_SETUP_URL}.`;
  }

  if (combined.includes('workspace')) {
    return `Anthropic rejected the token exchange because a workspace is required or unauthorized (HTTP ${status}: ${detail || code}). Set ANTHROPIC_WORKSPACE_ID (wrkspc_...) if the rule covers more than one workspace and ensure the service account is a member of that workspace.`;
  }
  if (combined.includes('invalid_grant') || combined.includes('claim') || combined.includes('match')) {
    return `Anthropic did not match the federation rule for this workflow (HTTP ${status}: ${detail || code}). Check ANTHROPIC_FEDERATION_RULE_ID, ANTHROPIC_ORGANIZATION_ID, and the repository/branch/environment match conditions at ${ANTHROPIC_WIF_SETUP_URL}.`;
  }
  return `Anthropic token exchange failed (HTTP ${status}${code ? ` ${code}` : ''})${detail ? `: ${detail}` : ''}. Verify your federation issuer, rule, and service account at ${ANTHROPIC_WIF_SETUP_URL}.`;
}

function buildOidcExchangeRunner(params: {
  providerLabel: string;
  endpoint: string;
  setupUrl: string;
  preamble: string[];
  payloadLines: string[];
  errorBranches: string[];
  audienceExpr: string;
}): string {
  return [
    'const fs = require("node:fs");',
    'const crypto = require("node:crypto");',
    'async function main() {',
    ...params.preamble,
    '  const reqUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;',
    '  const reqToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;',
    '  if (!reqUrl || !reqToken) throw new Error("GitHub OIDC token environment is missing. Ensure the job grants permissions: id-token: write.");',
    '  const oidcUrl = new URL(reqUrl);',
    `  const aud = ${params.audienceExpr};`,
    '  if (aud) oidcUrl.searchParams.set("audience", aud);',
    '  const oidcRes = await fetch(oidcUrl, { headers: { Authorization: "bearer " + reqToken } });',
    '  if (!oidcRes.ok) throw new Error("GitHub did not issue an OIDC token (HTTP " + oidcRes.status + "). Ensure the job has permissions: id-token: write.");',
    '  const oidcBody = await oidcRes.json();',
    '  if (!oidcBody || typeof oidcBody.value !== "string" || !oidcBody.value) throw new Error("GitHub OIDC response did not contain a token value.");',
    '  console.log("::add-mask::" + oidcBody.value);',
    ...params.payloadLines,
    `  const exchangeRes = await fetch(${JSON.stringify(params.endpoint)}, {`,
    '    method: "POST",',
    '    headers: { "Content-Type": "application/json" },',
    '    body: JSON.stringify(payload),',
    '  });',
    '  const body = await exchangeRes.json().catch(() => ({}));',
    '  if (!exchangeRes.ok || typeof body.access_token !== "string" || !body.access_token) {',
    '    const code = typeof body.error === "string" ? body.error : (body.error && typeof body.error.type === "string" ? body.error.type : "");',
    '    const detail = typeof body.error_description === "string" ? body.error_description : (body.error && typeof body.error.message === "string" ? body.error.message : (typeof body.message === "string" ? body.message : ""));',
    '    const combined = (code + " " + detail).toLowerCase();',
    ...params.errorBranches,
    `    throw new Error(${JSON.stringify(params.providerLabel)} + " token exchange failed (HTTP " + exchangeRes.status + (code ? " " + code : "") + ")" + (detail ? ": " + detail : "") + ". Check your settings at ${params.setupUrl}.");`,
    '  }',
    '  console.log("::add-mask::" + body.access_token);',
    '  if (process.env.GITHUB_OUTPUT) {',
    '    const delim = "HV_OIDC_" + crypto.randomBytes(12).toString("hex");',
    '    fs.appendFileSync(process.env.GITHUB_OUTPUT, "token<<" + delim + "\\n" + body.access_token + "\\n" + delim + "\\n");',
    '  }',
    `  console.log("Exchanged GitHub OIDC token for short-lived ${params.providerLabel} access token.");`,
    '}',
    'main().catch((err) => { console.error(err instanceof Error ? err.message : String(err)); process.exit(1); });',
  ].join('\n');
}

/**
 * Self-contained Node script embedded in GitHub Actions workflows to exchange a
 * GitHub OIDC JWT for a short-lived OpenAI access token via RFC 8693.
 *
 * Masks both the OIDC JWT and minted token before writing to $GITHUB_OUTPUT so
 * credentials never leak in workflow logs. Fails with a plain-language error on rejection.
 */
export function buildOpenAiOidcExchangeScript(): string {
  return buildOidcExchangeRunner({
    providerLabel: 'OpenAI',
    endpoint: OPENAI_WIF_TOKEN_ENDPOINT,
    setupUrl: OPENAI_WIF_SETUP_URL,
    preamble: [
      '  const audience = process.env.OPENAI_WIF_AUDIENCE;',
      '  const providerId = process.env.OPENAI_IDENTITY_PROVIDER_ID;',
      '  const serviceAccountId = process.env.OPENAI_SERVICE_ACCOUNT_ID;',
      '  if (!audience || !providerId || !serviceAccountId) throw new Error("Missing OpenAI workload identity variables. Set OPENAI_WIF_AUDIENCE, OPENAI_IDENTITY_PROVIDER_ID, and OPENAI_SERVICE_ACCOUNT_ID as GitHub Actions variables.");',
    ],
    audienceExpr: 'audience',
    payloadLines: [
      '  const payload = {',
      '    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",',
      '    subject_token_type: "urn:ietf:params:oauth:token-type:jwt",',
      '    subject_token: oidcBody.value,',
      '    identity_provider_id: providerId,',
      '    service_account_id: serviceAccountId,',
      '  };',
    ],
    errorBranches: [
      '    if (combined.includes("invalid_subject_token")) {',
      `      throw new Error("OpenAI rejected the GitHub OIDC token (HTTP " + exchangeRes.status + ": " + (detail || code) + "). Check that your OpenAI Workload Identity Provider uses issuer ${GITHUB_ACTIONS_OIDC_ISSUER} and the exact audience in OPENAI_WIF_AUDIENCE.");`,
      '    }',
      '    if (combined.includes("invalid_grant")) {',
      '      throw new Error("OpenAI did not match a service account mapping for this workflow (HTTP " + exchangeRes.status + ": " + (detail || code) + "). Check OPENAI_IDENTITY_PROVIDER_ID, OPENAI_SERVICE_ACCOUNT_ID, and your repository/branch/environment claim rules.");',
      '    }',
    ],
  });
}

/**
 * Self-contained Node script embedded in GitHub Actions workflows to verify or
 * exchange a GitHub OIDC JWT for a short-lived Anthropic access token via RFC 7523.
 *
 * Refuses to run silently if static ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN is
 * present in the environment, because static keys override federation in Anthropic SDKs.
 */
export function buildAnthropicOidcExchangeScript(): string {
  return buildOidcExchangeRunner({
    providerLabel: 'Anthropic',
    endpoint: ANTHROPIC_WIF_TOKEN_ENDPOINT,
    setupUrl: ANTHROPIC_WIF_SETUP_URL,
    preamble: [
      '  if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) {',
      '    throw new Error("Static ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN is set in this workflow environment and overrides Anthropic workload identity federation. Remove the static secret before using keyless federation.");',
      '  }',
      '  const ruleId = process.env.ANTHROPIC_FEDERATION_RULE_ID;',
      '  const orgId = process.env.ANTHROPIC_ORGANIZATION_ID;',
      '  const serviceAccountId = process.env.ANTHROPIC_SERVICE_ACCOUNT_ID;',
      '  const workspaceId = process.env.ANTHROPIC_WORKSPACE_ID;',
      '  if (!ruleId || !orgId) throw new Error("Missing Anthropic workload identity variables. Set ANTHROPIC_FEDERATION_RULE_ID and ANTHROPIC_ORGANIZATION_ID as GitHub Actions variables.");',
    ],
    audienceExpr: 'process.env.ANTHROPIC_WIF_AUDIENCE',
    payloadLines: [
      '  const payload = {',
      '    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",',
      '    assertion: oidcBody.value,',
      '    federation_rule_id: ruleId,',
      '    organization_id: orgId,',
      '    ...(serviceAccountId ? { service_account_id: serviceAccountId } : {}),',
      '    ...(workspaceId ? { workspace_id: workspaceId } : {}),',
      '  };',
    ],
    errorBranches: [
      '    if (combined.includes("workspace")) {',
      '      throw new Error("Anthropic rejected the token exchange because a workspace is required or unauthorized (HTTP " + exchangeRes.status + ": " + (detail || code) + "). Set ANTHROPIC_WORKSPACE_ID (wrkspc_...) when the rule covers multiple workspaces and confirm the service account belongs to that workspace.");',
      '    }',
      '    if (combined.includes("invalid_grant") || combined.includes("claim") || combined.includes("match")) {',
      `      throw new Error("Anthropic did not match the federation rule for this workflow (HTTP " + exchangeRes.status + ": " + (detail || code) + "). Check ANTHROPIC_FEDERATION_RULE_ID, ANTHROPIC_ORGANIZATION_ID, and your match conditions at ${ANTHROPIC_WIF_SETUP_URL}.");`,
      '    }',
    ],
  });
}
