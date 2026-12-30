import type {
  SendGridEmailLogEvent,
  SendGridEmailLogMessage,
  SendGridEmailLogs,
  SendGridEmailLogsInput,
  SendGridLogsErrorCategory,
  SendGridLogsValidation,
  SendGridTraceLink,
} from '@hypervibe/hypervibe/plugin';
import { SENDGRID_LOGS_SAFE_MESSAGES, redactSensitiveString } from './sendgrid-scopes.js';

export type {
  SendGridEmailLogEvent,
  SendGridEmailLogMessage,
  SendGridEmailLogs,
  SendGridEmailLogsInput,
  SendGridLogsErrorCategory,
  SendGridLogsValidation,
  SendGridTraceLink,
};

const MAX_BYTES = 1024 * 1024;
const TIMEOUT_MS = 15_000;
const DAY_MS = 24 * 60 * 60 * 1000;

const ALLOWED_INPUT_KEYS = new Set(['messageId', 'recipient', 'since', 'until', 'errorsOnly', 'limit']);
const ALLOWED_STATUSES = new Set(['processed', 'delivered', 'deferred', 'dropped', 'bounced', 'blocked'] as const);
const ALLOWED_EVENTS = new Set([
  'received', 'processed', 'delivered', 'deferred', 'bounce', 'dropped', 'cancel_drop',
  'open', 'click', 'spamreport', 'unsubscribe', 'group_unsubscribe', 'group_resubscribe',
] as const);
const ALLOWED_BOUNCE_CLASSIFICATIONS = new Set([
  'Content', 'Frequency or Volume Too High', 'Invalid Address',
  'Mailbox Unavailable', 'Reputation', 'Technical', 'Unclassified',
] as const);

const MESSAGE_ID_REGEX = /^[A-Za-z0-9_.=-]+$/;
const ISO_OFFSET_DATETIME_REGEX = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):(\d{2}))$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SMTP_STATUS_REGEX = /^(?:[245]\.(?:0|[1-9][0-9]{0,2})\.(?:0|[1-9][0-9]{0,2})|[1-5][0-9][0-9])$/;

function isValidMessageId(value: unknown): value is string {
  return (
    typeof value === 'string'
    && value.length >= 1
    && value.length <= 512
    && MESSAGE_ID_REGEX.test(value)
    && value !== '.'
    && value !== '..'
    && redactSensitiveString(value) === value
  );
}

function isIsoDatetimeWithOffset(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = ISO_OFFSET_DATETIME_REGEX.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return false;
  }
  if (match[7] !== undefined) {
    const offsetHour = Number(match[8]);
    const offsetMinute = Number(match[9]);
    if (offsetHour > 23 || offsetMinute > 59) return false;
  }
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day
  ) {
    return false;
  }
  return Number.isFinite(Date.parse(value));
}

