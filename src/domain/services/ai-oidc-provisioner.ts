/**
 * Programmatic Workload Identity Federation (OIDC) setup for OpenAI and Anthropic.
 *
 * Primary-source Admin API references verified 2026-12-11:
 * - OpenAI:
 *   - GET/POST /v1/organization/projects
 *   - GET/POST /v1/organization/workload_identity_providers
 *   - GET/POST /v1/organization/projects/{project_id}/service_accounts
 *   - DELETE   /v1/organization/projects/{project_id}/api_keys/{api_key_id}
 *   - GET/POST /v1/organization/workload_identity_providers/{id}/federation_rules
 * - Anthropic (requires org:admin OAuth bearer token; Admin API keys are rejected):
 *   - GET      /v1/organizations/me
 *   - GET      /v1/organizations/workspaces?include_default=true
 *   - GET/POST /v1/organizations/service_accounts
 *   - GET/POST /v1/organizations/service_accounts/{id}/workspaces
 *   - GET/POST /v1/organizations/federation_issuers
 *   - GET/POST /v1/organizations/federation_rules
 */
import {
  ANTHROPIC_WIF_DEFAULT_AUDIENCE,
  ANTHROPIC_WIF_SETUP_URL,
  GCP_OIDC_ISSUER,
  GITHUB_ACTIONS_OIDC_ISSUER,
  OPENAI_WIF_DEFAULT_AUDIENCE,
} from './workload-identity-federation.js';
import { CREDENTIAL_PAGES } from './connection-roles.js';

export const OPENAI_ADMIN_API_BASE = 'https://api.openai.com/v1';
export const ANTHROPIC_ADMIN_API_BASE = 'https://api.anthropic.com/v1';
export const ANTHROPIC_ADMIN_API_VERSION = '2026-10-21';

const MAX_ERROR_BYTES = 16 * 1024;
const MAX_JSON_BYTES = 512 * 1024;
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_LIST_PAGES = 10;

export type AiOidcTarget =
  | { kind: 'github-actions'; repository: string; targetBranch?: string; environment?: string }
  | { kind: 'cloudrun'; gcpServiceAccountEmail: string; subject: string; environment: string; service?: string };

export interface OpenAiOidcProvisionResult {
  provider: 'openai';
  identityProviderId: string;
  serviceAccountId: string;
  audience: string;
  openaiProjectId: string;
  federationRuleId: string;
  staticKeyDeleted: boolean;
  created: { provider: boolean; serviceAccount: boolean; rule: boolean };
}

