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

const testmailResponseSchema = z.object({
  result: z.enum(['success', 'fail']),
  message: z.string().nullable().optional(),
  count: z.number().int().nonnegative().optional(),
  emails: z.array(testmailEmailSchema).optional(),
}).passthrough();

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

function decodeBasicHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/gi, '&')
    .replace(/&#38;/gi, '&')
    .replace(/&#x26;/gi, '&');
}

function cleanUrl(raw: string): string | null {
  const trimmed = decodeBasicHtmlEntities(raw).trim().replace(/[.,;!?)\]>'"]+$/g, '');
  try {
    const parsed = new URL(trimmed);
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
  const add = (candidate: string) => {
    if (found.length >= MAX_LINKS) return;
    const cleaned = cleanUrl(candidate);
    if (!cleaned || seen.has(cleaned)) return;
    seen.add(cleaned);
    found.push(cleaned);
  };

  if (html) {
    for (const match of html.matchAll(/href\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'<>`]+))/gi)) {
      const candidate = match[1] ?? match[2] ?? match[3];
      if (candidate) add(candidate);
    }
  }
  if (text) {
    for (const match of text.matchAll(/https?:\/\/[^\s<>"']+/gi)) {
      add(match[0]);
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

  private resolveNamespace(override?: string): string | undefined {
    return normalizeTestmailNamespace(override) ?? normalizeTestmailNamespace(this.credentials?.namespace);
  }

  private redact(text: string): string {
    return this.credentials ? redactExactValues(text, [this.credentials.apiKey]) : text;
  }

  private async queryJson(params: {
    namespace: string;
    tag?: string;
    sinceMs?: number;
    limit: number;
    waitSeconds?: number;
  }): Promise<z.infer<typeof testmailResponseSchema>> {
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
            ? `No matching test email arrived within ${waitSeconds}s.`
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
      throw new TestmailApiError('Testmail API returned an unexpected response shape.', 'invalid_response', response.status);
    }
    if (parsed.data.result === 'fail') {
      const detail = this.redact(parsed.data.message?.trim() || 'Testmail rejected the request.');
      const category = /auth|key|namespace|permission|unauthoriz/i.test(detail) ? 'auth' : 'validation';
      throw new TestmailApiError(detail, category, response.status);
    }
    return parsed.data;
  }

  async verify(scope?: string): Promise<{ success: boolean; error?: string; details?: Record<string, unknown> }> {
    const namespace = this.resolveNamespace(scope);
    if (!namespace) {
      return {
        success: false,
        error: 'Testmail verification requires a valid namespace (lowercase letters, digits, or dashes) in credentials.namespace or connection scope.',
      };
    }
    try {
      const payload = await this.queryJson({ namespace, limit: 1 });
      return {
        success: true,
        details: {
          namespace,
          addressPattern: testmailAddressPattern(namespace),
          messageCount: payload.count ?? payload.emails?.length ?? 0,
        },
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? this.redact(error.message) : 'Testmail verification failed.',
      };
    }
  }

  async readEmails(options: TestmailReadOptions = {}): Promise<TestmailReadResult> {
    const namespace = this.resolveNamespace(options.namespace);
    if (!namespace) {
      throw new TestmailApiError('Testmail namespace is required to read test emails.', 'validation');
    }
    const tag = options.tag?.trim() || undefined;
    if (tag && !TESTMAIL_TAG_PATTERN.test(tag)) {
      throw new TestmailApiError('Testmail tag may contain only letters, digits, dots, underscores, pluses, and dashes (max 64 chars).', 'validation');
    }
    const limit = Math.min(MAX_LIMIT, Math.max(1, options.limit ?? 10));
    let payload: z.infer<typeof testmailResponseSchema>;
    try {
      payload = await this.queryJson({
        namespace,
        ...(tag ? { tag } : {}),
        ...(options.sinceMs !== undefined ? { sinceMs: options.sinceMs } : {}),
        limit,
        ...(options.waitSeconds ? { waitSeconds: options.waitSeconds } : {}),
      });
    } catch (error) {
      // A livequery timeout simply means no matching email arrived during waitSeconds.
      if (error instanceof TestmailApiError && error.category === 'timeout' && options.waitSeconds && options.waitSeconds > 0) {
        return {
          namespace,
          addressPattern: testmailAddressPattern(namespace),
          ...(tag ? { testAddress: testmailAddress(namespace, tag) } : {}),
          count: 0,
          messages: [],
        };
      }
      throw error;
    }

    const emails = (payload.emails ?? []).slice(0, limit);
    const messages: TestmailMessageSummary[] = emails.map((email, index) => {
      const rawText = this.redact((email.text ?? '').trim());
      const textTruncated = rawText.length > MAX_TEXT_LENGTH;
      const text = textTruncated ? rawText.slice(0, MAX_TEXT_LENGTH) : rawText;
      const to = this.redact(email.to ?? '');
      const links = extractEmailLinks(email.text, email.html).map((link) => this.redact(link));
      return {
        id: email.id ?? `msg-${index + 1}`,
        receivedAt: typeof email.timestamp === 'number' && Number.isFinite(email.timestamp)
          ? new Date(email.timestamp).toISOString()
          : null,
        from: this.redact(email.from ?? ''),
        to,
        tag: email.tag?.trim() || extractTagFromRecipient(to, namespace),
        subject: this.redact(email.subject ?? ''),
        text,
        textTruncated,
        links,
        attachments: (email.attachments ?? []).map((att) => ({
          filename: att.filename ?? 'attachment',
          ...(att.contentType ? { contentType: att.contentType } : {}),
          ...(typeof att.size === 'number' ? { size: att.size } : {}),
        })),
      };
    });

    return {
      namespace,
      addressPattern: testmailAddressPattern(namespace),
      ...(tag ? { testAddress: testmailAddress(namespace, tag) } : {}),
      count: payload.count ?? messages.length,
      messages,
    };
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
