import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import type {
  EngineProviderRequirement,
  FailureCategory,
  FailureDiagnostic,
  NetworkCauseCode,
} from '@hypervibe/hypervibe/plugin';

/** Authoritative pinned Cloudflare OpenTofu provider requirement (must match core). */
export const AUTHORITATIVE_CLOUDFLARE_PROVIDER_PIN: EngineProviderRequirement = {
  source: 'cloudflare/cloudflare',
  version: '5.19.1',
  lockHashes: [
    'h1:HkKPMZ/n+QiExkRUSLjGMTGnuIaph+k932LiTp7CKZM=',
    'h1:LicdZu3hugYpWuCAprg2EslbVP0zANnV9n9/2KiOnYc=',
    'h1:VvnqJUTXlbKrB/6X2K9dc7lE3CQj3KX055gr+bMyXsg=',
    'h1:XYVRvCG+auhkY1NnSe6pK7ClqKW5GX8BgUnMQwfC7mQ=',
    'h1:Xf1PHfUfK690caJYZvoudKKBppfleJ6RcqsEQWqKVCw=',
    'h1:i6pbudcLi1X2MVeN9IV3bDeiGWnWhn+v9dMrMzAN+l8=',
    'h1:mopYISyLkUVUwMjJbuPenxIUVDrna1/7ACB1hfMfciU=',
    'h1:xfoTAyKkR12F8nuVC96DwBA2Fva38o5BnYHLXZzmDP4=',
    'zh:0651618000db705564dab5a25322b9d76ea54b7dd78931ed3565497b559babeb',
    'zh:1a7847e9479fb6d21a65ef933ffae1416b1e4b44ca940c0d6c50fc4248cc4a0d',
    'zh:5597cee5854131045eb9f201ae3a70b59c51955d31a647d9616863c746d902cb',
    'zh:580786830d93e35b957754fd4c62d4681a3b19abc28b757e41acba26455663b1',
    'zh:83c4bdfb0e74fd50e56fff3c461d76c1c1ec61af3f679e4de1aa70b5ed05a09f',
    'zh:abb4d1052cee61d80f9cb51e5421e3c118312403afb7104b98bd7e310ac736ee',
    'zh:b0aeeb3d66ea4d719989875e778c477065ba941e3a76e9a8caacc3be08208dd9',
    'zh:e43b4b2dfcec1ce2115f5a5c86042d432deb49bee8eae103eb56d97ea02e2e3b',
    'zh:f809ab383cca0a5f83072981c64208cbd7fa67e986a86ee02dd2c82333221e32',
  ],
};

const CLOUDFLARE_DNS_TOKEN_PERMISSIONS = [
  { key: 'zone', type: 'read' },
  { key: 'zone_settings', type: 'read' },
  { key: 'dns', type: 'edit' },
  { key: 'account_settings', type: 'read' },
  { key: 'workers_routes', type: 'edit' },
  { key: 'workers_scripts', type: 'edit' },
  { key: 'dynamic_redirect', type: 'edit' },
];
const CLOUDFLARE_DNS_PERMISSION_QUERY = encodeURIComponent(JSON.stringify(CLOUDFLARE_DNS_TOKEN_PERMISSIONS));

export const CLOUDFLARE_TOKEN_GUIDE = 'https://developers.cloudflare.com/fundamentals/api/how-to/account-owned-token-template/';

export const CLOUDFLARE_TOKEN_URLS = {
  user: `https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=${CLOUDFLARE_DNS_PERMISSION_QUERY}&accountId=%2A&zoneId=all&name=Hypervibe%20DNS%20and%20domains`,
  account: `https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys=${CLOUDFLARE_DNS_PERMISSION_QUERY}&name=Hypervibe%20DNS%20and%20domains`,
} as const;

export interface CloudflareTokenFormContext {
  project?: string;
  scope?: string;
  accountId?: string;
  zoneId?: string;
}

function formLabel(value?: string): string | undefined {
  const cleaned = value?.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned.length > 120) return undefined;
  if (
    /(?:github_pat_[A-Za-z0-9_]+|gh[pousr]_[A-Za-z0-9]+|glpat-[A-Za-z0-9_-]+|sk_(?:live|test)_[A-Za-z0-9]+|rk_(?:live|test)_[A-Za-z0-9]+|pk_(?:live|test)_[A-Za-z0-9]+|cf[ua]t_[A-Za-z0-9_-]+|SG\.[A-Za-z0-9._-]+|AIza[0-9A-Za-z_-]+|-----BEGIN)/i.test(cleaned)
    || /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/.test(cleaned)
  ) {
    return undefined;
  }
  return cleaned;
}

function limitLabel(value: string, length: number): string {
  return Array.from(value).slice(0, length).join('');
}