function isValidRecipient(value: unknown): value is string {
  return (
    typeof value === 'string'
    && value.length <= 254
    && !/['"\\\s]/.test(value)
    && EMAIL_REGEX.test(value)
  );
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/** Fixed messages only: upstream errors can echo recipients, credentials and email contents. */
export class SendGridLogsError extends Error {
  constructor(
    readonly category: SendGridLogsErrorCategory,
    readonly status?: number,
    readonly validation?: SendGridLogsValidation
  ) {
    super(SENDGRID_LOGS_SAFE_MESSAGES[category]);
    this.name = 'SendGridLogsError';
  }
}

function schemaError(stage: SendGridLogsValidation['stage'], fields: string[]): never {
  throw new SendGridLogsError('invalid_response', undefined, { stage, reason: 'schema', fields });
}

interface ParsedMessage {
  sg_message_id: string;
  status?: 'processed' | 'delivered' | 'deferred' | 'dropped' | 'bounced' | 'blocked';
  sg_message_id_created_at?: string;
  to_email?: string;
}

interface ParsedEvent {
  event?: string;
  timestamp?: number;
  sg_message_id?: string;
  status?: string;
  bounce_classification?: string;
}

function parseMessage(value: unknown): ParsedMessage {
  const obj = asObject(value);
  if (!obj) schemaError('message', ['response']);
  const bad: string[] = [];
  if (!isValidMessageId(obj.sg_message_id)) bad.push('sg_message_id');
  if (obj.status !== undefined && (typeof obj.status !== 'string' || !ALLOWED_STATUSES.has(obj.status as ParsedMessage['status'] & string))) {
    bad.push('status');
  }
  if (obj.sg_message_id_created_at !== undefined && !isIsoDatetimeWithOffset(obj.sg_message_id_created_at)) {
    bad.push('sg_message_id_created_at');
  }
  if (obj.to_email !== undefined && typeof obj.to_email !== 'string') {
    bad.push('to_email');
  }
  if (bad.length > 0) schemaError('message', bad.slice(0, 5));
  return {
    sg_message_id: obj.sg_message_id as string,
    ...(obj.status !== undefined ? { status: obj.status as ParsedMessage['status'] } : {}),
    ...(obj.sg_message_id_created_at !== undefined ? { sg_message_id_created_at: obj.sg_message_id_created_at as string } : {}),
    ...(obj.to_email !== undefined ? { to_email: obj.to_email as string } : {}),
  };
}

function parseEvents(value: unknown): ParsedEvent[] | undefined {
  const obj = asObject(value);
  if (!obj) schemaError('events', ['response']);
  if (obj.events === undefined) return undefined;
  if (!Array.isArray(obj.events) || obj.events.length > 100) schemaError('events', ['events']);
  const bad = new Set<string>();
  const parsed: ParsedEvent[] = [];
  for (const raw of obj.events) {
    const ev = asObject(raw);
    if (!ev) {
      bad.add('events.*');
      continue;
    }
    if (ev.event !== undefined && (typeof ev.event !== 'string' || !ALLOWED_EVENTS.has(ev.event as never))) {
      bad.add('events.*.event');
    }
    if (ev.timestamp !== undefined && (typeof ev.timestamp !== 'number' || !Number.isInteger(ev.timestamp) || ev.timestamp < 0 || ev.timestamp > 253402300799)) {
      bad.add('events.*.timestamp');
    }
    if (ev.sg_message_id !== undefined && !isValidMessageId(ev.sg_message_id)) {
      bad.add('events.*.sg_message_id');
    }
    if (ev.status !== undefined && (typeof ev.status !== 'string' || !SMTP_STATUS_REGEX.test(ev.status))) {
      bad.add('events.*.status');
    }
    if (ev.bounce_classification !== undefined && (typeof ev.bounce_classification !== 'string' || !ALLOWED_BOUNCE_CLASSIFICATIONS.has(ev.bounce_classification as never))) {
      bad.add('events.*.bounce_classification');
    }
    parsed.push({
      ...(ev.event !== undefined ? { event: ev.event as string } : {}),
      ...(ev.timestamp !== undefined ? { timestamp: ev.timestamp as number } : {}),
      ...(ev.sg_message_id !== undefined ? { sg_message_id: ev.sg_message_id as string } : {}),
      ...(ev.status !== undefined ? { status: ev.status as string } : {}),
      ...(ev.bounce_classification !== undefined ? { bounce_classification: ev.bounce_classification as string } : {}),
    });
  }
  if (bad.size > 0) schemaError('events', [...bad].slice(0, 5));
  return parsed;
}

function parseInput(input: SendGridEmailLogsInput): SendGridEmailLogsInput {
  const obj = asObject(input);
  if (!obj) throw new SendGridLogsError('invalid_input');
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_INPUT_KEYS.has(key)) throw new SendGridLogsError('invalid_input');
  }
  if (obj.messageId !== undefined && !isValidMessageId(obj.messageId)) throw new SendGridLogsError('invalid_input');
  if (obj.recipient !== undefined && !isValidRecipient(obj.recipient)) throw new SendGridLogsError('invalid_input');
  if (obj.since !== undefined && !isIsoDatetimeWithOffset(obj.since)) throw new SendGridLogsError('invalid_input');
  if (obj.until !== undefined && !isIsoDatetimeWithOffset(obj.until)) throw new SendGridLogsError('invalid_input');
  if (obj.errorsOnly !== undefined && typeof obj.errorsOnly !== 'boolean') throw new SendGridLogsError('invalid_input');
  if (obj.limit !== undefined && (typeof obj.limit !== 'number' || !Number.isInteger(obj.limit) || obj.limit < 1 || obj.limit > 500)) {
    throw new SendGridLogsError('invalid_input');
  }
  return obj as SendGridEmailLogsInput;
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const aborted = () => reject(new SendGridLogsError('budget_exhausted'));
    if (signal.aborted) return aborted();
    signal.addEventListener('abort', aborted, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
  });
}

