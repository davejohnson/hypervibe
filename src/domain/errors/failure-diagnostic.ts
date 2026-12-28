import { z } from 'zod';

/**
 * Closed, bounded, redacted failure diagnostic contract shared across the
 * OpenTofu engine, cloud provider adapters, receipts, and command envelopes.
 *
 * Diagnostics explain *why* an operation failed or remained unknown. They NEVER
 * establish resource absence, grant authority, or authorize automatic retries.
 */
export const FAILURE_CATEGORIES = [
  'authorization',
  'rate_limit',
  'network',
  'timeout',
  'cancelled',
  'execution',
  'invalid_response',
  'drift',
  'policy',
  'not_found',
  'unknown',
] as const;

export type FailureCategory = (typeof FAILURE_CATEGORIES)[number];

export const FAILURE_ADDRESS_REASONS = [
  'failed',
  'unapproved',
  'missing',
  'unsupported',
  'network_interrupted',
] as const;

export type FailureAddressReason = (typeof FAILURE_ADDRESS_REASONS)[number];

export const ALLOWED_NETWORK_CAUSE_CODES = [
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
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
] as const;

export type NetworkCauseCode = (typeof ALLOWED_NETWORK_CAUSE_CODES)[number];

const ALLOWED_NETWORK_CAUSE_CODE_SET = new Set<string>(ALLOWED_NETWORK_CAUSE_CODES);

const PROVIDER_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const OPERATION_OR_STAGE_PATTERN = /^[a-z][a-z0-9_ -]{0,63}$/;
const PROVIDER_CODE_PATTERN = /^[A-Za-z0-9_.:/-]{1,80}$/;
const ADDRESS_OPERATION_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
/**
 * Bounded resource address syntax (OpenTofu / provider addresses like
 * `google_cloud_run_v2_service.web`, `module.net.aws_s3_bucket.uploads[0]`, or
 * `google_project_iam_member.roles["sa"]`). Rejects spaces, newlines, `=`,
 * template expressions, and arbitrary prose/secrets.
 */
const FAILURE_ADDRESS_PATTERN = /^[A-Za-z_][A-Za-z0-9_.\[\]"'/-]{0,199}$/;

export function isValidFailureAddress(value: string): boolean {
  return FAILURE_ADDRESS_PATTERN.test(value) && !value.includes('${') && !value.includes('%{');
}

export const failureAddressSchema = z.object({
  address: z.string().refine(isValidFailureAddress, 'Invalid failure resource address.'),
  operation: z.string().regex(ADDRESS_OPERATION_PATTERN).optional(),
  reason: z.enum(FAILURE_ADDRESS_REASONS).optional(),
}).strict();

export type FailureAddressEntry = z.infer<typeof failureAddressSchema>;

export const failureDiagnosticSchema = z.object({
  category: z.enum(FAILURE_CATEGORIES),
  provider: z.string().regex(PROVIDER_PATTERN),
  operation: z.string().regex(OPERATION_OR_STAGE_PATTERN),
  stage: z.string().regex(OPERATION_OR_STAGE_PATTERN).optional(),
  httpStatus: z.number().int().min(100).max(599).optional(),
  providerCode: z.string().regex(PROVIDER_CODE_PATTERN).optional(),
  causeCode: z.enum(ALLOWED_NETWORK_CAUSE_CODES).optional(),
  exitCode: z.number().int().min(-2147483648).max(2147483647).optional(),
  interrupted: z.enum(['timeout', 'cancelled']).optional(),
  truncated: z.literal(true).optional(),
  retryAfterSeconds: z.number().int().min(0).max(86400).optional(),
  addresses: z.array(failureAddressSchema).max(50).optional(),
  summary: z.string().min(1).max(300).optional(),
}).strict();

export type FailureDiagnostic = z.infer<typeof failureDiagnosticSchema>;

/** Parse and strictly validate an unknown value as a FailureDiagnostic. */
export function parseFailureDiagnostic(input: unknown): FailureDiagnostic {
  return failureDiagnosticSchema.parse(input);
}

/** Construct a validated FailureDiagnostic, omitting undefined optional keys. */
export function failureDiagnostic(input: FailureDiagnostic): FailureDiagnostic {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) cleaned[key] = value;
  }
  return failureDiagnosticSchema.parse(cleaned);
}

/** Normalize a bounded provider error code; returns undefined if it contains prose or unsafe characters. */
export function sanitizeProviderCode(code: unknown): string | undefined {
  if (typeof code !== 'string') return undefined;
  const trimmed = code.trim();
  return PROVIDER_CODE_PATTERN.test(trimmed) ? trimmed : undefined;
}

/** Collapse whitespace and cap an already-redacted short summary to 300 chars. */
export function boundDiagnosticSummary(summary: string | undefined, maxLength = 300): string | undefined {
  if (!summary) return undefined;
  const compact = summary.replace(/\s+/g, ' ').trim();
  if (!compact) return undefined;
  return compact.length <= maxLength ? compact : `${compact.slice(0, Math.max(1, maxLength - 3))}...`;
}

/**
 * Extract an allowlisted Node/undici network/TLS error code from `error.code`
 * or nested `error.cause` (up to depth 4). Never retains or serializes raw cause objects.
 */
export function extractNetworkCauseCode(error: unknown): NetworkCauseCode | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth++) {
    const record = current as { code?: unknown; name?: unknown; cause?: unknown };
    if (typeof record.code === 'string') {
      if (ALLOWED_NETWORK_CAUSE_CODE_SET.has(record.code)) {
        return record.code as NetworkCauseCode;
      }
      if (record.code.startsWith('ERR_SSL_')) {
        return 'ERR_SSL';
      }
    }
    if (record.name === 'AbortError') return 'ABORT_ERR';
    if (record.name === 'TimeoutError') return 'ETIMEDOUT';
    current = record.cause;
  }
  return undefined;
}

/** Map an HTTP response status code into a closed FailureCategory. */
export function classifyHttpFailure(status: number): FailureCategory {
  if (status === 401 || status === 403) return 'authorization';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limit';
  if (status === 408 || status === 504) return 'timeout';
  if (status >= 400 && status <= 599) return 'execution';
  return 'unknown';
}

/** Parse a numeric or HTTP-date Retry-After header value into bounded seconds (0..86400). */
export function parseRetryAfterSeconds(headerValue: string | null | undefined, nowMs = Date.now()): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds)) return undefined;
    return Math.min(86400, Math.max(0, Math.trunc(seconds)));
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) return undefined;
  const deltaSeconds = Math.ceil((timestamp - nowMs) / 1000);
  return Math.min(86400, Math.max(0, deltaSeconds));
}

/**
 * Thin error wrapper carrying a strictly validated FailureDiagnostic without
 * retaining raw upstream Error/cause chains.
 */
export class FailureDiagnosticError extends Error {
  readonly diagnostic: FailureDiagnostic;

  constructor(diagnostic: FailureDiagnostic, message: string) {
    super(message);
    this.name = 'FailureDiagnosticError';
    this.diagnostic = failureDiagnostic(diagnostic);
  }
}