export function cloudflareSetupUrl(kind: 'user' | 'account', options: CloudflareTokenFormContext = {}): string {
  const template = CLOUDFLARE_TOKEN_URLS[kind];
  const project = formLabel(options.project);
  const scope = formLabel(options.scope);
  const context = scope && /^[A-Za-z0-9*.-]{1,253}$/.test(scope) ? scope : project;
  const accountId = options.accountId && /^[a-f0-9]{32}$/i.test(options.accountId) ? options.accountId : undefined;
  const zoneId = options.zoneId && /^[a-f0-9]{32}$/i.test(options.zoneId) ? options.zoneId : undefined;
  if (!context && !accountId && !zoneId) return template;
  const url = new URL(template);
  if (context) url.searchParams.set('name', limitLabel(`Hypervibe DNS and domains: ${context}`, 120));
  if (kind === 'user') {
    if (accountId) url.searchParams.set('accountId', accountId);
    if (zoneId) url.searchParams.set('zoneId', zoneId);
  }
  return url.href;
}

export function cloudflareTokenForm(
  kind: 'user' | 'account',
  context: CloudflareTokenFormContext,
  permissions?: string
): string {
  const url = `${cloudflareSetupUrl(kind, context)} (provider guide: ${CLOUDFLARE_TOKEN_GUIDE})`;
  if (permissions) return `Create a replacement token using this pre-filled form (${permissions}): ${url}`;
  return kind === 'account'
    ? `Create or review Account API Tokens in Cloudflare at Manage Account > Account API Tokens: ${url}`
    : `Create a User API Token in Cloudflare at My Profile > API Tokens: ${url}`;
}

export function cloudflareTokenKind(token: string): 'user' | 'account' | 'unknown' {
  let normalized = token.trim();
  if (
    (normalized.startsWith('"') && normalized.endsWith('"'))
    || (normalized.startsWith("'") && normalized.endsWith("'"))
  ) {
    normalized = normalized.slice(1, -1).trim();
  }
  normalized = normalized
    .replace(/^authorization:\s*bearer\s+/i, '')
    .replace(/^bearer\s+/i, '')
    .trim();
  if (normalized.startsWith('cfut_')) return 'user';
  if (normalized.startsWith('cfat_')) return 'account';
  return 'unknown';
}

export function createCloudflareTransportRejection(input: {
  kind: 'registrar_purchase_rejected' | 'credential_rejected';
  message: string;
  httpStatus?: number;
  providerCodes?: readonly number[];
  diagnostic?: FailureDiagnostic;
}) {
  return {
    __hypervibeCloudflareRejection: true as const,
    kind: input.kind,
    message: input.message,
    ...(input.httpStatus !== undefined ? { httpStatus: input.httpStatus } : {}),
    ...(input.providerCodes?.length ? { providerCodes: [...input.providerCodes] } : {}),
    ...(input.diagnostic ? { diagnostic: input.diagnostic } : {}),
  };
}

/** Only a provider-observed public HTTPS origin, never an arbitrary URL/path. */
export function normalizedTrafficOrigin(hostname: string, value: string): string {
  const url = new URL(value);
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (url.protocol !== 'https:' || url.username || url.password || url.port
    || url.pathname !== '/' || url.search || url.hash
    || host === hostname.toLowerCase().replace(/\.$/, '')
    || isIP(host.replace(/^\[|\]$/g, '')) || !host.includes('.')
    || /(?:^|\.)(?:localhost|local|internal|invalid|test)$/.test(host)) {
    throw new Error('Traffic target must be the independently observed public HTTPS origin of a different service.');
  }
  return url.origin;
}

export function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, child]) => [key, canonicalizeJson(child)])
  );
}

export function canonicalJsonSha256(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(canonicalizeJson(value)), 'utf8')
    .digest('hex');
}

export function normalizeDomainName(domain: string): string {
  return domain.trim().toLowerCase().replace(/\.+$/, '');
}

export function fallbackZoneScopeForDomain(domain: string): string {
  const normalized = normalizeDomainName(domain);
  const labels = normalized.split('.').filter(Boolean);
  if (labels.length <= 2) return normalized;
  return labels.slice(-2).join('.');
}

const NETWORK_CAUSE_CODES = new Set<NetworkCauseCode>([
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ABORT_ERR',
  'ERR_SSL',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
]);

