import { z } from 'zod';
import { providerRegistry } from '../../../domain/registry/provider.registry.js';
import { localConnectionRoleInputs } from '../../../domain/services/connection-roles.js';
import { redactExactValues } from '../../../utils/redact-exact-values.js';

const TESTMAIL_JSON_API_URL = 'https://api.testmail.app/api/json';
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TEXT_LENGTH = 4_000;
const MAX_LINKS = 25;
const MAX_LIMIT = 50;

export const TESTMAIL_NAMESPACE_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const TESTMAIL_TAG_PATTERN = /^[a-zA-Z0-9._+-]{1,64}$/;

export function normalizeTestmailNamespace(value: string | null | undefined): string | undefined {
  const normalized = value?.trim().toLowerCase();
  return normalized && TESTMAIL_NAMESPACE_PATTERN.test(normalized) ? normalized : undefined;
}

export function testmailAddress(namespace: string, tag: string): string {
  return `${namespace}.${tag}@inbox.testmail.app`;
}

export function testmailAddressPattern(namespace: string): string {
  return `${namespace}.<tag>@inbox.testmail.app`;
}

export const TestmailCredentialsSchema = z.object({
  apiKey: z.string().trim().min(1).describe('Testmail.app API key from https://testmail.app/console'),
  namespace: z.string().trim().toLowerCase().regex(
    TESTMAIL_NAMESPACE_PATTERN,
    'Testmail namespace must be 1-32 lowercase letters, digits, or dashes'
  ).optional().describe('Testmail.app namespace (for example "abc12"); optional when supplied as connection scope.'),
});

export type TestmailCredentials = z.infer<typeof TestmailCredentialsSchema>;

const testmailAttachmentSchema = z.object({
  filename: z.string().optional(),
  contentType: z.string().optional(),
  size: z.number().optional(),
}).passthrough();

const testmailEmailSchema = z.object({
  id: z.string().optional(),
  timestamp: z.number().optional(),
  subject: z.string().nullable().optional(),
  from: z.string().nullable().optional(),
  to: z.string().nullable().optional(),
  tag: z.string().nullable().optional(),
  text: z.string().nullable().optional(),
  html: z.string().nullable().optional(),
  attachments: z.array(testmailAttachmentSchema).optional(),
}).passthrough();

const testmailSuccessResponseSchema = z.object({
  result: z.literal('success'),
  message: z.string().nullable().optional(),
  count: z.number().int().nonnegative(),
  emails: z.array(testmailEmailSchema),
}).passthrough();

const testmailFailResponseSchema = z.object({
  result: z.literal('fail'),
  message: z.string().nullable().optional(),
}).passthrough();

const testmailResponseSchema = z.discriminatedUnion('result', [
  testmailSuccessResponseSchema,
  testmailFailResponseSchema,
]);

export interface TestmailReadOptions {
  namespace?: string;
  tag?: string;
  sinceMs?: number;
  limit?: number;
  waitSeconds?: number;
}

export interface TestmailMessageSummary {
  id: string;
  receivedAt: string | null;
  from: string;
  to: string;
  tag: string | null;
  subject: string;
  text: string;
  textTruncated: boolean;
  links: string[];
  attachments: Array<{ filename: string; contentType?: string; size?: number }>;
}

export interface TestmailReadResult {
  namespace: string;
  addressPattern: string;
  testAddress?: string;
  count: number;
  messages: TestmailMessageSummary[];
}

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: '\'',
  equals: '=',
};

function decodeHtmlEntities(value: string): string {
  return value.replace(/&(?:#x([0-9a-f]+)|#([0-9]+)|([a-z]+));/gi, (match, hex?: string, dec?: string, named?: string) => {
    if (hex) {
      const codePoint = Number.parseInt(hex, 16);
      return Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : match;
    }
    if (dec) {
      const codePoint = Number.parseInt(dec, 10);
      return Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : match;
    }
    if (named) {
      return NAMED_HTML_ENTITIES[named.toLowerCase()] ?? match;
    }
    return match;
  });
}

