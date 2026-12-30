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

const MESSAGE_NETWORK_CAUSE_PATTERN = /\b(ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNABORTED|EHOSTUNREACH|ENETUNREACH|EPIPE)\b/;

function extractNetworkCauseCodeFromMessage(message: string): NetworkCauseCode | undefined {
  const match = MESSAGE_NETWORK_CAUSE_PATTERN.exec(message);
  return match?.[1] as NetworkCauseCode | undefined;
}

const GENERIC_ERROR_NAMES = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'URIError',
  'ReferenceError',
  'EvalError',
  'DOMException',
  'AbortError',
  'TimeoutError',
  'HvError',
  'GitHubApiError',
  'CloudflareApiError',
  'FailureDiagnosticError',
  'ProviderLogsReadError',
  'RejectedCloudCredential',
  'RejectedGitHubToken',
]);

const TIMEOUT_CAUSE_CODES = new Set<NetworkCauseCode>([
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

function normalizeProviderId(provider: string): string {
  const cleaned = provider.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 48);
  return cleaned || 'unknown';
}

function normalizeOperationOrStage(value: string, fallback: string): string {
  const cleaned = value.trim().toLowerCase().replace(/[^a-z0-9_ -]/g, '_').replace(/^[^a-z]+/, '').slice(0, 64);
  return cleaned || fallback;
}

function validHttpStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

function readRetryAfterHeader(headers: unknown): number | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  if (typeof (headers as { get?: unknown }).get === 'function') {
    return parseRetryAfterSeconds((headers as { get: (name: string) => string | null }).get('retry-after'));
  }
  const map = headers as Record<string, unknown>;
  const raw = map['retry-after'] ?? map['Retry-After'];
  return typeof raw === 'string' ? parseRetryAfterSeconds(raw) : undefined;
}

function extractRetryAfterFromError(error: Record<string, unknown>): number | undefined {
  if (typeof error.retryAfterSeconds === 'number' && Number.isInteger(error.retryAfterSeconds)) {
    return Math.min(86400, Math.max(0, error.retryAfterSeconds));
  }
  if (typeof error.retryAfter === 'string') {
    return parseRetryAfterSeconds(error.retryAfter);
  }
  const response = error.response as { headers?: unknown } | undefined;
  const sdkResponse = error.$response as { headers?: unknown } | undefined;
  return readRetryAfterHeader(response?.headers)
    ?? readRetryAfterHeader(sdkResponse?.headers)
    ?? readRetryAfterHeader(error.headers);
}

/**
 * Classify an unknown thrown error into a strictly validated FailureDiagnostic
 * without retaining raw Error objects, raw cause chains, or unredacted messages.
 */
export function classifyErrorToDiagnostic(
  error: unknown,
  context: { provider: string; operation: string; stage?: string; summary?: string }
): FailureDiagnostic {
  if (error instanceof FailureDiagnosticError) {
    return error.diagnostic;
  }
  if (error && typeof error === 'object' && 'diagnostic' in error) {
    const parsedDiagnostic = failureDiagnosticSchema.safeParse((error as { diagnostic?: unknown }).diagnostic);
    if (parsedDiagnostic.success) {
      return parsedDiagnostic.data;
    }
  }

  const provider = normalizeProviderId(context.provider);
  const operation = normalizeOperationOrStage(context.operation, 'operation');
  const stage = context.stage ? normalizeOperationOrStage(context.stage, 'stage') : undefined;
  const summary = boundDiagnosticSummary(context.summary);
  const causeCode = extractNetworkCauseCode(error)
    ?? (error instanceof Error ? extractNetworkCauseCodeFromMessage(error.message) : undefined);
  const fetchTransportError = causeCode === undefined
    && error instanceof Error
    && /\b(?:fetch failed|socket hang up)\b/i.test(error.message);

  const record = error && typeof error === 'object' ? error as Record<string, unknown> : {};
  const metadata = record.$metadata && typeof record.$metadata === 'object'
    ? record.$metadata as Record<string, unknown>
    : undefined;
  const response = record.response && typeof record.response === 'object'
    ? record.response as Record<string, unknown>
    : undefined;

  const httpStatus = validHttpStatus(record.httpStatus)
    ?? validHttpStatus(record.status)
    ?? validHttpStatus(record.statusCode)
    ?? validHttpStatus(metadata?.httpStatusCode)
    ?? validHttpStatus(response?.status);

  const providerCodes = Array.isArray(record.providerCodes) ? record.providerCodes : undefined;
  const firstNumericCode = providerCodes?.find((code) => typeof code === 'number' && Number.isInteger(code));
  const rawProviderCode = typeof record.providerCode === 'string'
    ? record.providerCode
    : firstNumericCode !== undefined
      ? String(firstNumericCode)
      : typeof record.name === 'string' && !GENERIC_ERROR_NAMES.has(record.name)
        ? record.name
        : undefined;
  const providerCode = sanitizeProviderCode(rawProviderCode);
  const retryAfterSeconds = extractRetryAfterFromError(record);

  let category: FailureCategory = 'unknown';
  if (record.rateLimited === true) {
    category = 'rate_limit';
  } else if (
    providerCode
    && /Throttling|TooManyRequests|RateLimit/i.test(providerCode)
    && (httpStatus === undefined || httpStatus === 400 || httpStatus === 429 || httpStatus === 503)
  ) {
    category = 'rate_limit';
  } else if (httpStatus !== undefined) {
    category = classifyHttpFailure(httpStatus);
  } else if (record.name === 'RejectedCloudCredential' || record.name === 'RejectedGitHubToken') {
    category = 'authorization';
  } else if (providerCode && /AccessDenied|Unauthorized|Unauthenticated|ExpiredToken|InvalidClientToken/i.test(providerCode)) {
    category = 'authorization';
  } else if (providerCode && /NotFound|NoSuchEntity|ParameterNotFound/i.test(providerCode)) {
    category = 'not_found';
  } else if (causeCode) {
    if (causeCode === 'ABORT_ERR') category = 'cancelled';
    else if (TIMEOUT_CAUSE_CODES.has(causeCode)) category = 'timeout';
    else category = 'network';
  } else if (fetchTransportError) {
    category = 'network';
  }

  return failureDiagnostic({
    category,
    provider,
    operation,
    ...(stage ? { stage } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(providerCode ? { providerCode } : {}),
    ...(causeCode ? { causeCode } : {}),
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    ...(summary ? { summary } : {}),
  });
}

/**
 * Classify a failure thrown while consuming/parsing an HTTP response body,
 * preserving transport/timeout causes instead of misreporting them as malformed JSON.
 */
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
    return failureDiagnostic({
      category,
      provider: normalizeProviderId(context.provider),
      operation: normalizeOperationOrStage(context.operation, 'operation'),
      httpStatus: context.httpStatus,
      causeCode,
      ...(context.retryAfterSeconds !== undefined ? { retryAfterSeconds: context.retryAfterSeconds } : {}),
    });
  }
  return failureDiagnostic({
    category: !context.ok ? classifyHttpFailure(context.httpStatus) : 'invalid_response',
    provider: normalizeProviderId(context.provider),
    operation: normalizeOperationOrStage(context.operation, 'operation'),
    httpStatus: context.httpStatus,
    ...(context.retryAfterSeconds !== undefined ? { retryAfterSeconds: context.retryAfterSeconds } : {}),
  });
}