export interface AnthropicOidcProvisionResult {
  provider: 'anthropic';
  federationRuleId: string;
  organizationId: string;
  serviceAccountId: string;
  workspaceId: string;
  audience: string;
  issuerId: string;
  created: { issuer: boolean; serviceAccount: boolean; rule: boolean };
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

function normalizeIssuer(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

/** Scrub exact credential values and common API key / bearer token patterns from error messages (DG-087). */
export function scrubCredentialFromMessage(text: string, secret: string): string {
  let clean = text;
  if (secret.trim()) {
    clean = clean.split(secret.trim()).join('[redacted]');
  }
  return clean
    .replace(/sk-(?:ant-|proj-|admin-|svcacct-)?[A-Za-z0-9_-]{8,}/gi, '[redacted]')
    .replace(/Bearer\s+[A-Za-z0-9._-]{12,}/gi, 'Bearer [redacted]');
}

/** Produce a lowercase alphanumeric + hyphen slug accepted by both OpenAI and Anthropic (^[a-z0-9-]+$). */
export function oidcResourceSlug(prefix: string, raw: string, maxLength = 60): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const combined = `${prefix}-${cleaned || 'app'}`.replace(/-+/g, '-');
  return combined.slice(0, maxLength).replace(/-+$/, '') || prefix;
}

// Keep the immutable ID ahead of user-chosen names so truncation cannot reuse an old account.
function resourceTarget(project: string, target: AiOidcTarget, slug: string): string {
  return target.kind === 'cloudrun' ? `${target.subject}-${project}-${slug}` : `${project}-${slug}`;
}

function checkPreviousGoogleRule(target: AiOidcTarget, claims?: Record<string, unknown> | null) {
  if (target.kind === 'cloudrun' && claims?.email === target.gcpServiceAccountEmail && !claims.sub) {
    throw new Error('An email-only Google rule still grants access. Review it with the provider and replace it with a rule matching both the email and numeric subject before continuing. Hypervibe has not revoked it.');
  }
}

function targetSpec(provider: 'openai' | 'anthropic', target: AiOidcTarget): {
  issuer: string;
  audience: string;
  providerLabel: string;
  issuerSlug: string;
  targetSlug: string;
  claims: Record<string, string>;
} {
  const audience = provider === 'openai' ? OPENAI_WIF_DEFAULT_AUDIENCE : ANTHROPIC_WIF_DEFAULT_AUDIENCE;
  if (target.kind === 'github-actions') {
    const claims: Record<string, string> = { repository: target.repository };
    if (target.targetBranch) claims.ref = `refs/heads/${target.targetBranch}`;
    if (target.environment) claims.environment = target.environment;
    return {
      issuer: GITHUB_ACTIONS_OIDC_ISSUER,
      audience,
      providerLabel: 'GitHub Actions (Hypervibe)',
      issuerSlug: 'github-actions',
      targetSlug: target.environment ? `${target.repository}-${target.environment}` : target.repository,
      claims,
    };
  }
  return {
    issuer: GCP_OIDC_ISSUER,
    audience,
    providerLabel: 'Google Cloud (Hypervibe)',
    issuerSlug: 'google-cloud',
    targetSlug: target.environment,
    claims: { email: target.gcpServiceAccountEmail, sub: target.subject },
  };
}

function sameStringRecord(a: Record<string, unknown> | null | undefined, b: Record<string, string>): boolean {
  if (!a || typeof a !== 'object') return false;
  const aKeys = Object.keys(a).sort();
  const bKeys = Object.keys(b).sort();
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((key, idx) => key === bKeys[idx] && a[key] === b[key]);
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  const text = await res.text();
  return text.length > maxBytes ? text.slice(0, maxBytes) : text;
}

async function requestJson<T>(params: {
  fetchImpl: FetchLike;
  url: string;
  method?: 'GET' | 'POST' | 'DELETE';
  headers: Record<string, string>;
  body?: unknown;
  secret: string;
  providerLabel: string;
}): Promise<{ status: number; data: T }> {
  const res = await params.fetchImpl(params.url, {
    method: params.method ?? 'GET',
    headers: {
      ...(params.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...params.headers,
    },
    ...(params.body !== undefined ? { body: JSON.stringify(params.body) } : {}),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const raw = await readBoundedText(res, res.ok ? MAX_JSON_BYTES : MAX_ERROR_BYTES);
  let parsed: unknown = {};
  if (raw.trim()) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      if (res.ok) {
        throw new Error(`${params.providerLabel} returned an unexpected non-JSON response (HTTP ${res.status}).`);
      }
    }
  }
  if (!res.ok) {
    const errObj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    const nested = errObj.error && typeof errObj.error === 'object' ? (errObj.error as Record<string, unknown>) : undefined;
    const rawDetail = typeof nested?.message === 'string'
      ? nested.message
      : typeof errObj.message === 'string'
        ? errObj.message
        : raw.trim();
    const detail = scrubCredentialFromMessage(rawDetail, params.secret).slice(0, 300);
    const err = new Error(
      `${params.providerLabel} API request failed (HTTP ${res.status})${detail ? `: ${detail}` : ''}`
    ) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return { status: res.status, data: parsed as T };
}

/**
 * Provision OpenAI Workload Identity Federation (provider + keyless project service account + rule)
 * using a one-time OpenAI Organization Admin API key. Deletes any auto-created static API key on
 * newly created service accounts so zero static keys remain.
 */
export async function provisionOpenAiWorkloadIdentity(params: {
  adminApiKey: string;
  projectName: string;
  target: AiOidcTarget;
  openaiProjectId?: string;
  fetchImpl?: FetchLike;
  baseUrl?: string;
}): Promise<OpenAiOidcProvisionResult> {
  const apiKey = params.adminApiKey.trim();
  if (!apiKey) {
    throw new Error(`Paste an OpenAI Organization Admin key from ${CREDENTIAL_PAGES.openaiAdmin.setupUrl}.`);
  }
  const fetchImpl = params.fetchImpl ?? fetch;
  const base = (params.baseUrl ?? OPENAI_ADMIN_API_BASE).replace(/\/+$/, '');
  const headers = { Authorization: `Bearer ${apiKey}` };
  const resolved = targetSpec('openai', params.target);

  const call = async <T>(path: string, method: 'GET' | 'POST' | 'DELETE' = 'GET', body?: unknown): Promise<T> => {
    try {
      const res = await requestJson<T>({
        fetchImpl,
        url: `${base}${path}`,
        method,
        headers,
        body,
        secret: apiKey,
        providerLabel: 'OpenAI',
      });
      return res.data;
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status === 401 || status === 403) {
        throw new Error(
          `OpenAI rejected that key (HTTP ${status}). Create an Organization Admin key at ${CREDENTIAL_PAGES.openaiAdmin.setupUrl} — standard project API keys cannot manage Workload Identity.`
        );
      }
      throw error;
    }
  };

  async function listPaginated<T extends { id: string }>(pathBase: string): Promise<T[]> {
    const items: T[] = [];
    let after: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const afterQuery = after ? `&after=${encodeURIComponent(after)}` : '';
      const res = await call<{ data?: T[]; has_more?: boolean; last_id?: string | null }>(
        `${pathBase}?limit=100${afterQuery}`
      );
      if (!Array.isArray(res.data)) throw new Error('OpenAI returned an incomplete list.');
      items.push(...res.data);
      if (!res.has_more) return items;
      if (!res.last_id || !res.data.length) break;
      after = res.last_id;
    }
    throw new Error('Hypervibe could not check every OpenAI page. No further setup was attempted.');
  }

  // 1. Resolve target OpenAI project
  const projects = (await listPaginated<{ id: string; name?: string | null; status?: string | null }>('/organization/projects'))
    .filter((p) => p.status !== 'archived');
  if (projects.length === 0) {
    throw new Error('No active OpenAI projects were found in this organization. Create a project in OpenAI first, then retry.');
  }
  let project = params.openaiProjectId
    ? projects.find((p) => p.id === params.openaiProjectId)
    : undefined;
  if (params.openaiProjectId && !project) {
    throw new Error(`OpenAI project "${params.openaiProjectId}" was not found or is archived.`);
  }
  if (!project) {
    project = projects.find((p) => p.name?.toLowerCase() === params.projectName.toLowerCase())
      ?? (projects.length === 1 ? projects[0] : undefined)
      ?? projects.find((p) => p.name?.toLowerCase() === 'default project');
  }
  if (!project) {
    const choices = projects.slice(0, 8).map((p) => `${p.name ?? '(unnamed)'} (${p.id})`).join(', ');
    throw new Error(`This OpenAI organization has multiple projects (${choices}). Pass scope="<proj_id>" to choose which project should own the service account.`);
  }

  // 2. Reuse or create the OIDC Workload Identity Provider
  const providers = await listPaginated<{
    id: string;
    type?: string;
    issuer?: string;
    audience?: string;
    enabled?: boolean;
  }>('/organization/workload_identity_providers');
  let providerObj = providers.find(
    (p) => p.enabled !== false
      && p.type === 'oidc'
      && typeof p.issuer === 'string'
      && normalizeIssuer(p.issuer) === normalizeIssuer(resolved.issuer)
      && p.audience === resolved.audience
  );
  let createdProvider = false;
  if (!providerObj) {
    providerObj = await call<{ id: string }>('/organization/workload_identity_providers', 'POST', {
      name: resolved.providerLabel,
      type: 'oidc',
      issuer: resolved.issuer,
      audience: resolved.audience,
      description: 'Managed by Hypervibe for keyless workload authentication',
      enabled: true,
    });
    createdProvider = true;
  }

  const rules = await listPaginated<{
    id: string;
    project_id?: string;
    service_account_id?: string;
    attribute_matchers?: Record<string, unknown>;
    enabled?: boolean;
  }>(`/organization/workload_identity_providers/${encodeURIComponent(providerObj.id)}/federation_rules`);
  for (const rule of rules) {
    if (rule.enabled !== false && rule.project_id === project.id) checkPreviousGoogleRule(params.target, rule.attribute_matchers);
  }

  // 3. Reuse or create the project service account (and immediately delete its auto-created static API key)
  const saName = oidcResourceSlug('hypervibe', resourceTarget(params.projectName, params.target, resolved.targetSlug));
  const serviceAccounts = await listPaginated<{ id: string; name?: string; role?: string }>(
    `/organization/projects/${encodeURIComponent(project.id)}/service_accounts`
  );
  let serviceAccount = serviceAccounts.find((sa) => sa.name === saName && sa.role !== 'none');
  let createdServiceAccount = false;
  let staticKeyDeleted = false;
  if (!serviceAccount) {
    const created = await call<{ id: string; name: string; api_key?: { id?: string } | null }>(
      `/organization/projects/${encodeURIComponent(project.id)}/service_accounts`,
      'POST',
      { name: saName }
    );
    serviceAccount = created;
    createdServiceAccount = true;
    const initialKeyId = created.api_key?.id;
    if (initialKeyId) {
      try {
        await call(
          `/organization/projects/${encodeURIComponent(project.id)}/api_keys/${encodeURIComponent(initialKeyId)}`,
          'DELETE'
        );
        staticKeyDeleted = true;
      } catch (deleteErr) {
        const msg = deleteErr instanceof Error ? deleteErr.message : String(deleteErr);
        throw new Error(
          `Created OpenAI service account ${created.id}, but could not delete its initial static API key (${initialKeyId}): ${msg}. Delete that key in OpenAI before continuing.`
        );
      }
    }
  }

  // 4. Reuse or create the federation rule (service account mapping)
  let rule = rules.find(
    (r) => r.enabled !== false
      && r.project_id === project.id
      && r.service_account_id === serviceAccount.id
      && sameStringRecord(r.attribute_matchers, resolved.claims)
  );
  let createdRule = false;
  if (!rule) {
    rule = await call<{ id: string }>(
      `/organization/workload_identity_providers/${encodeURIComponent(providerObj.id)}/federation_rules`,
      'POST',
      {
        project_id: project.id,
        service_account_id: serviceAccount.id,
        name: oidcResourceSlug('hv-rule', resourceTarget(params.projectName, params.target, resolved.targetSlug)),
        description: 'Keyless OIDC mapping created by Hypervibe',
        attribute_matchers: resolved.claims,
        permissions: { type: 'service_account_default' },
        enabled: true,
      }
    );
    createdRule = true;
  }

  return {
    provider: 'openai',
    identityProviderId: providerObj.id,
    serviceAccountId: serviceAccount.id,
    audience: resolved.audience,
    openaiProjectId: project.id,
    federationRuleId: rule.id,
    staticKeyDeleted,
    created: { provider: createdProvider, serviceAccount: createdServiceAccount, rule: createdRule },
  };
}

/**
 * Provision Anthropic Workload Identity Federation (issuer + developer service account + rule)
 * using a short-lived `org:admin` OAuth bearer token (Anthropic rejects Admin API keys here).
 */
export async function provisionAnthropicWorkloadIdentity(params: {
  adminOAuthToken: string;
  projectName: string;
  target: AiOidcTarget;
  workspaceId?: string;
  fetchImpl?: FetchLike;
  baseUrl?: string;
}): Promise<AnthropicOidcProvisionResult> {
  const token = params.adminOAuthToken.trim();
  if (!token) {
    throw new Error('Paste a short-lived Anthropic org:admin OAuth bearer token.');
  }
  if (/^sk-ant-(?:admin|api)/i.test(token)) {
    throw new Error(
      `Anthropic's Workload Identity API rejects static API and Admin keys. Mint a short-lived org:admin OAuth token with "ant auth login --profile admin --admin && ant auth print-credentials --profile admin --access-token", or use the Connect workload wizard at ${ANTHROPIC_WIF_SETUP_URL}.`
    );
  }
  const fetchImpl = params.fetchImpl ?? fetch;
  const base = (params.baseUrl ?? ANTHROPIC_ADMIN_API_BASE).replace(/\/+$/, '');
  const headers = {
    Authorization: `Bearer ${token}`,
    'anthropic-version': ANTHROPIC_ADMIN_API_VERSION,
  };
  const resolved = targetSpec('anthropic', params.target);

  const call = async <T>(path: string, method: 'GET' | 'POST' = 'GET', body?: unknown): Promise<T> => {
    try {
      const res = await requestJson<T>({
        fetchImpl,
        url: `${base}${path}`,
        method,
        headers,
        body,
        secret: token,
        providerLabel: 'Anthropic',
      });
      return res.data;
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status === 401 || status === 403) {
        throw new Error(
          `Anthropic rejected that token (HTTP ${status}). Make sure it is a fresh org:admin OAuth token from "ant auth login --profile admin --admin && ant auth print-credentials --profile admin --access-token" (Admin API keys are not accepted).`
        );
      }
      throw error;
    }
  };

