import { createPublicKey } from 'node:crypto';
import type {
  CreateSendGridVerifiedSenderInput,
  HypervibePluginSdk,
  SendGridDnsRecord,
  SendGridDnsRecords,
  SendGridDomainAuthentication,
  SendGridEmailLogsInput,
  SendGridEventWebhookSettings,
  SendGridInboundParseWebhook,
  SendGridInboundSecurityPolicy,
  SendGridPermissionAudit,
  SendGridScopeCapability,
  SendGridSenderIdentityEvidence,
  SendGridTraceLink,
  SendGridTransport,
  SendGridValidationResult,
  SendGridVerifiedSender,
} from '@hypervibe/hypervibe/plugin';
import {
  SENDGRID_SCOPE_REQUIREMENTS,
  assessSendGridScopes,
  missingSendGridScopes,
} from './sendgrid-scopes.js';
import {
  SendGridLogsError,
  readSendGridEmailLogs,
  readSendGridTraceReceipt,
} from './sendgrid-email-logs.js';

export {
  SENDGRID_SCOPE_REQUIREMENTS,
  assessSendGridScopes,
  missingSendGridScopes,
  type CreateSendGridVerifiedSenderInput,
  type SendGridDnsRecord,
  type SendGridDnsRecords,
  type SendGridDomainAuthentication,
  type SendGridEventWebhookSettings,
  type SendGridInboundParseWebhook,
  type SendGridInboundSecurityPolicy,
  type SendGridPermissionAudit,
  type SendGridScopeCapability,
  type SendGridSenderIdentityEvidence,
  type SendGridValidationResult,
  type SendGridVerifiedSender,
};

const SENDGRID_API_URL = 'https://api.sendgrid.com/v3';

const POLICY_ID_REGEX = /^[a-zA-Z0-9_-]+$/;
const PARSE_HOSTNAME_REGEX = /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;

function isValidUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !value) return false;
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function assertParseHostname(hostname: unknown): string {
  if (typeof hostname !== 'string' || hostname.length > 253 || !PARSE_HOSTNAME_REGEX.test(hostname)) {
    throw new Error('Invalid SendGrid Inbound Parse hostname.');
  }
  return hostname;
}

function assertPolicyId(id: unknown): string {
  if (typeof id !== 'string' || !POLICY_ID_REGEX.test(id)) {
    throw new Error('Invalid SendGrid policy id.');
  }
  return id;
}

function parseInboundParseSettings(value: unknown): SendGridInboundParseWebhook {
  const obj = asObject(value);
  if (!obj) throw new Error('Invalid Inbound Parse settings.');
  const hostname = assertParseHostname(obj.hostname);
  if (!isValidUrl(obj.url) || typeof obj.spam_check !== 'boolean' || typeof obj.send_raw !== 'boolean') {
    throw new Error('Invalid Inbound Parse settings.');
  }
  if (obj.security_policy !== undefined) {
    assertPolicyId(obj.security_policy);
  }
  return {
    hostname,
    url: obj.url,
    spam_check: obj.spam_check,
    send_raw: obj.send_raw,
    ...(obj.security_policy !== undefined ? { security_policy: obj.security_policy as string } : {}),
  };
}

function readInboundSecurityPolicy(value: unknown): SendGridInboundSecurityPolicy {
  const obj = asObject(value);
  const sig = asObject(obj?.signature);
  if (
    !obj
    || typeof obj.name !== 'string' || obj.name.length < 1
    || !sig || typeof sig.public_key !== 'string' || sig.public_key.length < 1 || sig.public_key.length > 2048
  ) {
    throw new Error();
  }
  const id = assertPolicyId(obj.id);
  if (obj.oauth !== undefined) {
    const oauth = asObject(obj.oauth);
    if (
      !oauth
      || typeof oauth.client_id !== 'string' || oauth.client_id.length < 1
      || !isValidUrl(oauth.token_url)
      || (oauth.scopes !== undefined && (!Array.isArray(oauth.scopes) || !oauth.scopes.every((s) => typeof s === 'string')))
    ) {
      throw new Error();
    }
  }
  const publicKey = sig.public_key;
  const bytes = Buffer.from(publicKey, 'base64');
  if (bytes.toString('base64') !== publicKey) throw new Error();
  const key = createPublicKey({ key: bytes, format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
    || !key.export({ format: 'der', type: 'spki' }).equals(bytes)) throw new Error();
  // OAuth configuration may contain provider echoes. Only the presence bit crosses this boundary.
  return { id, name: obj.name, publicKey, hasOAuth: obj.oauth !== undefined };
}

export interface SendGridCredentials {
  apiKey: string;
}

export function createSendGridCredentialsSchema(z: HypervibePluginSdk['z']) {
  return z.object({
    apiKey: z.string().min(1, 'API key is required').refine(
      (key: string) => key.startsWith('SG.'),
      'SendGrid API key must start with SG.'
    ),
  });
}

export function parseSendGridCredentials(credentials: unknown):
  | { success: true; data: SendGridCredentials }
  | { success: false; error: string } {
  const obj = asObject(credentials);
  if (!obj || typeof obj.apiKey !== 'string' || obj.apiKey.length === 0) {
    return { success: false, error: 'API key is required' };
  }
  if (!obj.apiKey.startsWith('SG.')) {
    return { success: false, error: 'SendGrid API key must start with SG.' };
  }
  return { success: true, data: { apiKey: obj.apiKey } };
}

export class SendGridApiError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = 'SendGridApiError';
  }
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