function cleanUrl(raw: string, stripTrailingPunctuation: boolean): string | null {
  const decoded = decodeHtmlEntities(raw).trim();
  const candidate = stripTrailingPunctuation ? decoded.replace(/[.,;!?)\]>'"]+$/g, '') : decoded;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/** Extract deduplicated HTTP(S) links from HTML hrefs and plain text for verification-link inspection. */
export function extractEmailLinks(text?: string | null, html?: string | null): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string, stripTrailingPunctuation: boolean) => {
    if (found.length >= MAX_LINKS) return;
    const cleaned = cleanUrl(candidate, stripTrailingPunctuation);
    if (!cleaned || seen.has(cleaned)) return;
    seen.add(cleaned);
    found.push(cleaned);
  };

  if (html) {
    for (const match of html.matchAll(/href\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'<>`]+))/gi)) {
      if (match[1] !== undefined) add(match[1], false);
      else if (match[2] !== undefined) add(match[2], false);
      else if (match[3] !== undefined) add(match[3], true);
    }
  }
  if (text) {
    for (const match of text.matchAll(/https?:\/\/[^\s<>"']+/gi)) {
      add(match[0], true);
    }
  }
  return found;
}

function extractTagFromRecipient(to: string, namespace: string): string | null {
  const lower = to.toLowerCase();
  const prefix = `${namespace.toLowerCase()}.`;
  const match = lower.match(new RegExp(`${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([a-z0-9._+-]+)@inbox\\.testmail\\.app`));
  return match?.[1] ?? null;
}

export class TestmailApiError extends Error {
  constructor(
    message: string,
    readonly category: 'auth' | 'validation' | 'http' | 'timeout' | 'network' | 'invalid_response',
    readonly status?: number
  ) {
    super(message);
    this.name = 'TestmailApiError';
  }
}

export class TestmailAdapter {
  private credentials: TestmailCredentials | null = null;
  private readonly fetchImpl: typeof fetch;

  constructor(fetchImpl: typeof fetch = fetch) {
    this.fetchImpl = fetchImpl;
  }

  connect(credentials: TestmailCredentials): void {
    this.credentials = TestmailCredentialsSchema.parse(credentials);
  }

  private resolveNamespace(scope?: string): { namespace?: string; conflictError?: string } {
    const rawScope = scope?.trim();
    const scoped = rawScope ? normalizeTestmailNamespace(rawScope) : undefined;
    if (rawScope && !scoped) {
      return {
        conflictError: 'Testmail scope must be a valid namespace (1-32 lowercase letters, digits, or dashes).',
      };
    }
    const configured = normalizeTestmailNamespace(this.credentials?.namespace);
    if (scoped && configured && scoped !== configured) {
      return {
        conflictError: `Testmail credentials.namespace ("${configured}") does not match connection scope ("${scoped}"). Use the same namespace or omit one.`,
      };
    }
    return { namespace: scoped ?? configured };
  }

  private redact<T>(value: T): T {
    return this.credentials ? redactExactValues(value, [this.credentials.apiKey]) : value;
  }

  private async queryJson(params: {
    namespace: string;
    tag?: string;
    sinceMs?: number;
    limit: number;
    waitSeconds?: number;
  }): Promise<z.infer<typeof testmailSuccessResponseSchema>> {
    if (!this.credentials) throw new TestmailApiError('Testmail adapter is not connected.', 'auth');
    const url = new URL(TESTMAIL_JSON_API_URL);
    url.searchParams.set('apikey', this.credentials.apiKey);
    url.searchParams.set('namespace', params.namespace);
    url.searchParams.set('limit', String(params.limit));
    if (params.tag) url.searchParams.set('tag', params.tag);
    if (params.sinceMs !== undefined) url.searchParams.set('timestamp_from', String(Math.trunc(params.sinceMs)));
    const waitSeconds = params.waitSeconds ? Math.min(45, Math.max(0, Math.trunc(params.waitSeconds))) : 0;
    if (waitSeconds > 0) url.searchParams.set('livequery', 'true');

    const timeoutMs = waitSeconds > 0 ? (waitSeconds + 5) * 1000 : DEFAULT_TIMEOUT_MS;
    let response: Response;
    try {
      response = await this.fetchImpl(url.toString(), {
        method: 'GET',
        headers: { Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new TestmailApiError(
          waitSeconds > 0
            ? `Testmail livequery timed out after ${waitSeconds}s.`
            : 'Testmail API request timed out.',
          'timeout'
        );
      }
      const message = error instanceof Error ? this.redact(error.message) : 'network error';
      throw new TestmailApiError(`Failed to reach Testmail API: ${message}`, 'network');
    }

    if (response.status === 401 || response.status === 403) {
      throw new TestmailApiError('Testmail rejected the API key or namespace.', 'auth', response.status);
    }
    if (!response.ok) {
      throw new TestmailApiError(`Testmail API returned HTTP ${response.status}.`, 'http', response.status);
    }

    let raw: unknown;
    try {
      raw = await response.json();
    } catch {
      throw new TestmailApiError('Testmail API returned invalid JSON.', 'invalid_response', response.status);
    }
    const parsed = testmailResponseSchema.safeParse(raw);
    if (!parsed.success) {
      throw new TestmailApiError('Testmail API returned an unexpected or incomplete response shape.', 'invalid_response', response.status);
    }
    if (parsed.data.result === 'fail') {
      const detail = this.redact(parsed.data.message?.trim() || 'Testmail rejected the request.');
      const category = /auth|key|namespace|permission|unauthoriz/i.test(detail) ? 'auth' : 'validation';
      throw new TestmailApiError(detail, category, response.status);
    }
    if (parsed.data.count > 0 && params.limit > 0 && parsed.data.emails.length === 0) {
      throw new TestmailApiError(
        `Testmail API reported count=${parsed.data.count} but returned no email entries.`,
        'invalid_response',
        response.status
      );
    }
    return parsed.data;
  }

  async verify(scope?: string): Promise<{ success: boolean; error?: string; details?: Record<string, unknown> }> {
    const { namespace, conflictError } = this.resolveNamespace(scope);
    if (conflictError) {
      return { success: false, error: conflictError };
    }
    if (!namespace) {
      return {
        success: false,
        error: 'Testmail verification requires a valid namespace (lowercase letters, digits, or dashes) in credentials.namespace or connection scope.',
      };
    }
    try {
      const payload = await this.queryJson({ namespace, limit: 1 });
      return this.redact({
        success: true,
        details: {
          namespace,
          addressPattern: testmailAddressPattern(namespace),
          messageCount: payload.count,
        },
      });
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? this.redact(error.message) : 'Testmail verification failed.',
      };
    }
  }

  async readEmails(options: TestmailReadOptions = {}): Promise<TestmailReadResult> {
    const { namespace, conflictError } = this.resolveNamespace(options.namespace);
    if (conflictError) {
      throw new TestmailApiError(conflictError, 'validation');
    }
    if (!namespace) {
      throw new TestmailApiError('Testmail namespace is required to read test emails.', 'validation');
    }
    let tag: string | undefined;
    if (options.tag !== undefined) {
      tag = options.tag.trim();
      if (!tag || !TESTMAIL_TAG_PATTERN.test(tag)) {
        throw new TestmailApiError('Testmail tag must be 1-64 characters containing only letters, digits, dots, underscores, pluses, and dashes.', 'validation');
      }
    }
    const limit = Math.min(MAX_LIMIT, Math.max(1, options.limit ?? 10));
    const baseQuery = {
      namespace,
      ...(tag ? { tag } : {}),
      ...(options.sinceMs !== undefined ? { sinceMs: options.sinceMs } : {}),
      limit,
    };

    let payload: z.infer<typeof testmailSuccessResponseSchema>;
    try {
      payload = await this.queryJson({
        ...baseQuery,
        ...(options.waitSeconds ? { waitSeconds: options.waitSeconds } : {}),
      });
    } catch (error) {
      // If livequery timed out, confirm provider reachability with a bounded non-live read
      // so transport failures are never misreported as an empty inbox.
      if (error instanceof TestmailApiError && error.category === 'timeout' && options.waitSeconds && options.waitSeconds > 0) {
        payload = await this.queryJson(baseQuery);
      } else {
        throw error;
      }
    }

    const emails = payload.emails.slice(0, limit);
    const messages: TestmailMessageSummary[] = emails.map((email, index) => {
      const rawText = (email.text ?? '').trim();
      const textTruncated = rawText.length > MAX_TEXT_LENGTH;
      const text = textTruncated ? rawText.slice(0, MAX_TEXT_LENGTH) : rawText;
      const to = email.to ?? '';
      return {
        id: email.id ?? `msg-${index + 1}`,
        receivedAt: typeof email.timestamp === 'number' && Number.isFinite(email.timestamp)
          ? new Date(email.timestamp).toISOString()
          : null,
        from: email.from ?? '',
        to,
        tag: email.tag?.trim() || extractTagFromRecipient(to, namespace),
        subject: email.subject ?? '',
        text,
        textTruncated,
        links: extractEmailLinks(email.text, email.html),
        attachments: (email.attachments ?? []).map((att) => ({
          filename: att.filename ?? 'attachment',
          ...(att.contentType ? { contentType: att.contentType } : {}),
          ...(typeof att.size === 'number' ? { size: att.size } : {}),
        })),
      };
    });

    return this.redact({
      namespace,
      addressPattern: testmailAddressPattern(namespace),
      ...(tag ? { testAddress: testmailAddress(namespace, tag) } : {}),
      count: payload.count,
      messages,
    });
  }
}

providerRegistry.register({
  metadata: {
    name: 'testmail',
    displayName: 'Testmail.app',
    category: 'email',
    credentialsSchema: TestmailCredentialsSchema,
    maturity: {
      integration: {
        testInbox: {
          access: 'read',
          status: 'live-unverified',
          summary: 'Non-production test email verification via Testmail.app JSON API (free tier: 100 emails/mo, unlimited {namespace}.{tag}@inbox.testmail.app addresses, zero DNS changes).',
        },
      },
    },
    credentials: {
      defaultScalarKey: 'apiKey',
      localEnvInputs: localConnectionRoleInputs('testmail'),
    },
  },
  factory: (credentials) => {
    const adapter = new TestmailAdapter();
    adapter.connect(TestmailCredentialsSchema.parse(credentials));
    return adapter;
  },
});
