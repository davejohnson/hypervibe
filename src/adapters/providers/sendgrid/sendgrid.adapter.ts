import { sendGridCapabilityEvidence } from './sendgrid-capability-evidence.js';
import { localConnectionRoleInputs } from '../../../domain/services/connection-roles.js';
import { z } from 'zod';
import { createPublicKey } from 'node:crypto';
import { providerRegistry } from '../../../domain/registry/provider.registry.js';
import { readSendGridEmailLogs, readSendGridTraceReceipt, SendGridLogsError, type SendGridEmailLogsInput, type SendGridTraceLink } from './sendgrid-email-logs.js';

const SENDGRID_API_URL = 'https://api.sendgrid.com/v3';

export interface SendGridSenderIdentityEvidence {
  status: 'verified-domain' | 'verified-sender' | 'unverified' | 'unknown';
  automaticSecurity?: boolean;
  dns?: unknown;
}

export interface SendGridDomainAuthentication {
  id: number;
  domain: string;
  subdomain: string;
  username: string;
  valid: boolean;
  default: boolean;
  legacy: boolean;
  dns: SendGridDnsRecords;
}

export interface SendGridDnsRecords {
  mail_cname?: SendGridDnsRecord;
  dkim1?: SendGridDnsRecord;
  dkim2?: SendGridDnsRecord;
  mail_server?: SendGridDnsRecord;
  subdomain_spf?: SendGridDnsRecord;
}

export interface SendGridDnsRecord {
  host: string;
  type: string;
  data: string;
  valid: boolean;
}

export interface SendGridValidationResult {
  id: number;
  valid: boolean;
  validation_results: {
    mail_cname?: { valid: boolean; reason?: string };
    dkim1?: { valid: boolean; reason?: string };
    dkim2?: { valid: boolean; reason?: string };
  };
}

export interface SendGridEventWebhookSettings {
  id?: string;
  public_key?: string;
  enabled: boolean;
  url: string;
  group_resubscribe: boolean;
  delivered: boolean;
  group_unsubscribe: boolean;
  spam_report: boolean;
  bounce: boolean;
  deferred: boolean;
  unsubscribe: boolean;
  processed: boolean;
  open: boolean;
  click: boolean;
  dropped: boolean;
}

/** Internal provider evidence; never return public keys through a command result. */
export interface SendGridInboundParseWebhook {
  hostname: string;
  url: string;
  spam_check: boolean;
  send_raw: boolean;
  /** Omission is unknown association evidence, not confirmation of no policy. */
  security_policy?: string;
}

export interface SendGridInboundSecurityPolicy {
  id: string;
  name: string;
  publicKey: string;
  hasOAuth: boolean;
}

const sendGridPolicyId = z.string().regex(/^[a-zA-Z0-9_-]+$/);
const sendGridParseHostname = z.string().max(253).regex(/^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/);
const sendGridParseSettings = z.object({
  hostname: sendGridParseHostname,
  url: z.string().url(),
  spam_check: z.boolean(),
  send_raw: z.boolean(),
  security_policy: sendGridPolicyId.optional(),
});