export class SendGridAdapter implements SendGridTransport {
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
      signal: AbortSignal.timeout(60_000),
      ...(expectedStatus && { redirect: 'error' }),
    };

    if (body && (method === 'POST' || method === 'PATCH')) {
      options.body = JSON.stringify(body);
    }

    const response = await fetch(`${SENDGRID_API_URL}${endpoint}`, options);

    if (expectedStatus && response.ok && response.status !== expectedStatus) {
      throw new Error('The expected SendGrid response was not confirmed.');
    }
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
    return this.request<SendGridValidationResult>(
      'POST',
      `/whitelabel/domains/${domainId}/validate`
    );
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

    return this.request<SendGridDomainAuthentication>(
      'POST',
      '/whitelabel/domains',
      body
    );
  }

  async listVerifiedSenders(): Promise<SendGridVerifiedSender[]> {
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
    return (await this.inspectSenderIdentities(addresses)).map((item) => item.status);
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
        lastSeen = Math.max(...page.results.map((item) => item.id));
      }
      throw new Error('Sender observation exceeded its read limit');
    };
    const [domainResult, senderResult] = await Promise.allSettled([domains(), senders()]);
    return addresses.map((address) => {
      const normalized = address.toLowerCase();
      const domain = normalized.split('@')[1];
      const domainMatches = domainResult.status === 'fulfilled'
        ? domainResult.value.filter((item) => item.domain.toLowerCase() === domain) : [];
      const senderMatches = senderResult.status === 'fulfilled'
        ? senderResult.value.filter((item) => item.from_email.toLowerCase() === normalized) : [];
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

  async getEventWebhookSettings(id?: string): Promise<SendGridEventWebhookSettings> {
    return this.request<SendGridEventWebhookSettings>('GET', `/user/webhooks/event/settings${id ? '/' + encodeURIComponent(id) : ''}`);
  }

  /** Unbound legacy targets are candidates, never an implicit oldest-webhook selection. */
  async resolveEventWebhookSigning(url: string, boundId?: string): Promise<Awaited<ReturnType<SendGridAdapter['getEventWebhookSigning']>>> {
    try {
      let id = boundId;
      if (!id) {
        const response = await this.request<unknown>('GET', '/user/webhooks/event/settings/all');
        const obj = asObject(response);
        if (!obj || !Array.isArray(obj.webhooks)) throw new Error();
        const webhooks: Array<{ id: string; url: string }> = [];
        for (const item of obj.webhooks) {
          const entry = asObject(item);
          if (!entry || typeof entry.id !== 'string' || entry.id.length < 1 || !isValidUrl(entry.url)) throw new Error();
          webhooks.push({ id: entry.id, url: entry.url });
        }
        const matches = webhooks.filter((item) => item.url === url);
        if (matches.length !== 1) throw new Error();
        id = matches[0]!.id;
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
      if (!id || !POLICY_ID_REGEX.test(id)) throw new Error();
      const response = await this.request<unknown>('GET', `/user/webhooks/event/settings/${encodeURIComponent(id)}`);
      const data = asObject(response);
      if (
        !data
        || (data.id !== undefined && typeof data.id !== 'string')
        || !isValidUrl(data.url)
        || typeof data.enabled !== 'boolean'
        || (data.public_key !== undefined && typeof data.public_key !== 'string')
      ) {
        throw new Error();
      }
      if (data.id !== undefined && data.id !== id) throw new Error();
      if (data.public_key) {
        const key = createPublicKey({ key: Buffer.from(data.public_key, 'base64'), format: 'der', type: 'spki' });
        if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error();
      }
      return {
        id,
        url: data.url,
        enabled: data.enabled,
        signing: Boolean(data.public_key),
        ...(data.public_key ? { publicKey: data.public_key } : {}),
      };
    } catch {
      throw new Error('SendGrid webhook signing observation is unavailable or invalid. Check the exact endpoint and API-key read permissions.');
    }
  }

  async setEventWebhookSigning(id: string, enabled: boolean): Promise<void> {
    try {
      if (!id || !POLICY_ID_REGEX.test(id)) throw new Error();
      await this.request('PATCH', `/user/webhooks/event/settings/signed/${encodeURIComponent(id)}`, { enabled });
    } catch {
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

  async getInboundParseWebhook(hostname: string): Promise<SendGridInboundParseWebhook> {
    try {
      assertParseHostname(hostname);
      const response = await this.request<unknown>('GET', `/user/webhooks/parse/settings/${encodeURIComponent(hostname)}`);
      const data = parseInboundParseSettings(response);
      if (data.hostname.toLowerCase() !== hostname.toLowerCase()) throw new Error();
      return data;
    } catch {
      throw new Error('SendGrid Inbound Parse observation is unavailable or invalid. Check the exact hostname and API-key read permissions.');
    }
  }

  async getInboundParseSecurityPolicy(id: string): Promise<SendGridInboundSecurityPolicy> {
    try {
      assertPolicyId(id);
      const response = await this.request<unknown>('GET', `/user/webhooks/security/policies/${encodeURIComponent(id)}`);
      const container = asObject(response);
      if (!container) throw new Error();
      const policy = readInboundSecurityPolicy(container.policy);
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
      assertParseHostname(hostname);
      assertPolicyId(policyId);
      const obj = asObject(current);
      if (!obj || !isValidUrl(obj.url) || typeof obj.spam_check !== 'boolean' || typeof obj.send_raw !== 'boolean') {
        throw new Error();
      }
      await this.request('PATCH', `/user/webhooks/parse/settings/${encodeURIComponent(hostname)}`, {
        url: obj.url,
        spam_check: obj.spam_check,
        send_raw: obj.send_raw,
        security_policy: policyId,
      });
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
}
