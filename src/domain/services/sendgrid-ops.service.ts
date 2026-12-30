import {
  SENDGRID_LOGS_SAFE_MESSAGES,
  SENDGRID_PLUGIN_PACKAGE,
  SENDGRID_SCOPE_REQUIREMENTS,
  missingSendGridPluginMessage,
  normalizeSendGridLogsError,
  type SendGridEmailLogEvent,
  type SendGridEmailLogMessage,
  type SendGridEmailLogStatus,
  type SendGridEmailLogs,
  type SendGridEmailLogsInput,
  type SendGridPermissionAudit,
} from '../plan/sendgrid-plugin.contract.js';
import { resolveSendGridTransportThroughRegistry } from '../registry/sendgrid-integration.registry.js';
import { formatConnectionGuidance } from './connection-guidance.js';
import type { Project } from '../entities/project.entity.js';
import type { Environment } from '../entities/environment.entity.js';
import { getProjectScopeHints } from './project-scope.js';

const ALLOWED_LOG_STATUSES = new Set<SendGridEmailLogStatus>([
  'processed', 'delivered', 'deferred', 'dropped', 'bounced', 'blocked', 'unknown',
]);
const ALLOWED_EVENTS_COVERAGE = new Set<'returned' | 'limited' | 'unknown'>([
  'returned', 'limited', 'unknown',
]);

function sanitizeSendGridEmailLogs(value: unknown): SendGridEmailLogs | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.observedAt !== 'string'
    || typeof raw.recipientFiltered !== 'boolean'
    || typeof raw.errorsOnly !== 'boolean'
    || typeof raw.truncated !== 'boolean'
    || !Array.isArray(raw.messages)
  ) {
    return null;
  }

  let window: SendGridEmailLogs['window'] = null;
  if (raw.window !== null) {
    if (!raw.window || typeof raw.window !== 'object' || Array.isArray(raw.window)) return null;
    const rawWindow = raw.window as Record<string, unknown>;
    if (
      typeof rawWindow.since !== 'string'
      || typeof rawWindow.until !== 'string'
      || rawWindow.field !== 'message-created-at'
    ) {
      return null;
    }
    window = { since: rawWindow.since, until: rawWindow.until, field: 'message-created-at' };
  }

  const messages: SendGridEmailLogMessage[] = [];
  for (const item of raw.messages) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const rawMsg = item as Record<string, unknown>;
    if (
      typeof rawMsg.messageId !== 'string'
      || typeof rawMsg.status !== 'string'
      || !ALLOWED_LOG_STATUSES.has(rawMsg.status as SendGridEmailLogStatus)
      || (rawMsg.createdAt !== null && typeof rawMsg.createdAt !== 'string')
    ) {
      return null;
    }

    let events: SendGridEmailLogEvent[] | undefined;
    if (rawMsg.events !== undefined) {
      if (!Array.isArray(rawMsg.events)) return null;
      events = [];
      for (const rawEv of rawMsg.events) {
        if (!rawEv || typeof rawEv !== 'object' || Array.isArray(rawEv)) return null;
        const ev = rawEv as Record<string, unknown>;
        if (
          typeof ev.event !== 'string'
          || (ev.occurredAt !== null && typeof ev.occurredAt !== 'string')
          || (ev.smtpStatus !== undefined && typeof ev.smtpStatus !== 'string')
          || (ev.bounceClassification !== undefined && typeof ev.bounceClassification !== 'string')
        ) {
          return null;
        }
        events.push({
          event: ev.event,
          occurredAt: ev.occurredAt as string | null,
          ...(ev.smtpStatus !== undefined ? { smtpStatus: ev.smtpStatus } : {}),
          ...(ev.bounceClassification !== undefined ? { bounceClassification: ev.bounceClassification } : {}),
        });
      }
    }

    let eventsCoverage: 'returned' | 'limited' | 'unknown' | undefined;
    if (rawMsg.eventsCoverage !== undefined) {
      if (typeof rawMsg.eventsCoverage !== 'string' || !ALLOWED_EVENTS_COVERAGE.has(rawMsg.eventsCoverage as 'returned' | 'limited' | 'unknown')) {
        return null;
      }
      eventsCoverage = rawMsg.eventsCoverage as 'returned' | 'limited' | 'unknown';
    }

    messages.push({
      messageId: rawMsg.messageId,
      status: rawMsg.status as SendGridEmailLogStatus,
      createdAt: rawMsg.createdAt as string | null,
      ...(events !== undefined ? { events } : {}),
      ...(eventsCoverage !== undefined ? { eventsCoverage } : {}),
    });
  }

  return {
    observedAt: raw.observedAt,
    window,
    recipientFiltered: raw.recipientFiltered,
    errorsOnly: raw.errorsOnly,
    messages,
    truncated: raw.truncated,
  };
}

export async function fetchSendGridTraceReceipt(project: Project, environment: Environment, reference: string, messageId: string, nonce: string) {
  try {
    const resolved = await resolveSendGridTransportThroughRegistry(getProjectScopeHints(project));
    if ('transport' in resolved) return await resolved.transport.readTraceReceipt({ project: project.name, environment: environment.name, reference, messageId, nonce });
  } catch { /* Missing access and incomplete reads leave delivery unknown. */ }
}

function missingScopeGroups(permissions: SendGridPermissionAudit, requireWebhook = false): Record<string, string[]> {
  const missing: Record<string, string[]> = {};
  if (!permissions.canManageDomainAuthentication && !permissions.canManageSenderVerification) {
    missing.domainAuthentication = permissions.missingScopes.domainAuthentication;
    missing.senderVerification = permissions.missingScopes.senderVerification;
  }
  if (requireWebhook && !permissions.canConfigureEventWebhook) {
    missing.eventWebhook = permissions.missingScopes.eventWebhook;
  }
  return missing;
}