function readInboundSecurityPolicy(value: unknown): SendGridInboundSecurityPolicy {
  const data = z.object({
    id: sendGridPolicyId,
    name: z.string().min(1),
    signature: z.object({ public_key: z.string().min(1).max(2048) }),
    oauth: z.object({ client_id: z.string().min(1), token_url: z.string().url(), scopes: z.array(z.string()).optional() }).optional(),
  }).parse(value);
  const publicKey = data.signature.public_key;
  const bytes = Buffer.from(publicKey, 'base64');
  if (bytes.toString('base64') !== publicKey) throw new Error();
  const key = createPublicKey({ key: bytes, format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
    || !key.export({ format: 'der', type: 'spki' }).equals(bytes)) throw new Error();
  // OAuth configuration may contain provider echoes. Only the presence bit crosses this boundary.
  return { id: data.id, name: data.name, publicKey, hasOAuth: data.oauth !== undefined };
}

export const SENDGRID_SCOPE_REQUIREMENTS = {
  mailSend: ['mail.send'],
  domainAuthentication: ['whitelabel.read', 'whitelabel.create', 'whitelabel.update'],
  senderVerification: ['user.email.read', 'user.email.create', 'user.email.update'],
  eventWebhook: ['user.webhooks.event.settings.read', 'user.webhooks.event.settings.update'],
  inboundParseRead: ['user.webhooks.parse.settings.read'],
  inboundParseUpdate: ['user.webhooks.parse.settings.read', 'user.webhooks.parse.settings.update'],
  inboundParse: [
    'user.webhooks.parse.settings.read',
    'user.webhooks.parse.settings.create',
    'user.webhooks.parse.settings.delete',
  ],
} as const;

export type SendGridScopeCapability = keyof typeof SENDGRID_SCOPE_REQUIREMENTS;

export interface SendGridPermissionAudit {
  scopes: string[];
  hasMailSend: boolean;
  canManageDomainAuthentication: boolean;
  canManageSenderVerification: boolean;
  canConfigureEventWebhook: boolean;
  canConfigureInboundParse: boolean;
  setupReady: boolean;
  missingScopes: Record<SendGridScopeCapability, string[]>;
  requiredAuthorizationPaths: Array<'domainAuthentication' | 'senderVerification'>;
  recommendation: string;
}

export interface SendGridVerifiedSender {
  id?: number | string;
  nickname?: string;
  from_email?: string;
  from_name?: string;
  reply_to?: string;
  reply_to_name?: string;
  verified?: boolean;
  locked?: boolean;
}

export interface CreateSendGridVerifiedSenderInput {
  nickname: string;
  fromEmail: string;
  replyTo: string;
  fromName?: string;
  replyToName?: string;
  address?: string;
  address2?: string;
  city?: string;
  state?: string;
  zip?: string;
  country?: string;
}

// Credentials schema for self-registration
export const SendGridCredentialsSchema = z.object({
  apiKey: z.string().min(1, 'API key is required').refine(
    (key) => key.startsWith('SG.'),
    'SendGrid API key must start with SG.'
  ),
});

export type SendGridCredentials = z.infer<typeof SendGridCredentialsSchema>;

export class SendGridApiError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = 'SendGridApiError';
  }
}

function hasSendGridScope(scopeSet: Set<string>, requiredScope: string): boolean {
  if (scopeSet.has(requiredScope) || scopeSet.has('*')) return true;

  const segments = requiredScope.split('.');
  for (let i = segments.length - 1; i >= 1; i -= 1) {
    if (scopeSet.has(`${segments.slice(0, i).join('.')}.*`)) return true;
  }

  return false;
}

export function missingSendGridScopes(scopes: string[], requiredScopes: readonly string[]): string[] {
  const scopeSet = new Set(scopes);
  return requiredScopes.filter((scope) => !hasSendGridScope(scopeSet, scope));
}

export function assessSendGridScopes(scopes: string[]): SendGridPermissionAudit {
  const missingScopes = {
    mailSend: missingSendGridScopes(scopes, SENDGRID_SCOPE_REQUIREMENTS.mailSend),
    domainAuthentication: missingSendGridScopes(scopes, SENDGRID_SCOPE_REQUIREMENTS.domainAuthentication),
    senderVerification: missingSendGridScopes(scopes, SENDGRID_SCOPE_REQUIREMENTS.senderVerification),
    eventWebhook: missingSendGridScopes(scopes, SENDGRID_SCOPE_REQUIREMENTS.eventWebhook),
    inboundParse: missingSendGridScopes(scopes, SENDGRID_SCOPE_REQUIREMENTS.inboundParse),
    inboundParseRead: missingSendGridScopes(scopes, SENDGRID_SCOPE_REQUIREMENTS.inboundParseRead),
    inboundParseUpdate: missingSendGridScopes(scopes, SENDGRID_SCOPE_REQUIREMENTS.inboundParseUpdate),
  };

  const hasMailSend = missingScopes.mailSend.length === 0;
  const canManageDomainAuthentication = missingScopes.domainAuthentication.length === 0;
  const canManageSenderVerification = missingScopes.senderVerification.length === 0;
  const canConfigureEventWebhook = missingScopes.eventWebhook.length === 0;
  const canConfigureInboundParse = missingScopes.inboundParse.length === 0;
  const setupReady = canManageDomainAuthentication || canManageSenderVerification;

  return {
    scopes,
    hasMailSend,
    canManageDomainAuthentication,
    canManageSenderVerification,
    canConfigureEventWebhook,
    canConfigureInboundParse,
    setupReady,
    missingScopes,
    requiredAuthorizationPaths: ['domainAuthentication', 'senderVerification'],
    recommendation: setupReady
      ? 'The SendGrid management key can authorize sender identities through at least one supported setup path. Supply a separate application sending key as a delegated runtime secret.'
      : 'Create a separate SendGrid management key with either Domain Authentication permissions (whitelabel.read, whitelabel.create, whitelabel.update) or Sender Identity permissions (user.email.read, user.email.create, user.email.update). Setup does not require mail.send. Keep the application sending-only key separate.',
  };
}

