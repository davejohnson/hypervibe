/**
 * Keyless Workload Identity Federation (OIDC) definitions for OpenAI, Anthropic,
 * and Gemini (Vertex AI) in GitHub Actions and cloud runtimes.
 *
 * Primary-source references verified 2026-12-07 / 2026-12-10:
 * - OpenAI: https://developers.openai.com/api/docs/guides/workload-identity-federation/github-actions
 *           https://developers.openai.com/api/reference/workload-identity-federation
 * - Anthropic: https://platform.claude.com/docs/en/manage-claude/workload-identity-federation
 *              https://platform.claude.com/docs/en/manage-claude/wif-reference
 * - Gemini (Vertex AI): https://cloud.google.com/iam/docs/workload-identity-federation
 *                       https://ai.google.dev/gemini-api/docs/migrate-to-vertex
 */

export const GITHUB_ACTIONS_OIDC_ISSUER = 'https://token.actions.githubusercontent.com';
export const GCP_OIDC_ISSUER = 'https://accounts.google.com';
export const OPENAI_WIF_DEFAULT_AUDIENCE = 'https://api.openai.com/v1';
export const ANTHROPIC_WIF_DEFAULT_AUDIENCE = 'https://api.anthropic.com';
export const GEMINI_VERTEX_DEFAULT_LOCATION = 'global';
export const OPENAI_WIF_TOKEN_ENDPOINT = 'https://auth.openai.com/oauth/token';
export const ANTHROPIC_WIF_TOKEN_ENDPOINT = 'https://api.anthropic.com/v1/oauth/token';

export const OPENAI_WIF_SETUP_URL = 'https://platform.openai.com/settings/organization/security/workload-identity-provider';
export const OPENAI_WIF_DOCS_URL = 'https://developers.openai.com/api/docs/guides/workload-identity-federation/github-actions';
export const ANTHROPIC_WIF_SETUP_URL = 'https://platform.claude.com/keys/workload-identity';
export const ANTHROPIC_WIF_DOCS_URL = 'https://platform.claude.com/docs/en/manage-claude/workload-identity-federation';
export const GEMINI_WIF_SETUP_URL = 'https://console.cloud.google.com/iam-admin/workload-identity-pools';
export const GEMINI_WIF_DOCS_URL = 'https://cloud.google.com/iam/docs/workload-identity-federation';

export type WorkloadIdentityProvider = 'openai' | 'anthropic' | 'gemini';
export type CloudRuntimeHostingProvider = 'cloudrun' | 'aws' | 'azure';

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

export interface GeminiFederationConfig {
  projectId?: string;
  location: string;
  workloadIdentityProvider?: string;
  serviceAccountEmail?: string;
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
  gemini: {
    serviceName: 'Gemini (Vertex AI)',
    defaultKeyName: 'GEMINI_API_KEY',
    setupUrl: GEMINI_WIF_SETUP_URL,
    docsUrl: GEMINI_WIF_DOCS_URL,
    tokenEndpoint: '',
    conflictingSecrets: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    allVariables: [
      'GOOGLE_GENAI_USE_VERTEXAI',
      'GOOGLE_CLOUD_PROJECT',
      'GOOGLE_CLOUD_LOCATION',
      'GCP_WORKLOAD_IDENTITY_PROVIDER',
      'GCP_SERVICE_ACCOUNT_EMAIL',
      'GCP_WIF_AUDIENCE',
    ],
  },
};

export function workloadIdentityProviderForKey(key: string): WorkloadIdentityProvider | undefined {
  if (key === 'OPENAI_API_KEY') return 'openai';
  if (key === 'ANTHROPIC_API_KEY' || key === 'ANTHROPIC_AUTH_TOKEN') return 'anthropic';
  if (key === 'GEMINI_API_KEY' || key === 'GOOGLE_API_KEY') return 'gemini';
  return undefined;
}

/** Reject static API key values from non-secret federation identifier fields. */
export function looksLikeStaticAiApiKey(value: string): boolean {
  const trimmed = value.trim();
  return /^sk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{8,}$/i.test(trimmed)
    || /^AIza[0-9A-Za-z_-]{20,}$/.test(trimmed);
}