async function requestLogs(apiKey: string, endpoint: string, body?: Record<string, unknown>): Promise<unknown> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await abortable(fetch(`https://api.sendgrid.com/v3${endpoint}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: 'error',
      signal: controller.signal,
    }), controller.signal);
    reader = response.body?.getReader();
    if (!response.ok) {
      const category = response.status === 401 || response.status === 403 ? 'access_denied'
        : response.status === 404 && !body ? 'not_found'
          : response.status === 429 ? 'rate_limited' : 'unavailable';
      throw new SendGridLogsError(category, response.status);
    }
    if (response.status !== 200 || !reader) throw new SendGridLogsError('invalid_response', undefined, { stage: 'response', reason: 'schema', fields: [] });
    if (Number(response.headers.get('content-length')) > MAX_BYTES) throw new SendGridLogsError('budget_exhausted');
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    while (true) {
      const chunk = await abortable(reader.read(), controller.signal);
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > MAX_BYTES) throw new SendGridLogsError('budget_exhausted');
      chunks.push(chunk.value);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown; }
    catch { throw new SendGridLogsError('invalid_response', undefined, { stage: 'response', reason: 'json', fields: [] }); }
  } catch (error) {
    if (error instanceof SendGridLogsError) throw error;
    throw new SendGridLogsError(controller.signal.aborted ? 'budget_exhausted' : 'unavailable');
  } finally {
    clearTimeout(timeout);
    void reader?.cancel().catch(() => undefined);
  }
}

const TRACE_FIELDS = ['hv_reference', 'hv_receipt_nonce', 'hv_project', 'hv_environment'] as const;

function parseTraceArgs(value: unknown, partial = false): Record<typeof TRACE_FIELDS[number], string | undefined> | null {
  const obj = asObject(value);
  if (!obj) return null;
  const out = {} as Record<typeof TRACE_FIELDS[number], string | undefined>;
  for (const key of TRACE_FIELDS) {
    const entry = obj[key];
    if (entry === undefined) {
      if (!partial) return null;
      out[key] = undefined;
    } else if (typeof entry === 'string') {
      out[key] = entry;
    } else {
      return null;
    }
  }
  return out;
}

/** Return only a linked event and its provider timestamp. The lookup cannot search account history. */
export async function readSendGridTraceReceipt(apiKey: string, link: SendGridTraceLink) {
  if (!isValidMessageId(link.messageId) || link.messageId.includes(apiKey)) return;
  const raw = await requestLogs(apiKey, `/logs/${encodeURIComponent(link.messageId)}`);
  const obj = asObject(raw);
  if (!obj) return;
  let message: ParsedMessage;
  let events: ParsedEvent[] | undefined;
  try {
    message = parseMessage(obj);
    events = parseEvents(obj);
  } catch {
    return;
  }
  const customArgs = parseTraceArgs(obj.custom_args, false);
  if (!customArgs || !events || !Array.isArray(obj.events)) return;
  const expected = {
    hv_reference: link.reference,
    hv_receipt_nonce: link.nonce,
    hv_project: link.project,
    hv_environment: link.environment,
  };
  if (message.sg_message_id !== link.messageId || events.length === 100 || TRACE_FIELDS.some((key) => customArgs[key] !== expected[key])) {
    return;
  }
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]!;
    if (ev.sg_message_id !== undefined && ev.sg_message_id !== message.sg_message_id) return;
    const rawEv = asObject(obj.events[i]);
    if (rawEv?.custom_args !== undefined) {
      const evArgs = parseTraceArgs(rawEv.custom_args, true);
      if (!evArgs) return;
      if (TRACE_FIELDS.some((key) => evArgs[key] !== undefined && evArgs[key] !== expected[key])) return;
    }
  }
  const delivered = events.filter((e) => e.event === 'delivered');
  const failed = events.filter((e) => e.event === 'bounce' || e.event === 'dropped' || e.event === 'cancel_drop');
  if (delivered.length && failed.length) return;
  let stage: 'delivered' | 'delivery-failed' | 'provider-accepted';
  let candidates: ParsedEvent[];
  if (message.status === 'delivered' && delivered.length) { stage = 'delivered'; candidates = delivered; }
  else if ((message.status === 'dropped' || message.status === 'bounced') && failed.length) { stage = 'delivery-failed'; candidates = failed; }
  else if (message.status === 'processed' && !delivered.length && !failed.length) {
    stage = 'provider-accepted';
    candidates = events.filter((e) => e.event === 'processed');
  } else return;
  if (!candidates.length || candidates.some((e) => e.sg_message_id !== message.sg_message_id || e.timestamp === undefined)) return;
  return {
    provider: 'sendgrid' as const,
    stage,
    at: new Date(Math.max(...candidates.map((e) => e.timestamp!)) * 1000).toISOString(),
  };
}

/** Email Logs is a read API even though the search endpoint uses POST. No legacy paid API fallback. */
export async function readSendGridEmailLogs(apiKey: string, input: SendGridEmailLogsInput): Promise<SendGridEmailLogs> {
  const options = parseInput(input);
  const limit = options.limit ?? 50;
  const now = Date.now();
  if (options.messageId && (options.recipient !== undefined || options.since !== undefined || options.until !== undefined || options.errorsOnly !== undefined)) {
    throw new SendGridLogsError('invalid_input');
  }
  const until = options.until ? Date.parse(options.until) : now;
  const since = options.since ? Date.parse(options.since) : until - DAY_MS;
  if (!options.messageId && (since >= until || since < now - 30 * DAY_MS || until > now)) throw new SendGridLogsError('invalid_input');
  const window = options.messageId ? null : { since: new Date(since).toISOString(), until: new Date(until).toISOString(), field: 'message-created-at' as const };
  const conditions = window ? [
    `sg_message_id_created_at >= TIMESTAMP "${window.since}"`,
    `sg_message_id_created_at <= TIMESTAMP "${window.until}"`,
    ...(options.errorsOnly ? ["status IN ('deferred', 'dropped', 'bounced', 'blocked')"] : []),
    ...(options.recipient ? [`to_email = '${options.recipient}'`] : []),
  ] : [];
  const data = await requestLogs(apiKey, options.messageId ? `/logs/${encodeURIComponent(options.messageId)}` : '/logs',
    options.messageId ? undefined : { query: conditions.join(' AND '), limit });
  try {
    let rows: unknown[];
    if (options.messageId) {
      rows = [data];
    } else {
      const container = asObject(data);
      if (!container || !Array.isArray(container.messages) || container.messages.length > 1000) {
        schemaError('search-results', ['messages']);
      }
      rows = container.messages;
    }
    const messages = rows.slice(0, limit).map((row): SendGridEmailLogMessage => {
      const message = parseMessage(row);
      if (message.sg_message_id.includes(apiKey)) throw new SendGridLogsError('invalid_response', undefined, { stage: 'message', reason: 'unsafe_identity', fields: ['sg_message_id'] });
      if (options.messageId && message.sg_message_id !== options.messageId) throw new SendGridLogsError('invalid_response', undefined, { stage: 'message', reason: 'identity_mismatch', fields: ['sg_message_id'] });
      if (options.recipient && message.to_email !== undefined && message.to_email !== options.recipient) throw new SendGridLogsError('invalid_response', undefined, { stage: 'message', reason: 'filter_mismatch', fields: ['to_email'] });
      if (options.errorsOnly && !['deferred', 'dropped', 'bounced', 'blocked'].includes(message.status ?? '')) throw new SendGridLogsError('invalid_response', undefined, { stage: 'message', reason: 'filter_mismatch', fields: ['status'] });
      const createdAt = message.sg_message_id_created_at ? new Date(message.sg_message_id_created_at).toISOString() : null;
      if (window && createdAt && (Date.parse(createdAt) < since || Date.parse(createdAt) > until)) throw new SendGridLogsError('invalid_response', undefined, { stage: 'message', reason: 'filter_mismatch', fields: ['sg_message_id_created_at'] });
      const result: SendGridEmailLogMessage = { messageId: message.sg_message_id, status: message.status ?? 'unknown', createdAt };
      if (options.messageId) {
        const events = parseEvents(row);
        result.eventsCoverage = events === undefined ? 'unknown' : events.length >= Math.min(limit, 100) ? 'limited' : 'returned';
        result.events = events?.slice(0, limit).map((event) => {
          if (event.sg_message_id && event.sg_message_id !== message.sg_message_id) throw new SendGridLogsError('invalid_response', undefined, { stage: 'events', reason: 'identity_mismatch', fields: ['events.*.sg_message_id'] });
          return {
            event: event.event ?? 'unknown',
            occurredAt: event.timestamp === undefined ? null : new Date(event.timestamp * 1000).toISOString(),
            ...(event.status ? { smtpStatus: event.status } : {}),
            ...(event.bounce_classification ? { bounceClassification: event.bounce_classification } : {}),
          };
        });
      }
      return result;
    });
    return {
      observedAt: new Date().toISOString(),
      window,
      recipientFiltered: options.recipient !== undefined,
      errorsOnly: options.errorsOnly ?? false,
      messages,
      truncated: options.messageId ? messages[0]?.eventsCoverage === 'limited' : rows.length >= limit,
    };
  } catch (error) {
    if (error instanceof SendGridLogsError) throw error;
    throw new SendGridLogsError('invalid_response', undefined, { stage: 'response', reason: 'schema', fields: [] });
  }
}