  async function listPaginated<T>(pathBase: string): Promise<T[]> {
    const items: T[] = [];
    // Organization workspaces use IDs. WIF resources use opaque page tokens.
    const byId = pathBase === '/organizations/workspaces';
    const query = new URLSearchParams({ limit: '100' });
    if (byId) query.set('include_default', 'true');
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const res = await call<{ data?: T[]; has_more?: boolean; last_id?: string | null; next_page?: string | null }>(
        `${pathBase}?${query}`
      );
      if (!Array.isArray(res.data)) throw new Error('Anthropic returned an incomplete list.');
      items.push(...res.data);
      if (byId ? res.has_more === false : res.next_page === null) return items;
      const cursor = byId ? res.last_id : res.next_page;
      if ((byId && res.has_more !== true) || typeof cursor !== 'string' || !cursor) {
        throw new Error('Anthropic returned an incomplete list.');
      }
      query.set(byId ? 'after_id' : 'page', cursor);
    }
    throw new Error('Hypervibe could not check every Anthropic page. No further setup was attempted.');
  }

  // 1. Read organization UUID
  const org = await call<{ id: string; name?: string }>('/organizations/me');
  if (!org.id) {
    throw new Error('Anthropic did not return an organization ID from /v1/organizations/me.');
  }

  // 2. Resolve target workspace (include_default=true is required so Default Workspace appears)
  const workspaces = (await listPaginated<{ id: string; name?: string; archived_at?: string | null }>(
    '/organizations/workspaces'
  )).filter((w) => !w.archived_at);
  if (workspaces.length === 0) {
    throw new Error('No active Anthropic workspaces were found in this organization.');
  }
  let workspace = params.workspaceId
    ? workspaces.find((w) => w.id === params.workspaceId)
    : undefined;
  if (params.workspaceId && !workspace) {
    throw new Error(`Anthropic workspace "${params.workspaceId}" was not found or is archived.`);
  }
  if (!workspace) {
    workspace = workspaces.find((w) => w.name?.toLowerCase() === params.projectName.toLowerCase())
      ?? (workspaces.length === 1 ? workspaces[0] : undefined)
      ?? workspaces.find((w) => w.name?.toLowerCase() === 'default workspace');
  }
  if (!workspace) {
    const choices = workspaces.slice(0, 8).map((w) => `${w.name ?? '(unnamed)'} (${w.id})`).join(', ');
    throw new Error(`This Anthropic organization has multiple workspaces (${choices}). Pass scope="<wrkspc_id>" to pick one.`);
  }

  if (!workspace.id) throw new Error('Anthropic did not return the selected workspace ID.');
  const rules = (await listPaginated<{
    id: string;
    issuer_id?: string;
    workspace_id?: string | null;
    workspace_ids: string[];
    applies_to_all_workspaces: boolean;
    oauth_scope?: string;
    archived_at?: string | null;
    target?: { type?: string; service_account_id?: string };
    match?: { audience?: string | null; claims?: Record<string, unknown> | null; subject_prefix?: string | null; condition?: string | null };
  }>('/organizations/federation_rules')).filter((r) => !r.archived_at);
  const issuers = (await listPaginated<{ id: string; issuer_url?: string; archived_at?: string | null }>(
    '/organizations/federation_issuers'
  )).filter((i) => !i.archived_at);
  const matchingIssuers = issuers.filter(i => typeof i.issuer_url === 'string' && normalizeIssuer(i.issuer_url) === normalizeIssuer(resolved.issuer));
  for (const rule of rules) {
    if (matchingIssuers.some(i => i.id === rule.issuer_id)) checkPreviousGoogleRule(params.target, rule.match?.claims);
  }

  // 3. Reuse or create the developer service account
  const saSlug = oidcResourceSlug('hypervibe', resourceTarget(params.projectName, params.target, resolved.targetSlug));
  type ServiceAccount = { id: string; name: string; organization_role: string; archived_at?: string | null };
  const serviceAccounts = (await listPaginated<ServiceAccount>('/organizations/service_accounts'))
    .filter((sa) => !sa.archived_at);
  let serviceAccount = serviceAccounts.find((sa) => sa.name === saSlug);
  let createdServiceAccount = false;
  if (!serviceAccount) {
    serviceAccount = await call<ServiceAccount>('/organizations/service_accounts', 'POST', {
      name: saSlug,
      organization_role: 'developer',
      description: `Keyless service account created by Hypervibe for ${params.projectName}`,
    });
    createdServiceAccount = true;
  }
  if (!serviceAccount.id || serviceAccount.name !== saSlug || serviceAccount.organization_role !== 'developer' || serviceAccount.archived_at) {
    throw new Error('Hypervibe could not verify the Anthropic developer service account.');
  }

  // A membership can also activate pre-existing rules from other issuers.
  let issuerObj = matchingIssuers[0];
  const workspaceRules = rules.filter(r => {
    if (r.target?.service_account_id !== serviceAccount.id) return false;
    if (typeof r.applies_to_all_workspaces !== 'boolean' || !Array.isArray(r.workspace_ids)) {
      throw new Error('Anthropic did not confirm which workspaces a federation rule can access.');
    }
    return r.applies_to_all_workspaces || r.workspace_ids.includes(workspace.id) || r.workspace_id === workspace.id;
  });
  let rule: { id: string } | undefined = workspaceRules.find(
    (r) => issuerObj && r.issuer_id === issuerObj.id
      && !r.applies_to_all_workspaces
      && (r.workspace_ids.length ? r.workspace_ids.length === 1 && r.workspace_ids[0] === workspace.id : r.workspace_id === workspace.id)
      && r.oauth_scope === 'workspace:developer'
      && r.target?.type === 'service_account'
      && (r.match?.audience ?? ANTHROPIC_WIF_DEFAULT_AUDIENCE) === resolved.audience
      && !r.match?.subject_prefix
      && !r.match?.condition
      && sameStringRecord(r.match?.claims, resolved.claims)
  );

  // POST replaces an existing role. Check membership first, including the implicit default workspace.
  type Membership = { service_account_id: string; workspace_id: string; workspace_role: string; implicit?: boolean | null };
  const membershipsPath = `/organizations/service_accounts/${encodeURIComponent(serviceAccount.id)}/workspaces`;
  const memberships = await listPaginated<Membership>(membershipsPath);
  if (memberships.some(m => m.service_account_id !== serviceAccount.id || !m.workspace_id)) {
    throw new Error('Anthropic returned an unexpected workspace membership.');
  }
  const current = memberships.find(m => m.workspace_id === workspace.id);
  const role = 'workspace_developer';
  if (current) {
    if (current.workspace_role !== role && !(current.implicit === true && current.workspace_role === 'workspace_user')) {
      throw new Error('The Anthropic service account already has a different workspace role. Review it in Claude Console. Hypervibe left it unchanged.');
    }
  } else {
    if (workspaceRules.some(r => r !== rule)) {
      throw new Error('Adding this service account to the workspace could enable another federation rule. Review its rules in Claude Console first.');
    }
    const added = await call<Membership>(membershipsPath, 'POST', { workspace_id: workspace.id, workspace_role: role });
    if (added.service_account_id !== serviceAccount.id || added.workspace_id !== workspace.id || added.workspace_role !== role) {
      throw new Error('Anthropic did not confirm the requested workspace membership. Check the service account in Claude Console.');
    }
  }

  // 4. Reuse or create the OIDC federation issuer
  let createdIssuer = false;
  if (!issuerObj) {
    issuerObj = await call<{ id: string }>('/organizations/federation_issuers', 'POST', {
      name: oidcResourceSlug('hv', resolved.issuerSlug),
      issuer_url: resolved.issuer,
      jwks: { type: 'discovery' },
    });
    createdIssuer = true;
  }

  // 5. Create a missing rule without pinning event_name to push so manual verification works.
  let createdRule = false;
  if (!rule) {
    rule = await call<{ id: string }>('/organizations/federation_rules', 'POST', {
      name: oidcResourceSlug('hv-rule', resourceTarget(params.projectName, params.target, resolved.targetSlug)),
      description: `Keyless OIDC rule created by Hypervibe for ${params.projectName}`,
      issuer_id: issuerObj.id,
      match: {
        audience: resolved.audience,
        claims: resolved.claims,
      },
      target: {
        type: 'service_account',
        service_account_id: serviceAccount.id,
      },
      workspace_id: workspace.id,
      oauth_scope: 'workspace:developer',
      token_lifetime_seconds: 600,
    });
    createdRule = true;
  }

  return {
    provider: 'anthropic',
    federationRuleId: rule.id,
    organizationId: org.id,
    serviceAccountId: serviceAccount.id,
    workspaceId: workspace.id,
    audience: resolved.audience,
    issuerId: issuerObj.id,
    created: { issuer: createdIssuer, serviceAccount: createdServiceAccount, rule: createdRule },
  };
}