export type FederatedCredentialDescriptor =
  | { provider: 'openai'; federation: OpenAIFederationConfig }
  | { provider: 'anthropic'; federation: AnthropicFederationConfig }
  | { provider: 'gemini'; federation: GeminiFederationConfig };

/** Resolve exact GitHub Actions variables to set and optional ones to unset. */
export function desiredFederatedVariables(
  spec: FederatedCredentialDescriptor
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
  if (spec.provider === 'gemini') {
    const set: Record<string, string> = {
      GOOGLE_GENAI_USE_VERTEXAI: 'true',
      GOOGLE_CLOUD_LOCATION: spec.federation.location,
    };
    if (spec.federation.projectId) {
      set.GOOGLE_CLOUD_PROJECT = spec.federation.projectId;
    }
    if (spec.federation.workloadIdentityProvider) {
      set.GCP_WORKLOAD_IDENTITY_PROVIDER = spec.federation.workloadIdentityProvider;
    }
    const unset: string[] = [];
    if (spec.federation.serviceAccountEmail) {
      set.GCP_SERVICE_ACCOUNT_EMAIL = spec.federation.serviceAccountEmail;
    } else {
      unset.push('GCP_SERVICE_ACCOUNT_EMAIL');
    }
    if (spec.federation.audience) {
      set.GCP_WIF_AUDIENCE = spec.federation.audience;
    } else {
      unset.push('GCP_WIF_AUDIENCE');
    }
    return { set, unset };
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

type FederatedRuntimeSpecLike = {
  environments: Record<string, { hosting: { provider: string }; services: Record<string, unknown> } | undefined>;
  secrets?: Record<string, {
    ownership: string;
    environments: string[];
    services?: string[];
    provider?: WorkloadIdentityProvider;
    federation?: OpenAIFederationConfig | AnthropicFederationConfig | GeminiFederationConfig;
  } | undefined>;
};

/** Non-secret runtime env vars injected into cloud workloads for a federated OpenAI, Anthropic, or Gemini (Vertex AI) credential. */
export function desiredFederatedRuntimeEnvVars(
  spec: FederatedCredentialDescriptor,
  hostingProvider: CloudRuntimeHostingProvider,
  options?: { gcpProjectId?: string }
): Record<string, string> {
  if (spec.provider === 'openai') {
    return {
      OPENAI_IDENTITY_PROVIDER_ID: spec.federation.identityProviderId,
      OPENAI_SERVICE_ACCOUNT_ID: spec.federation.serviceAccountId,
      OPENAI_WIF_AUDIENCE: spec.federation.audience,
    };
  }
  if (spec.provider === 'gemini') {
    const projectId = spec.federation.projectId ?? (hostingProvider === 'cloudrun' ? options?.gcpProjectId : undefined);
    return {
      GOOGLE_GENAI_USE_VERTEXAI: 'true',
      ...(projectId ? { GOOGLE_CLOUD_PROJECT: projectId } : {}),
      GOOGLE_CLOUD_LOCATION: spec.federation.location,
      ...(hostingProvider !== 'cloudrun' && spec.federation.workloadIdentityProvider
        ? { GCP_WORKLOAD_IDENTITY_PROVIDER: spec.federation.workloadIdentityProvider }
        : {}),
      ...(hostingProvider !== 'cloudrun' && spec.federation.serviceAccountEmail
        ? { GCP_SERVICE_ACCOUNT_EMAIL: spec.federation.serviceAccountEmail }
        : {}),
      ...(hostingProvider !== 'cloudrun' && spec.federation.audience
        ? { GCP_WIF_AUDIENCE: spec.federation.audience }
        : {}),
    };
  }
  const audience = spec.federation.audience
    ?? (hostingProvider === 'azure' ? undefined : ANTHROPIC_WIF_DEFAULT_AUDIENCE);
  return {
    ANTHROPIC_FEDERATION_RULE_ID: spec.federation.federationRuleId,
    ANTHROPIC_ORGANIZATION_ID: spec.federation.organizationId,
    ...(spec.federation.serviceAccountId ? { ANTHROPIC_SERVICE_ACCOUNT_ID: spec.federation.serviceAccountId } : {}),
    ...(spec.federation.workspaceId ? { ANTHROPIC_WORKSPACE_ID: spec.federation.workspaceId } : {}),
    ...(audience ? { ANTHROPIC_WIF_AUDIENCE: audience } : {}),
  };
}

/** Env var keys reserved by a federated runtime credential (including GOOGLE_CLOUD_PROJECT on Cloud Run when defaulted). */
export function reservedFederatedRuntimeEnvKeys(
  spec: FederatedCredentialDescriptor,
  hostingProvider: CloudRuntimeHostingProvider
): string[] {
  const keys = Object.keys(desiredFederatedRuntimeEnvVars(spec, hostingProvider));
  if (spec.provider === 'gemini' && !keys.includes('GOOGLE_CLOUD_PROJECT')) {
    keys.push('GOOGLE_CLOUD_PROJECT');
  }
  return keys;
}

/** Whether a Cloud Run environment uses keyless Gemini (Vertex AI) targeting its own GCP project. */
export function hasGcpNativeFederatedGemini(
  spec: FederatedRuntimeSpecLike,
  environmentName: string,
  environmentGcpProjectId?: string
): boolean {
  const env = spec.environments[environmentName];
  if (!env || env.hosting.provider !== 'cloudrun') return false;
  return Object.values(spec.secrets ?? {}).some((secret) => {
    if (!secret || secret.ownership !== 'federated' || secret.provider !== 'gemini') return false;
    if (!secret.environments.includes(environmentName)) return false;
    const targetProject = (secret.federation as GeminiFederationConfig | undefined)?.projectId;
    return !targetProject || !environmentGcpProjectId || targetProject === environmentGcpProjectId;
  });
}

/** Collect all non-secret federated AI env vars that target one service in one cloud environment. */
export function federatedRuntimeEnvVarsForService(
  spec: FederatedRuntimeSpecLike,
  environmentName: string,
  serviceName: string,
  options?: { gcpProjectId?: string }
): Record<string, string> {
  const env = spec.environments[environmentName];
  if (!env || !['cloudrun', 'aws', 'azure'].includes(env.hosting.provider)) return {};
  const hostingProvider = env.hosting.provider as CloudRuntimeHostingProvider;
  const result: Record<string, string> = {};
  for (const [, secret] of Object.entries(spec.secrets ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    if (!secret || secret.ownership !== 'federated' || !secret.provider || !secret.federation) continue;
    if (!secret.environments.includes(environmentName)) continue;
    if (secret.services && !secret.services.includes(serviceName)) continue;
    const vars = desiredFederatedRuntimeEnvVars(
      { provider: secret.provider, federation: secret.federation } as FederatedCredentialDescriptor,
      hostingProvider,
      options
    );
    for (const [k, v] of Object.entries(vars)) {
      if (k in result && result[k] !== v) {
        throw new Error(`Federated runtime variable ${k} has conflicting values in ${environmentName}/${serviceName}.`);
      }
      result[k] = v;
    }
  }
  return result;
}

/**
 * Audiences AWS ECS task IAM roles must be permitted to mint via sts:GetWebIdentityToken.
 * Shared audiences apply to the environment runtime role; scoped ones apply per named service.
 */
export function federatedAwsOutboundAudiences(
  spec: FederatedRuntimeSpecLike,
  environmentName: string
): { shared: string[]; byService: Record<string, string[]> } | undefined {
  const env = spec.environments[environmentName];
  if (!env || env.hosting.provider !== 'aws') return undefined;
  const shared = new Set<string>();
  const byService = new Map<string, Set<string>>();
  for (const [, secret] of Object.entries(spec.secrets ?? {})) {
    if (!secret || secret.ownership !== 'federated' || !secret.provider || !secret.federation) continue;
    if (!secret.environments.includes(environmentName)) continue;
    const audience = secret.provider === 'openai'
      ? (secret.federation as OpenAIFederationConfig).audience
      : secret.provider === 'anthropic'
        ? ((secret.federation as AnthropicFederationConfig).audience ?? ANTHROPIC_WIF_DEFAULT_AUDIENCE)
        : (secret.federation as GeminiFederationConfig).audience;
    if (!audience) continue;
    if (secret.services?.length) {
      for (const service of secret.services) {
        const set = byService.get(service) ?? new Set<string>();
        set.add(audience);
        byService.set(service, set);
      }
    } else {
      shared.add(audience);
    }
  }
  if (shared.size === 0 && byService.size === 0) return undefined;
  return {
    shared: [...shared].sort(),
    byService: Object.fromEntries([...byService.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, [...v].sort()])),
  };
}

/** Static secret keys that must not remain in the cloud secret store alongside a federated runtime credential. */
export function federatedConflictingRuntimeSecretKeys(
  spec: FederatedRuntimeSpecLike,
  environmentName: string
): Array<{ slotKey: string; provider: WorkloadIdentityProvider; secretKey: string }> {
  const found: Array<{ slotKey: string; provider: WorkloadIdentityProvider; secretKey: string }> = [];
  const seen = new Set<string>();
  for (const [slotKey, secret] of Object.entries(spec.secrets ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    if (!secret || secret.ownership !== 'federated' || !secret.provider) continue;
    if (!secret.environments.includes(environmentName)) continue;
    for (const secretKey of WORKLOAD_IDENTITY_PROVIDERS[secret.provider].conflictingSecrets) {
      const dedupe = `${secret.provider}:${secretKey}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      found.push({ slotKey, provider: secret.provider, secretKey });
    }
  }
  return found;
}

/**
 * Cloud-specific keyless OIDC/IAM setup instructions for Google Cloud (Cloud Run),
 * AWS (ECS), and Azure (Container Apps) workloads calling OpenAI, Anthropic, or Gemini (Vertex AI).
 */
export function buildCloudKeylessCredentialGuidance(params: {
  provider: WorkloadIdentityProvider;
  hostingProvider: CloudRuntimeHostingProvider;
  environmentName: string;
  gcpServiceAccountEmail?: string;
  awsRoleArn?: string;
  azureTenantId?: string;
  azureIssuer?: string;
}): KeylessCredentialGuidance {
  const meta = WORKLOAD_IDENTITY_PROVIDERS[params.provider];
  if (params.provider === 'gemini') {
    if (params.hostingProvider === 'cloudrun') {
      const sa = params.gcpServiceAccountEmail ?? '<runtime-service-account-email>';
      const collectFields = [
        { name: 'location', variable: 'GOOGLE_CLOUD_LOCATION', required: false, hint: `Vertex AI location (defaults to "${GEMINI_VERTEX_DEFAULT_LOCATION}", or a region like "us-central1")` },
        { name: 'projectId', variable: 'GOOGLE_CLOUD_PROJECT', required: false, hint: 'Defaults to this Cloud Run environment GCP project ID' },
      ];
      const summary = [
        `Keyless option (recommended for ${params.environmentName}): call Gemini through Vertex AI using Cloud Run's native GCP service account (${sa}) instead of storing a static ${meta.defaultKeyName}.`,
        'No external OIDC provider is needed: declare secrets.GEMINI_API_KEY with ownership="federated", provider="gemini", environments=["' + params.environmentName + '"], and federation={ location: "global" }.',
        'Hypervibe enables aiplatform.googleapis.com, grants roles/aiplatform.user to the Cloud Run runtime identity during hv_launch (or hv_connections provider="cloudrun" action="prepare" vertexAiAccess="user"), and injects GOOGLE_GENAI_USE_VERTEXAI=true, GOOGLE_CLOUD_PROJECT, and GOOGLE_CLOUD_LOCATION automatically.',
        'Remove any existing static GEMINI_API_KEY or GOOGLE_API_KEY secret because static keys conflict with Vertex AI ADC.',
      ].join(' ');
      return {
        provider: 'gemini',
        serviceName: meta.serviceName,
        keyName: meta.defaultKeyName,
        setupUrl: meta.setupUrl,
        docsUrl: meta.docsUrl,
        issuer: GCP_OIDC_ISSUER,
        claimsToTrust: [`serviceAccount:${sa} -> roles/aiplatform.user`],
        collectFields,
        conflictingSecrets: meta.conflictingSecrets,
        summary,
      };
    }

    const isAws = params.hostingProvider === 'aws';
    const tid = params.azureTenantId ?? '<azure-tenant-id>';
    const issuer = isAws
      ? 'AWS native STS Workload Identity Provider (or IAM Outbound web identity federation OIDC issuer)'
      : (params.azureIssuer ?? `<your-entra-v2-issuer-for-tenant-${tid}>`);
    const audience = isAws
      ? '//iam.googleapis.com/projects/<project-number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>'
      : 'api://<entra-app-id>';
    const claimsToTrust = isAws
      ? [`AWS task role ARN == "${params.awsRoleArn ?? 'arn:aws:iam::<account-id>:role/hypervibe/app/<prefix>-runtime'}"`]
      : ['oid / sub == "<managed-identity-object-id>"', `tid == "${tid}"`];
    const cloudNote = isAws
      ? 'Create a GCP Workload Identity Pool with an AWS provider (no extra AWS IAM policy needed) or an OIDC provider (set federation.audience and Hypervibe grants sts:GetWebIdentityToken automatically), and grant roles/aiplatform.user on the target GCP project.'
      : 'Create a GCP Workload Identity Pool OIDC provider trusting your Microsoft Entra tenant with an Entra app registration audience; Container Apps exposes IDENTITY_ENDPOINT + IDENTITY_HEADER and Hypervibe sets AZURE_CLIENT_ID automatically.';
    const collectFields = [
      { name: 'projectId', variable: 'GOOGLE_CLOUD_PROJECT', required: true, hint: 'Target GCP project ID with Vertex AI enabled' },
      { name: 'location', variable: 'GOOGLE_CLOUD_LOCATION', required: false, hint: `Vertex AI location (defaults to "${GEMINI_VERTEX_DEFAULT_LOCATION}")` },
      { name: 'workloadIdentityProvider', variable: 'GCP_WORKLOAD_IDENTITY_PROVIDER', required: true, hint: 'Full GCP WIF provider resource name (projects/<num>/locations/global/workloadIdentityPools/<pool>/providers/<provider>)' },
      { name: 'serviceAccountEmail', variable: 'GCP_SERVICE_ACCOUNT_EMAIL', required: false, hint: 'Optional GCP service account email to impersonate (omit for direct WIF)' },
      ...(!isAws
        ? [{ name: 'audience', variable: 'GCP_WIF_AUDIENCE', required: true, hint: 'Microsoft Entra app registration ID or api://<app-id>' }]
        : [{ name: 'audience', variable: 'GCP_WIF_AUDIENCE', required: false, hint: 'Optional OIDC audience (only needed when using AWS outbound OIDC instead of a GCP AWS provider)' }]),
    ];
    const summary = [
      `Keyless option (recommended for ${params.environmentName}): call Gemini through Vertex AI using Google Cloud Workload Identity Federation instead of storing a static ${meta.defaultKeyName}.`,
      `Open ${meta.setupUrl} with issuer "${issuer}", audience "${audience}", and trust ${claimsToTrust.join('; ')}.`,
      cloudNote,
      `Then record the non-secret IDs (${collectFields.map((f) => f.name).join(', ')}) in hv_spec under secrets.GEMINI_API_KEY with ownership="federated", provider="gemini", and environments=["${params.environmentName}"].`,
      'Remove any existing static GEMINI_API_KEY or GOOGLE_API_KEY secret because static keys conflict with Vertex AI ADC.',
    ].join(' ');
    return {
      provider: 'gemini',
      serviceName: meta.serviceName,
      keyName: meta.defaultKeyName,
      setupUrl: meta.setupUrl,
      docsUrl: meta.docsUrl,
      issuer,
      audience,
      claimsToTrust,
      collectFields,
      conflictingSecrets: meta.conflictingSecrets,
      summary,
    };
  }

  const defaultAudience = params.provider === 'openai'
    ? OPENAI_WIF_DEFAULT_AUDIENCE
    : ANTHROPIC_WIF_DEFAULT_AUDIENCE;

  let issuer: string;
  let audience: string;
  let claimsToTrust: string[];
  let cloudNote: string;

  if (params.hostingProvider === 'cloudrun') {
    issuer = GCP_OIDC_ISSUER;
    audience = defaultAudience;
    const sa = params.gcpServiceAccountEmail ?? '<runtime-service-account-email>';
    claimsToTrust = [
      `email == "${sa}"`,
      `sub == "<service-account-unique-id>" (from gcloud iam service-accounts describe ${sa} --format='value(uniqueId)')`,
    ];
    cloudNote = 'Cloud Run issues Google-signed identity tokens from the metadata server automatically (format=full) with no extra GCP setup.';
  } else if (params.hostingProvider === 'aws') {
    issuer = 'https://<your-account-id-uuid>.tokens.sts.global.api.aws (enable IAM Account Settings -> Outbound web identity federation)';
    audience = defaultAudience;
    claimsToTrust = [`sub == "${params.awsRoleArn ?? 'arn:aws:iam::<account-id>:role/hypervibe/app/<prefix>-runtime'}"`];
    cloudNote = 'Hypervibe automatically grants sts:GetWebIdentityToken on the ECS task role for the declared audience.';
  } else {
    const tid = params.azureTenantId ?? '<azure-tenant-id>';
    issuer = params.azureIssuer ?? `<your-entra-v2-issuer-for-tenant-${tid}>`;
    audience = params.provider === 'openai' ? 'api://<entra-app-id>' : '<entra-app-id>';
    claimsToTrust = [
      'oid / sub == "<managed-identity-object-id>"',
      `tid == "${tid}"`,
    ];
    cloudNote = 'Register one Microsoft Entra app registration + service principal for the audience; Container Apps exposes IDENTITY_ENDPOINT + IDENTITY_HEADER and Hypervibe sets AZURE_CLIENT_ID automatically.';
  }

  const collectFields = params.provider === 'openai'
    ? [
        { name: 'identityProviderId', variable: 'OPENAI_IDENTITY_PROVIDER_ID', required: true, hint: 'OpenAI Workload Identity Provider ID' },
        { name: 'serviceAccountId', variable: 'OPENAI_SERVICE_ACCOUNT_ID', required: true, hint: 'Target OpenAI project service account ID' },
        { name: 'audience', variable: 'OPENAI_WIF_AUDIENCE', required: true, hint: `Exact audience configured on the provider (e.g. ${audience})` },
      ]
    : [
        { name: 'federationRuleId', variable: 'ANTHROPIC_FEDERATION_RULE_ID', required: true, hint: 'Anthropic federation rule ID (fdrl_...)' },
        { name: 'organizationId', variable: 'ANTHROPIC_ORGANIZATION_ID', required: true, hint: 'Anthropic organization UUID' },
        { name: 'serviceAccountId', variable: 'ANTHROPIC_SERVICE_ACCOUNT_ID', required: false, hint: 'Optional target service account ID (svac_...)' },
        { name: 'workspaceId', variable: 'ANTHROPIC_WORKSPACE_ID', required: false, hint: 'Required when the rule covers multiple workspaces (wrkspc_...)' },
        ...(params.hostingProvider === 'azure'
          ? [{ name: 'audience', variable: 'ANTHROPIC_WIF_AUDIENCE', required: true, hint: 'Microsoft Entra app registration ID / Application ID URI' }]
          : [{ name: 'audience', variable: 'ANTHROPIC_WIF_AUDIENCE', required: false, hint: `Defaults to ${ANTHROPIC_WIF_DEFAULT_AUDIENCE}` }]),
      ];

  const summary = [
    `Keyless option (recommended for ${params.environmentName}): use ${meta.serviceName} Workload Identity Federation instead of storing a static ${meta.defaultKeyName}.`,
    `Open ${meta.setupUrl} with issuer "${issuer}", audience "${audience}", and trust ${claimsToTrust.join('; ')}.`,
    cloudNote,
    `Then record the non-secret IDs (${collectFields.map((f) => f.name).join(', ')}) in hv_spec under secrets.${meta.defaultKeyName} with ownership="federated", provider="${params.provider}", and environments=["${params.environmentName}"].`,
    params.provider === 'anthropic'
      ? 'Remove any existing static ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN secret because static keys override federation.'
      : 'Remove any existing static OPENAI_API_KEY secret once switched.',
  ].join(' ');

  return {
    provider: params.provider,
    serviceName: meta.serviceName,
    keyName: meta.defaultKeyName,
    setupUrl: meta.setupUrl,
    docsUrl: meta.docsUrl,
    issuer,
    audience,
    claimsToTrust,
    collectFields,
    conflictingSecrets: meta.conflictingSecrets,
    summary,
  };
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

  if (params.provider === 'gemini') {
    const collectFields = [
      { name: 'projectId', variable: 'GOOGLE_CLOUD_PROJECT', required: true, hint: 'Target GCP project ID with Vertex AI (aiplatform.googleapis.com) enabled' },
      { name: 'location', variable: 'GOOGLE_CLOUD_LOCATION', required: false, hint: `Vertex AI location (defaults to "${GEMINI_VERTEX_DEFAULT_LOCATION}")` },
      { name: 'workloadIdentityProvider', variable: 'GCP_WORKLOAD_IDENTITY_PROVIDER', required: true, hint: 'Full GCP WIF provider resource name (projects/<num>/locations/global/workloadIdentityPools/<pool>/providers/<provider>)' },
      { name: 'serviceAccountEmail', variable: 'GCP_SERVICE_ACCOUNT_EMAIL', required: false, hint: 'Optional GCP service account email with roles/aiplatform.user (omit for direct WIF)' },
    ];
    const summary = [
      `Keyless option (recommended): call Gemini through Vertex AI using Google Cloud Workload Identity Federation instead of storing a static ${meta.defaultKeyName}.`,
      `Open ${meta.setupUrl}, create an OIDC provider with issuer "${GITHUB_ACTIONS_OIDC_ISSUER}" trusting ${claimsToTrust.join('; ')}, and grant roles/aiplatform.user to the federated principal or impersonated service account.`,
      `Record the non-secret IDs (${collectFields.map((f) => f.name).join(', ')}) in secrets.GEMINI_API_KEY with ownership="federated", provider="gemini", and your githubActions target.`,
      'Note: remove any existing GEMINI_API_KEY or GOOGLE_API_KEY secret in GitHub Actions because static keys conflict with Vertex AI ADC. Fallback: keep ownership="delegated" and supply a static API key via secretRefs.',
    ].join(' ');
    return {
      provider: 'gemini',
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

  if (provider === 'gemini') {
    if (combined.includes('permission_denied') || combined.includes('aiplatform') || combined.includes('iam')) {
      return `Google Cloud rejected Vertex AI access (HTTP ${status}: ${detail || code}). Check that aiplatform.googleapis.com is enabled on GOOGLE_CLOUD_PROJECT and the federated principal or service account holds roles/aiplatform.user.`;
    }
    if (combined.includes('invalid_grant') || combined.includes('audience') || combined.includes('subject')) {
      return `Google Cloud did not accept the OIDC token for this workflow (HTTP ${status}: ${detail || code}). Check GCP_WORKLOAD_IDENTITY_PROVIDER, attribute conditions for this repository/branch/environment, and service account bindings at ${GEMINI_WIF_SETUP_URL}.`;
    }
    return `Google Cloud Vertex AI token exchange failed (HTTP ${status}${code ? ` ${code}` : ''})${detail ? `: ${detail}` : ''}. Verify your Workload Identity Pool provider and IAM bindings at ${GEMINI_WIF_SETUP_URL}.`;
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

/**
 * Self-contained Node script embedded in GitHub Actions verification workflows
 * before google-github-actions/auth to verify Vertex AI env vars and refuse
 * conflicting static GEMINI_API_KEY / GOOGLE_API_KEY secrets.
 */
export function buildGeminiOidcPreflightScript(): string {
  return [
    'if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) {',
    '  console.error("Static GEMINI_API_KEY or GOOGLE_API_KEY is set in this workflow environment and conflicts with keyless Vertex AI Gemini federation. Remove the static secret before using keyless federation.");',
    '  process.exit(1);',
    '}',
    'if (process.env.GOOGLE_GENAI_USE_VERTEXAI !== "true") {',
    '  console.error("GOOGLE_GENAI_USE_VERTEXAI must be set to \\"true\\" as a GitHub Actions variable for keyless Gemini (Vertex AI).");',
    '  process.exit(1);',
    '}',
    'const required = ["GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION", "GCP_WORKLOAD_IDENTITY_PROVIDER"];',
    'const missing = required.filter((name) => !process.env[name]);',
    'if (missing.length > 0) {',
    '  console.error("Missing Gemini (Vertex AI) workload identity variables: " + missing.join(", ") + ".");',
    '  process.exit(1);',
    '}',
    'console.log("Verified Gemini (Vertex AI) non-secret workload identity variables with zero static API keys.");',
  ].join('\n');
}
