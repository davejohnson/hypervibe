import type {
  SendGridLogsErrorCategory,
  SendGridPermissionAudit,
} from '@hypervibe/hypervibe/plugin';

export const SENDGRID_SETUP_URL = 'https://app.sendgrid.com/settings/api_keys';
export const SENDGRID_DOCS_URL = 'https://www.twilio.com/docs/sendgrid/ui/account-and-settings/api-keys';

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

export const SENDGRID_LOGS_SAFE_MESSAGES: Readonly<Record<SendGridLogsErrorCategory, string>> = Object.freeze({
  invalid_input: 'SendGrid logs require a valid bounded search within the last 30 days, or an exact messageId without search filters. Recipient addresses containing quotes, backslashes or whitespace are unsupported.',
  access_denied: 'SendGrid Email Logs access is unavailable with this connection. Check the API key permissions and account or subuser scope; this response does not establish a billing requirement.',
  not_found: 'SendGrid did not find that message in the selected account history. It may be outside retention; this does not prove that no send was attempted.',
  rate_limited: 'SendGrid Email Logs rate limited this read. Wait before retrying the same bounded request.',
  unavailable: 'SendGrid Email Logs could not be read. Check provider availability and connectivity before retrying.',
  invalid_response: 'SendGrid returned incomplete or invalid email-log evidence. Delivery state remains unknown.',
  budget_exhausted: 'SendGrid Email Logs exceeded the bounded read budget. Narrow the time window or reduce the limit.',
});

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

const REDACTED = '[redacted]';

export function redactSensitiveString(value: string): string {
  return value
    .replace(/-----BEGIN [^-]+PRIVATE KEY-----[\s\S]*?-----END [^-]+PRIVATE KEY-----/g, REDACTED)
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^@\s/]+:[^@\s/]+)@/gi, `$1${REDACTED}@`)
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]*[?&](?:X-Goog-Signature|X-Amz-Signature|Signature)=[^\s"'<>]*/gi, REDACTED)
    .replace(/\bgithub_pat_[A-Za-z0-9_]+/g, REDACTED)
    .replace(/\bgh[oprsu]_[A-Za-z0-9_]{20,}/g, REDACTED)
    .replace(/\bglpat-[A-Za-z0-9_-]{20,}/g, REDACTED)
    .replace(/\bsk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{16,}/g, REDACTED)
    .replace(/\bsk_(?:live|test)_[A-Za-z0-9]{16,}/g, REDACTED)
    .replace(/\brk_(?:live|test)_[A-Za-z0-9]{16,}/g, REDACTED)
    .replace(/\bwhsec_[A-Za-z0-9]{16,}/g, REDACTED)
    .replace(/\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g, REDACTED)
    .replace(/\bsbp_[A-Za-z0-9_]{16,}/g, REDACTED)
    .replace(/\bsb_secret_[A-Za-z0-9_]{16,}/g, REDACTED)
    .replace(/\bxox[abprs]-[A-Za-z0-9-]{16,}/g, REDACTED);
}