export function sendGridSetupReady(permissions: SendGridPermissionAudit, requireWebhook = false): boolean {
  return permissions.setupReady && (!requireWebhook || permissions.canConfigureEventWebhook);
}

export function sendGridPermissionPayload(permissions: SendGridPermissionAudit, requireWebhook = false): Record<string, unknown> {
  return {
    setupReady: sendGridSetupReady(permissions, requireWebhook),
    hasMailSend: permissions.hasMailSend,
    canAuthorizeSenderEmail: permissions.canManageDomainAuthentication || permissions.canManageSenderVerification,
    canManageDomainAuthentication: permissions.canManageDomainAuthentication,
    canManageSenderVerification: permissions.canManageSenderVerification,
    canConfigureEventWebhook: permissions.canConfigureEventWebhook,
    canConfigureInboundParse: permissions.canConfigureInboundParse,
    requiredScopes: {
      domainAuthentication: SENDGRID_SCOPE_REQUIREMENTS.domainAuthentication,
      senderVerification: SENDGRID_SCOPE_REQUIREMENTS.senderVerification,
      eventWebhook: SENDGRID_SCOPE_REQUIREMENTS.eventWebhook,
      inboundParse: SENDGRID_SCOPE_REQUIREMENTS.inboundParse,
    },
    missingScopes: missingScopeGroups(permissions, requireWebhook),
    recommendation: permissions.recommendation,
    docs: {
      apiKeyPermissions: 'https://www.twilio.com/docs/sendgrid/api-reference/how-to-use-the-sendgrid-v3-api/authorization',
      senderVerification: 'https://www.twilio.com/docs/sendgrid/api-reference/sender-verification/create-verified-sender-request',
      senderIdentity: 'https://www.twilio.com/docs/sendgrid/for-developers/sending-email/sender-identity',
    },
  };
}

export function sendGridPermissionError(permissions: SendGridPermissionAudit, requireWebhook = false): string {
  const missing = missingScopeGroups(permissions, requireWebhook);
  const groups = Object.entries(missing)
    .map(([group, scopes]) => `${group}: ${scopes.join(', ')}`)
    .join('; ');
  return `SendGrid API key is valid but cannot complete Hypervibe email setup. Missing ${groups}. ${permissions.recommendation} ${formatConnectionGuidance('sendgrid', { intro: 'Confirm the SendGrid API key type and permissions.' })}`;
}

/** Read provider history through the existing scoped connection boundary; never persist email evidence. */
export async function fetchSendGridEmailLogs(project: Project, environment: Environment, input: SendGridEmailLogsInput) {
  try {
    const resolved = await resolveSendGridTransportThroughRegistry(getProjectScopeHints(project), {
      purpose: 'SendGrid Email Logs',
    });
    if ('error' in resolved) {
      if (resolved.pluginMissing) {
        return {
          success: false as const,
          code: 'UNSUPPORTED' as const,
          error: missingSendGridPluginMessage('SendGrid Email Logs'),
          details: { pluginMissing: true, package: SENDGRID_PLUGIN_PACKAGE },
        };
      }
      if (resolved.unreadable) {
        return {
          success: false as const,
          code: 'PROVIDER_ERROR' as const,
          error: 'Saved SendGrid connection could not be decrypted. Reconnect it before continuing.',
          details: { provider: 'sendgrid', operation: 'email-log-read', category: 'unavailable' },
        };
      }
      return {
        success: false as const,
        code: 'MISSING_CONNECTION' as const,
        error: `No SendGrid connection found. ${formatConnectionGuidance('sendgrid')}`,
      };
    }
    const rawLogs = await resolved.transport.readEmailLogs(input);
    const logs = sanitizeSendGridEmailLogs(rawLogs);
    if (!logs) {
      return {
        success: false as const,
        code: 'PROVIDER_ERROR' as const,
        error: SENDGRID_LOGS_SAFE_MESSAGES.invalid_response,
        details: { provider: 'sendgrid', operation: 'email-log-read', category: 'invalid_response' },
      };
    }
    return {
      success: true as const,
      data: {
        project: project.name, environment: environment.name, provider: 'sendgrid',
        evidenceSource: 'sendgrid-email-logs-api', persisted: false,
        scope: { kind: 'provider-account', environmentAttribution: 'unverified', region: 'global', delegatedSubuser: false },
        ...logs,
      },
      warnings: [
        'These are SendGrid account logs. Project and environment select the connection context; they do not prove which environment sent a message. EU regional accounts and delegated parent-account subuser searches are not supported by this read.',
        'SendGrid retains limited history. A delivered status reports provider delivery, not inbox placement or human receipt.',
        ...(logs.messages.length === 0 ? ['No messages matched this bounded search. This does not prove that no send was attempted.'] : []),
        ...(logs.truncated ? ['The result may be truncated. Narrow the search window or inspect an exact messageId.'] : []),
      ],
    };
  } catch (error) {
    const safe = normalizeSendGridLogsError(error);
    return {
      success: false as const,
      code: safe.category === 'invalid_input' ? 'VALIDATION' as const : safe.category === 'not_found' ? 'NOT_FOUND' as const : 'PROVIDER_ERROR' as const,
      error: safe.message,
      details: { provider: 'sendgrid', operation: 'email-log-read', category: safe.category,
        ...(safe.status ? { status: safe.status } : {}), ...(safe.validation ? { validation: safe.validation } : {}) },
    };
  }
}