/**
 * Scrub a FailureDiagnostic through a redaction function. Drops providerCode or
 * addresses if redaction modifies them so echoed secrets never survive in structured fields.
 */
export function redactDiagnostic(
  diagnostic: FailureDiagnostic,
  redact: (text: string) => string
): FailureDiagnostic {
  const safeProviderCode = diagnostic.providerCode !== undefined && redact(diagnostic.providerCode) === diagnostic.providerCode
    ? diagnostic.providerCode
    : undefined;
  const safeSummary = diagnostic.summary !== undefined
    ? boundDiagnosticSummary(redact(diagnostic.summary))
    : undefined;
  const safeAddresses = diagnostic.addresses
    ? diagnostic.addresses.filter((entry) => redact(entry.address) === entry.address)
    : undefined;
  return failureDiagnostic({
    category: diagnostic.category,
    provider: diagnostic.provider,
    operation: diagnostic.operation,
    ...(diagnostic.stage ? { stage: diagnostic.stage } : {}),
    ...(diagnostic.httpStatus !== undefined ? { httpStatus: diagnostic.httpStatus } : {}),
    ...(safeProviderCode ? { providerCode: safeProviderCode } : {}),
    ...(diagnostic.causeCode ? { causeCode: diagnostic.causeCode } : {}),
    ...(diagnostic.exitCode !== undefined ? { exitCode: diagnostic.exitCode } : {}),
    ...(diagnostic.interrupted ? { interrupted: diagnostic.interrupted } : {}),
    ...(diagnostic.truncated ? { truncated: diagnostic.truncated } : {}),
    ...(diagnostic.retryAfterSeconds !== undefined ? { retryAfterSeconds: diagnostic.retryAfterSeconds } : {}),
    ...(safeAddresses && safeAddresses.length > 0 ? { addresses: safeAddresses } : {}),
    ...(safeSummary ? { summary: safeSummary } : {}),
  });
}

/** True when a failure diagnostic indicates transient connectivity, throttling, timeout, or upstream 5xx. */
export function isTransientFailureDiagnostic(diagnostic: FailureDiagnostic | undefined): boolean {
  if (!diagnostic) return false;
  if (diagnostic.category === 'network' || diagnostic.category === 'timeout' || diagnostic.category === 'rate_limit') {
    return true;
  }
  return diagnostic.category === 'execution'
    && diagnostic.httpStatus !== undefined
    && diagnostic.httpStatus >= 500
    && diagnostic.httpStatus <= 599;
}

/** True when a read-only transport failure can be retried briefly without violating a provider Retry-After delay. */
export function isRetryableTransportDiagnostic(diagnostic: FailureDiagnostic | undefined): boolean {
  if (!diagnostic) return false;
  if (diagnostic.retryAfterSeconds !== undefined && diagnostic.retryAfterSeconds > 0) return false;
  return diagnostic.category === 'network' || diagnostic.category === 'timeout';
}

/** Code-only subset of a FailureDiagnostic safe for durable audit records. */
export function auditSafeDiagnostic(diagnostic: FailureDiagnostic): Record<string, unknown> {
  return {
    category: diagnostic.category,
    provider: diagnostic.provider,
    operation: diagnostic.operation,
    ...(diagnostic.stage ? { stage: diagnostic.stage } : {}),
    ...(diagnostic.httpStatus !== undefined ? { httpStatus: diagnostic.httpStatus } : {}),
    ...(diagnostic.providerCode ? { providerCode: diagnostic.providerCode } : {}),
    ...(diagnostic.causeCode ? { causeCode: diagnostic.causeCode } : {}),
    ...(diagnostic.retryAfterSeconds !== undefined ? { retryAfterSeconds: diagnostic.retryAfterSeconds } : {}),
  };
}