function missingSetupScopeSummary(permissions: SendGridPermissionAudit): string {
  const missing: Array<[string, string[]]> = [];
  if (!permissions.canManageDomainAuthentication && !permissions.canManageSenderVerification) {
    missing.push(['domainAuthentication', permissions.missingScopes.domainAuthentication]);
    missing.push(['senderVerification', permissions.missingScopes.senderVerification]);
  }

  return missing
    .filter(([, scopes]) => scopes.length > 0)
    .map(([group, scopes]) => `${group}: ${scopes.join(', ')}`)
    .join('; ');
}

export class SendGridAdapter {
  readonly name = 'sendgrid';
  private credentials: SendGridCredentials | null = null;

  connect(credentials: unknown): void {
    this.credentials = credentials as SendGridCredentials;
  }

  async readEmailLogs(input: SendGridEmailLogsInput) {
    if (!this.credentials?.apiKey) throw new SendGridLogsError('access_denied');
    return readSendGridEmailLogs(this.credentials.apiKey, input);
  }

  async readTraceReceipt(link: SendGridTraceLink) {
    if (!this.credentials?.apiKey) throw new SendGridLogsError('access_denied');
    return readSendGridTraceReceipt(this.credentials.apiKey, link);
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    endpoint: string,
    body?: Record<string, unknown>,
    expectedStatus?: number,
  ): Promise<T> {
    if (!this.credentials) {
      throw new Error('Not connected. Call connect() first.');
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.credentials.apiKey}`,
      'Content-Type': 'application/json',
    };

    const options: RequestInit = {
      method,
      headers,
      // No request waits forever on a stalled connection.
      signal: AbortSignal.timeout(60_000),
      ...(expectedStatus && { redirect: 'error' }),
    };

    if (body && (method === 'POST' || method === 'PATCH')) {
      options.body = JSON.stringify(body);
    }

    const response = await fetch(`${SENDGRID_API_URL}${endpoint}`, options);

    if (expectedStatus && response.ok && response.status !== expectedStatus) throw new Error('The expected SendGrid response was not confirmed.');
    // Handle accepted and no-content responses.
    if (response.status === 202 || response.status === 204) {
      return {} as T;
    }

    let data: unknown;
    try {
      data = await response.json();
    } catch {
      if (!response.ok) {
        throw new SendGridApiError(
          `SendGrid API error: HTTP ${response.status}`,
          response.status
        );
      }
      throw new Error(`SendGrid API returned invalid JSON for ${method} ${endpoint}.`);
    }

    if (!response.ok) {
      const errorMsg = (data as { errors?: Array<{ message: string }> }).errors
        ?.map((e) => e.message)
        .join(', ') || `HTTP ${response.status}`;
      throw new SendGridApiError(
        `SendGrid API error: ${errorMsg}`,
        response.status
      );
    }

    return data as T;
  }

  async getScopes(): Promise<string[]> {
    const result = await this.request<{ scopes: string[] }>('GET', '/scopes');
    return Array.isArray(result.scopes) ? result.scopes : [];
  }

  async verify(): Promise<{
    success: boolean;
    error?: string;
    warning?: string;
    scopes?: string[];
    permissions?: SendGridPermissionAudit;
  }> {
    try {
      const scopes = await this.getScopes();
      const permissions = assessSendGridScopes(scopes);
      if (!permissions.setupReady) {
        return {
          success: false,
          error: `SendGrid API key is valid but is missing setup permissions: ${missingSetupScopeSummary(permissions)}. ${permissions.recommendation}`,
          scopes,
          permissions,
        };
      }

      return {
        success: true,
        scopes,
        permissions,
        ...((!permissions.canConfigureEventWebhook || !permissions.canConfigureInboundParse) && {
          warning: [
            ...(!permissions.canConfigureEventWebhook
              ? [`SendGrid API key cannot configure delivery-event webhooks. Add ${SENDGRID_SCOPE_REQUIREMENTS.eventWebhook.join(', ')} for that capability.`]
              : []),
            ...(!permissions.canConfigureInboundParse
              ? [`SendGrid API key cannot configure Inbound Parse. Add ${SENDGRID_SCOPE_REQUIREMENTS.inboundParse.join(', ')} when environment.email.inbound is declared.`]
              : []),
          ].join(' '),
        }),
      };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async listDomainAuthentications(): Promise<SendGridDomainAuthentication[]> {
    // SendGrid pages this list; one response is not the whole account.
    const items: SendGridDomainAuthentication[] = [];
    const ids = new Set<unknown>();
    for (let offset = 0; offset <= 3000; offset += 100) {
      const page = await this.request<SendGridDomainAuthentication[]>('GET', `/whitelabel/domains?limit=100&offset=${offset}`);
      if (!Array.isArray(page)) {
        throw new Error('SendGrid domain-authentication observation returned an invalid list.');
      }
      for (const item of page) {
        if (ids.has(item.id)) throw new Error('SendGrid repeated a domain authentication while paging; the list is incomplete.');
        ids.add(item.id);
        items.push(item);
      }
      if (page.length < 100) return items;
    }
    throw new Error('SendGrid domain-authentication list is incomplete: it exceeded the read limit.');
  }

  async getDomainAuthentication(domainId: number): Promise<SendGridDomainAuthentication | null> {
    try {
      const result = await this.request<SendGridDomainAuthentication>(
        'GET',
        `/whitelabel/domains/${domainId}`
      );
      return result;
    } catch (error) {
      if (error instanceof SendGridApiError && error.status === 404) {
        return null;
      }
      throw error;
    }
  }

  async validateDomainAuthentication(domainId: number): Promise<SendGridValidationResult> {
    const result = await this.request<SendGridValidationResult>(
      'POST',
      `/whitelabel/domains/${domainId}/validate`
    );
    return result;
  }

  async createDomainAuthentication(
    domain: string,
    options?: { subdomain?: string; default?: boolean }
  ): Promise<SendGridDomainAuthentication> {
    const body: Record<string, unknown> = {
      domain,
      default: options?.default ?? false,
    };

    if (options?.subdomain) {
      body.subdomain = options.subdomain;
    }

    const result = await this.request<SendGridDomainAuthentication>(
      'POST',
      '/whitelabel/domains',
      body
    );
    return result;
  }

  async listVerifiedSenders(): Promise<SendGridVerifiedSender[]> {
    // SendGrid pages this list by the last seen ID; one response is not the whole account.
    const items: SendGridVerifiedSender[] = [];
    let lastSeen: number | undefined;
    for (let pageNumber = 0; pageNumber < 100; pageNumber++) {
      const result = await this.request<{ results?: SendGridVerifiedSender[] }>('GET', `/verified_senders?limit=100${lastSeen !== undefined ? `&lastSeenID=${lastSeen}` : ''}`);
      if (!Array.isArray(result.results)) {
        throw new Error('SendGrid verified-sender observation returned an invalid list.');
      }
      items.push(...result.results);
      if (result.results.length < 100) return items;
      const ids = result.results.map((sender) => Number(sender.id));
      const next = Math.max(...ids);
      if (!Number.isSafeInteger(next) || (lastSeen !== undefined && next <= lastSeen)) throw new Error('SendGrid verified-sender list is incomplete: paging did not advance.');
      lastSeen = next;
    }
    throw new Error('SendGrid verified-sender list is incomplete: it exceeded the read limit.');
  }

  /** Read-only authorization evidence for the exact account used to send mail. */
  async checkSenderIdentities(addresses: string[]): Promise<Array<'verified-domain' | 'verified-sender' | 'unverified' | 'unknown'>> {
    return (await this.inspectSenderIdentities(addresses)).map(item => item.status);
  }

  async inspectSenderIdentities(addresses: string[]): Promise<SendGridSenderIdentityEvidence[]> {
    const domains = async () => {
      const items: Array<{ domain: string; valid: boolean; automatic_security?: boolean; dns?: unknown }> = [];
      const ids = new Set<number>();
      for (let offset = 0; offset <= 3000; offset += 100) {
        const page = await this.request<unknown>('GET', `/whitelabel/domains?limit=100&offset=${offset}`);
        if (!Array.isArray(page)) throw new Error('Incomplete domain observation');
        for (const item of page) {
          if (!item || !Number.isSafeInteger(item.id) || ids.has(item.id)
            || typeof item.domain !== 'string' || typeof item.valid !== 'boolean') throw new Error('Incomplete domain observation');
          ids.add(item.id);
          items.push(item);
        }
        if (page.length < 100) return items;
      }
      throw new Error('Domain observation exceeded its read limit');
    };
    const senders = async () => {
      const items: Array<{ from_email: string; verified: boolean }> = [];
      const ids = new Set<number>();
      let lastSeen = -1;
      for (let pageNumber = 0; pageNumber < 100; pageNumber++) {
        const page = await this.request<{ results?: unknown }>('GET', `/verified_senders?limit=100${lastSeen >= 0 ? `&lastSeenID=${lastSeen}` : ''}`);
        if (!Array.isArray(page?.results)) throw new Error('Incomplete sender observation');
        for (const item of page.results) {
          if (!item || !Number.isSafeInteger(item.id) || item.id <= lastSeen || ids.has(item.id)
            || typeof item.from_email !== 'string' || typeof item.verified !== 'boolean') throw new Error('Incomplete sender observation');
          ids.add(item.id);
          items.push(item);
        }
        if (page.results.length < 100) return items;
        lastSeen = Math.max(...page.results.map(item => item.id));
      }
      throw new Error('Sender observation exceeded its read limit');
    };
    const [domainResult, senderResult] = await Promise.allSettled([domains(), senders()]);
    return addresses.map(address => {
      const normalized = address.toLowerCase();
      const domain = normalized.split('@')[1];
      const domainMatches = domainResult.status === 'fulfilled'
        ? domainResult.value.filter(item => item.domain.toLowerCase() === domain) : [];
      const senderMatches = senderResult.status === 'fulfilled'
        ? senderResult.value.filter(item => item.from_email.toLowerCase() === normalized) : [];
      if (domainMatches.length > 1 || senderMatches.length > 1) return { status: 'unknown' };
      const status = domainMatches[0]?.valid === true ? 'verified-domain'
        : senderMatches[0]?.verified === true ? 'verified-sender'
        : domainResult.status === 'fulfilled' && senderResult.status === 'fulfilled' ? 'unverified' : 'unknown';
      return { status, automaticSecurity: domainMatches[0]?.automatic_security, dns: domainMatches[0]?.dns };
    });
  }

  async createVerifiedSender(input: CreateSendGridVerifiedSenderInput): Promise<SendGridVerifiedSender> {
    const body: Record<string, unknown> = {
      nickname: input.nickname,
      from_email: input.fromEmail,
      reply_to: input.replyTo,
    };

    if (input.fromName) body.from_name = input.fromName;
    if (input.replyToName) body.reply_to_name = input.replyToName;
    if (input.address) body.address = input.address;
    if (input.address2) body.address2 = input.address2;
    if (input.city) body.city = input.city;
    if (input.state) body.state = input.state;
    if (input.zip) body.zip = input.zip;
    if (input.country) body.country = input.country;

    return this.request<SendGridVerifiedSender>('POST', '/verified_senders', body);
  }

  // Event Webhook Management

  async getEventWebhookSettings(id?: string): Promise<SendGridEventWebhookSettings> {
    return this.request<SendGridEventWebhookSettings>('GET', `/user/webhooks/event/settings${id ? '/' + encodeURIComponent(id) : ''}`);
  }

  /** Unbound legacy targets are candidates, never an implicit oldest-webhook selection. */
  async resolveEventWebhookSigning(url: string, boundId?: string): Promise<Awaited<ReturnType<SendGridAdapter['getEventWebhookSigning']>>> {
    try {
      let id = boundId;
      if (!id) {
        const response = await this.request<unknown>('GET', '/user/webhooks/event/settings/all');
        // Optional fields in the provider schema still need evidence before we can select a target.
        const list = z.object({ webhooks: z.array(z.object({ id: z.string().min(1), url: z.string().url() })) }).parse(response);
        const matches = list.webhooks.filter(item => item.url === url);
        if (matches.length !== 1) throw new Error();
        id = matches[0].id;
      }
      const result = await this.getEventWebhookSigning(id);
      if (result.url !== url) throw new Error();
      return result;
    } catch {
      throw new Error('SendGrid signing target is unavailable or ambiguous. Restore the exact endpoint or resolve duplicate delivery URLs before re-planning.');
    }
  }

  /** Exact-ID reads only. Omitted optional public_key means signing is disabled. */
  async getEventWebhookSigning(id: string): Promise<{ id: string; url: string; enabled: boolean; signing: boolean; publicKey?: string }> {
    try {
      if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error();
      const response = await this.request<unknown>('GET', `/user/webhooks/event/settings/${encodeURIComponent(id)}`);
      const data = z.object({ id: z.string().optional(), url: z.string().url(), enabled: z.boolean(), public_key: z.string().optional() }).parse(response);
      if (data.id !== undefined && data.id !== id) throw new Error();
      if (data.public_key) {
        const key = createPublicKey({ key: Buffer.from(data.public_key, 'base64'), format: 'der', type: 'spki' });
        if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error();
      }
      return { id, url: data.url, enabled: data.enabled, signing: Boolean(data.public_key), ...(data.public_key ? { publicKey: data.public_key } : {}) };
    } catch {
      throw new Error('SendGrid webhook signing observation is unavailable or invalid. Check the exact endpoint and API-key read permissions.');
    }
  }

  async setEventWebhookSigning(id: string, enabled: boolean): Promise<void> {
    try {
      if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error();
      await this.request('PATCH', `/user/webhooks/event/settings/signed/${encodeURIComponent(id)}`, { enabled });
    } catch {
      // Writes may be acknowledged ambiguously. Re-observe before any retry.
      throw new Error('SendGrid webhook signing write was not confirmed. Re-plan to observe its state; check API-key signing permissions.');
    }
  }

  async updateEventWebhookSettings(
    settings: Partial<SendGridEventWebhookSettings>,
    id?: string
  ): Promise<SendGridEventWebhookSettings> {
    return this.request<SendGridEventWebhookSettings>(
      'PATCH',
      `/user/webhooks/event/settings${id ? '/' + encodeURIComponent(id) : ''}`,
      settings as Record<string, unknown>
    );
  }

  // Inbound Parse Webhook (for receiving emails)

  async readInboundParseForCreation(hostname: string): Promise<SendGridInboundParseWebhook | null> {
    sendGridParseHostname.parse(hostname);
    try {
      const result = await this.request<unknown>('GET', `/user/webhooks/parse/settings/${encodeURIComponent(hostname)}`, undefined, 200);
      const route = sendGridParseSettings.parse(result);
      if (route.hostname.toLowerCase() !== hostname) throw new Error('The observed hostname differs from the requested hostname.');
      return route;
    } catch (error) {
      if (error instanceof SendGridApiError && error.status === 404) return null;
      throw error;
    }
  }

  async readAccountId(): Promise<number> {
    const identity = await this.request('GET', '/user/username', undefined, 200);
    return z.object({ user_id: z.number().int().positive().safe() }).parse(identity).user_id;
  }

  async retireTestInboundParseWebhook(hostname: string): Promise<void> {
    sendGridParseHostname.parse(hostname);
    await this.request('DELETE', `/user/webhooks/parse/settings/${encodeURIComponent(hostname)}`, undefined, 204);
  }

  /** Only a positive creation receipt can establish ownership of a new test route. */
  async createTestInboundParseWebhook(hostname: string, url: string): Promise<void> {
    const route = sendGridParseSettings.parse({ hostname, url, spam_check: true, send_raw: false });
    const created = sendGridParseSettings.parse(await this.request('POST', '/user/webhooks/parse/settings', route, 201));
    if (created.hostname !== hostname || created.url !== url || created.spam_check !== true || created.send_raw !== false) {
      throw new Error('SendGrid did not acknowledge creation of the reviewed route.');
    }
  }

  async getInboundParseWebhook(hostname: string): Promise<SendGridInboundParseWebhook> {
    try {
      sendGridParseHostname.parse(hostname);
      const response = await this.request<unknown>('GET', `/user/webhooks/parse/settings/${encodeURIComponent(hostname)}`);
      const data = sendGridParseSettings.parse(response);
      if (data.hostname.toLowerCase() !== hostname.toLowerCase()) throw new Error();
      return data;
    } catch {
      throw new Error('SendGrid Inbound Parse observation is unavailable or invalid. Check the exact hostname and API-key read permissions.');
    }
  }

  async getInboundParseSecurityPolicy(id: string): Promise<SendGridInboundSecurityPolicy> {
    try {
      sendGridPolicyId.parse(id);
      const response = await this.request<unknown>('GET', `/user/webhooks/security/policies/${encodeURIComponent(id)}`);
      const policy = readInboundSecurityPolicy(z.object({ policy: z.unknown() }).parse(response).policy);
      if (policy.id !== id) throw new Error();
      return policy;
    } catch {
      throw new Error('SendGrid Inbound Parse security-policy observation is unavailable or invalid. Check the exact policy and API-key read permissions.');
    }
  }

  async attachInboundParseSecurityPolicy(
    hostname: string,
    policyId: string,
    current: Pick<SendGridInboundParseWebhook, 'url' | 'spam_check' | 'send_raw'>,
  ): Promise<void> {
    try {
      sendGridParseHostname.parse(hostname);
      sendGridPolicyId.parse(policyId);
      const route = sendGridParseSettings.omit({ hostname: true, security_policy: true }).parse(current);
      // The official guide supplies the complete route settings when associating a
      // policy. Null/empty detach and omitted-field preservation are undocumented.
      await this.request('PATCH', `/user/webhooks/parse/settings/${encodeURIComponent(hostname)}`, { ...route, security_policy: policyId });
    } catch {
      throw new Error('SendGrid Inbound Parse security-policy association write was not confirmed. Re-plan to observe the exact hostname before retrying.');
    }
  }

  async listInboundParseWebhooks(): Promise<SendGridInboundParseWebhook[]> {
    const result = await this.request<{ result: SendGridInboundParseWebhook[] }>(
      'GET',
      '/user/webhooks/parse/settings'
    );
    if (!Array.isArray(result.result)) {
      throw new Error('SendGrid Inbound Parse observation returned an invalid list.');
    }
    return result.result;
  }

  async createInboundParseWebhook(
    hostname: string,
    url: string,
    options?: { spam_check?: boolean; send_raw?: boolean }
  ): Promise<{ hostname: string; url: string; spam_check: boolean; send_raw: boolean }> {
    return this.request(
      'POST',
      '/user/webhooks/parse/settings',
      {
        hostname,
        url,
        spam_check: options?.spam_check ?? true,
        send_raw: options?.send_raw ?? false,
      }
    );
  }

  async deleteInboundParseWebhook(hostname: string): Promise<void> {
    await this.request('DELETE', `/user/webhooks/parse/settings/${hostname}`);
  }
}

// Self-register with provider registry
providerRegistry.register({
  metadata: {
    name: 'sendgrid',
    maturity: {integration: sendGridCapabilityEvidence},
    displayName: 'SendGrid',
    category: 'email',
    credentialsSchema: SendGridCredentialsSchema,
    setupHelpUrl: 'https://app.sendgrid.com/settings/api_keys',
    credentials: {
      defaultScalarKey: 'apiKey',
      localEnvInputs: localConnectionRoleInputs('sendgrid'),
    },
  },
  factory: (credentials) => {
    const adapter = new SendGridAdapter();
    adapter.connect(credentials);
    return adapter;
  },
});