const TIMEOUT_CAUSE_CODES = new Set<NetworkCauseCode>([
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

const MESSAGE_NETWORK_CAUSE_PATTERN = /\b(ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNABORTED|EHOSTUNREACH|ENETUNREACH|EPIPE)\b/;

export function extractNetworkCauseCode(error: unknown): NetworkCauseCode | undefined {
  let current: unknown = error;
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 6 && current && typeof current === 'object' && !seen.has(current); depth++) {
    seen.add(current);
    const record = current as { code?: unknown; name?: unknown; cause?: unknown };
    if (typeof record.code === 'string') {
      const code = record.code.trim().toUpperCase();
      if (NETWORK_CAUSE_CODES.has(code as NetworkCauseCode)) return code as NetworkCauseCode;
      if (code.startsWith('ERR_SSL') || code.startsWith('ERR_TLS')) return 'ERR_SSL';
    }
    if (record.name === 'AbortError') return 'ABORT_ERR';
    if (record.name === 'TimeoutError') return 'ETIMEDOUT';
    current = record.cause;
  }
  return undefined;
}

export function parseRetryAfterSeconds(headerValue: string | null | undefined, nowMs = Date.now()): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(parsed) ? Math.min(86400, Math.max(0, parsed)) : undefined;
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) return undefined;
  const deltaSeconds = Math.ceil((timestamp - nowMs) / 1000);
  return Math.min(86400, Math.max(0, deltaSeconds));
}

export function classifyHttpFailure(status: number): FailureCategory {
  if (status === 401 || status === 403) return 'authorization';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limit';
  if (status === 408 || status === 504) return 'timeout';
  if (status >= 500 && status <= 599) return 'execution';
  return 'unknown';
}

export class FailureDiagnosticError extends Error {
  readonly diagnostic: FailureDiagnostic;

  constructor(diagnostic: FailureDiagnostic, message: string) {
    super(message);
    this.name = 'FailureDiagnosticError';
    this.diagnostic = diagnostic;
  }
}

export function classifyResponseBodyError(
  error: unknown,
  context: { provider: string; operation: string; httpStatus: number; retryAfterSeconds?: number; ok: boolean }
): FailureDiagnostic {
  const causeCode = extractNetworkCauseCode(error);
  if (causeCode) {
    const category: FailureCategory = causeCode === 'ABORT_ERR'
      ? 'cancelled'
      : TIMEOUT_CAUSE_CODES.has(causeCode)
        ? 'timeout'
        : 'network';
    return {
      category,
      provider: context.provider,
      operation: context.operation,
      httpStatus: context.httpStatus,
      causeCode,
      ...(context.retryAfterSeconds !== undefined ? { retryAfterSeconds: context.retryAfterSeconds } : {}),
    };
  }
  return {
    category: !context.ok ? classifyHttpFailure(context.httpStatus) : 'invalid_response',
    provider: context.provider,
    operation: context.operation,
    httpStatus: context.httpStatus,
    ...(context.retryAfterSeconds !== undefined ? { retryAfterSeconds: context.retryAfterSeconds } : {}),
  };
}

export function classifyErrorToDiagnostic(
  error: unknown,
  context: { provider: string; operation: string }
): FailureDiagnostic {
  if (error instanceof FailureDiagnosticError) return error.diagnostic;
  const record = error && typeof error === 'object' ? error as Record<string, unknown> : {};
  const httpStatus = typeof record.status === 'number' && Number.isInteger(record.status) && record.status >= 100 && record.status <= 599
    ? record.status
    : undefined;
  const providerCodes = Array.isArray(record.providerCodes) ? record.providerCodes : undefined;
  const firstCode = providerCodes?.find((code) => typeof code === 'number' && Number.isInteger(code));
  const providerCode = firstCode !== undefined ? String(firstCode) : undefined;
  const retryAfterSeconds = typeof record.retryAfterSeconds === 'number' && Number.isInteger(record.retryAfterSeconds)
    ? Math.min(86400, Math.max(0, record.retryAfterSeconds))
    : undefined;
  const causeCode = extractNetworkCauseCode(error)
    ?? (error instanceof Error ? (MESSAGE_NETWORK_CAUSE_PATTERN.exec(error.message)?.[1] as NetworkCauseCode | undefined) : undefined);
  const fetchTransportError = causeCode === undefined
    && error instanceof Error
    && /\b(?:fetch failed|socket hang up)\b/i.test(error.message);

  let category: FailureCategory = 'unknown';
  if (httpStatus !== undefined) category = classifyHttpFailure(httpStatus);
  else if (causeCode) {
    if (causeCode === 'ABORT_ERR') category = 'cancelled';
    else if (TIMEOUT_CAUSE_CODES.has(causeCode)) category = 'timeout';
    else category = 'network';
  } else if (fetchTransportError) {
    category = 'network';
  }

  return {
    category,
    provider: context.provider,
    operation: context.operation,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(providerCode ? { providerCode } : {}),
    ...(causeCode ? { causeCode } : {}),
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
  };
}
