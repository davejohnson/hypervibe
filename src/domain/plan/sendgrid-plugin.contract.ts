import type { Environment } from '../entities/environment.entity.js';
import { hasSendGridEmail } from '../services/infrastructure-engine-selection.js';
import type { EnvironmentSpec, ProjectSpec } from '../spec/spec.schema.js';

export const SENDGRID_PLUGIN_PACKAGE = '@hypervibe/plugin-sendgrid';
export const SENDGRID_PROVIDER = 'sendgrid';

export function missingSendGridPluginMessage(purpose = 'SendGrid management'): string {
  return `${purpose} requires ${SENDGRID_PLUGIN_PACKAGE}. Install it with: hypervibe plugin add ${SENDGRID_PLUGIN_PACKAGE}`;
}

export interface SendGridSenderIdentityEvidence {
  status: 'verified-domain' | 'verified-sender' | 'unverified' | 'unknown';
  automaticSecurity?: boolean;
  dns?: unknown;
}

export interface SendGridDnsRecord {
  host: string;
  type: string;
  data: string;
  valid: boolean;
}

export interface SendGridDnsRecords {
  mail_cname?: SendGridDnsRecord;
  dkim1?: SendGridDnsRecord;
  dkim2?: SendGridDnsRecord;
  mail_server?: SendGridDnsRecord;
  subdomain_spf?: SendGridDnsRecord;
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

export interface SendGridEmailLogsInput {
  messageId?: string;
  recipient?: string;
  since?: string;
  until?: string;
  errorsOnly?: boolean;
  limit?: number;
}

export type SendGridLogsErrorCategory =
  | 'invalid_input'
  | 'access_denied'
  | 'not_found'
  | 'rate_limited'
  | 'unavailable'
  | 'invalid_response'
  | 'budget_exhausted';

export const SENDGRID_LOGS_ERROR_CATEGORIES: ReadonlySet<SendGridLogsErrorCategory> = new Set([
  'invalid_input',
  'access_denied',
  'not_found',
  'rate_limited',
  'unavailable',
  'invalid_response',
  'budget_exhausted',
]);

export interface SendGridLogsValidation {
  stage: 'response' | 'search-results' | 'message' | 'events';
  reason: 'schema' | 'json' | 'identity_mismatch' | 'filter_mismatch' | 'unsafe_identity';
  fields: string[];
}

export interface SendGridEmailLogEvent {
  event: string;
  occurredAt: string | null;
  smtpStatus?: string;
  bounceClassification?: string;
}

export type SendGridEmailLogStatus = 'processed' | 'delivered' | 'deferred' | 'dropped' | 'bounced' | 'blocked' | 'unknown';

export interface SendGridEmailLogMessage {
  messageId: string;
  status: SendGridEmailLogStatus;
  createdAt: string | null;
  events?: SendGridEmailLogEvent[];
  eventsCoverage?: 'returned' | 'limited' | 'unknown';
}

export interface SendGridEmailLogs {
  observedAt: string;
  window: { since: string; until: string; field: 'message-created-at' } | null;
  recipientFiltered: boolean;
  errorsOnly: boolean;
  messages: SendGridEmailLogMessage[];
  truncated: boolean;
}

export interface SendGridTraceLink {
  messageId: string;
  reference: string;
  nonce: string;
  project: string;
  environment: string;
}

export interface SendGridTraceReceipt {
  provider: 'sendgrid';
  stage: 'delivered' | 'delivery-failed' | 'provider-accepted';
  at: string;
}

/**
 * Duck-typed check so bundled SendGrid plugin errors preserve structured
 * category/status/validation without cross-bundle `instanceof` checks.
 */
export interface SendGridLogsErrorLike {
  name: 'SendGridLogsError';
  message: string;
  category: SendGridLogsErrorCategory;
  status?: number;
  validation?: SendGridLogsValidation;
}

export function isSendGridLogsError(value: unknown): value is SendGridLogsErrorLike {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return candidate.name === 'SendGridLogsError'
    && typeof candidate.message === 'string'
    && typeof candidate.category === 'string'
    && SENDGRID_LOGS_ERROR_CATEGORIES.has(candidate.category as SendGridLogsErrorCategory);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export type SendGridUsageReason =
  | 'transactional_email'
  | 'inbound_parse'
  | 'delivery_events'
  | 'persisted_email_binding';

/**
 * Shared capability detector for whether an environment spec or its persisted
 * platform bindings require SendGrid. Excludes Cloudflare-only email forwarding.
 */
export function sendgridUsageReasonsForEnvironment(
  envSpec: EnvironmentSpec,
  environment?: Pick<Environment, 'platformBindings'> | null
): SendGridUsageReason[] {
  const reasons = new Set<SendGridUsageReason>();

  if (hasSendGridEmail(envSpec.email)) {
    reasons.add('transactional_email');
    if (envSpec.email.inbound) reasons.add('inbound_parse');
    if (envSpec.email.deliveryEvents) reasons.add('delivery_events');
  }

  const emailBinding = asRecord(asRecord(environment?.platformBindings)?.email);
  if (emailBinding) {
    const hasSendGridSubkey = [
      'authorization',
      'inbound',
      'inboundSigning',
      'deliveryEvents',
      'eventSigning',
    ].some((key) => {
      const sub = asRecord(emailBinding[key]);
      return Boolean(sub && Object.keys(sub).length > 0);
    });
    if (emailBinding.provider === SENDGRID_PROVIDER || hasSendGridSubkey) {
      reasons.add('persisted_email_binding');
    }
  }

  return [...reasons];
}

export function environmentUsesSendGrid(
  envSpec: EnvironmentSpec,
  environment?: Pick<Environment, 'platformBindings'> | null
): boolean {
  return sendgridUsageReasonsForEnvironment(envSpec, environment).length > 0;
}

export function specUsesSendGrid(
  spec: ProjectSpec,
  environmentsByName?: Readonly<Record<string, Pick<Environment, 'platformBindings'> | null | undefined>>
): boolean {
  return Object.entries(spec.environments).some(([name, envSpec]) =>
    environmentUsesSendGrid(envSpec, environmentsByName?.[name])
  );
}
