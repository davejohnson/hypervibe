import {
  missingSendGridPluginMessage,
  type CreateSendGridVerifiedSenderInput,
  type SendGridDomainAuthentication,
  type SendGridEmailLogs,
  type SendGridEmailLogsInput,
  type SendGridEventWebhookSettings,
  type SendGridInboundParseWebhook,
  type SendGridInboundSecurityPolicy,
  type SendGridSenderIdentityEvidence,
  type SendGridTraceLink,
  type SendGridTraceReceipt,
  type SendGridValidationResult,
  type SendGridVerifiedSender,
} from '../plan/sendgrid-plugin.contract.js';

export interface SendGridTransport {
  readEmailLogs(input: SendGridEmailLogsInput): Promise<SendGridEmailLogs>;
  readTraceReceipt(link: SendGridTraceLink): Promise<SendGridTraceReceipt | undefined>;
  getScopes(): Promise<string[]>;
  listDomainAuthentications(): Promise<SendGridDomainAuthentication[]>;
  getDomainAuthentication(domainId: number): Promise<SendGridDomainAuthentication | null>;
  validateDomainAuthentication(domainId: number): Promise<SendGridValidationResult>;
  createDomainAuthentication(
    domain: string,
    options?: { subdomain?: string; automaticSecurity?: boolean; customSpf?: boolean }
  ): Promise<SendGridDomainAuthentication>;
  listVerifiedSenders(): Promise<SendGridVerifiedSender[]>;
  checkSenderIdentities(addresses: string[]): Promise<Array<'verified-domain' | 'verified-sender' | 'unverified' | 'unknown'>>;
  inspectSenderIdentities(addresses: string[]): Promise<SendGridSenderIdentityEvidence[]>;
  createVerifiedSender(input: CreateSendGridVerifiedSenderInput): Promise<SendGridVerifiedSender>;
  getEventWebhookSettings(id?: string): Promise<SendGridEventWebhookSettings>;
  resolveEventWebhookSigning(
    url: string,
    boundId?: string
  ): Promise<{ id: string; url: string; enabled: boolean; signing: boolean; publicKey?: string } | undefined>;
  getEventWebhookSigning(id: string): Promise<{ id: string; url: string; enabled: boolean; signing: boolean; publicKey?: string }>;
  setEventWebhookSigning(id: string, enabled: boolean): Promise<void>;
  updateEventWebhookSettings(
    settings: Partial<SendGridEventWebhookSettings>,
    id?: string
  ): Promise<SendGridEventWebhookSettings>;
  getInboundParseWebhook(hostname: string): Promise<SendGridInboundParseWebhook>;
  getInboundParseSecurityPolicy(id: string): Promise<SendGridInboundSecurityPolicy>;
  attachInboundParseSecurityPolicy(
    hostname: string,
    options: { name: string; currentPolicyId?: string; verifyKey?: boolean }
  ): Promise<SendGridInboundSecurityPolicy>;
  listInboundParseWebhooks(): Promise<SendGridInboundParseWebhook[]>;
  createInboundParseWebhook(
    hostname: string,
    url: string,
    options?: { spamCheck?: boolean; sendRaw?: boolean }
  ): Promise<SendGridInboundParseWebhook>;
  deleteInboundParseWebhook(hostname: string): Promise<void>;
}

export type SendGridClientResolution =
  | { transport: SendGridTransport; connectionId?: string; scope?: string | null }
  | { error: string; connectionMissing?: true; unreadable?: true; pluginMissing?: true };

export interface SendGridIntegrationHandler {
  /** Plugin or temporary built-in source name for ownership/diagnostics. */
  owner: string;
  /** Cross-process disk-liveness check (revokes execution immediately on removal). */
  isActive?: () => boolean;
  /** Resolve a SendGrid transport from the saved connection store. */
  client: (
    scopeHints?: string[],
    options?: { verifiedOnly?: boolean }
  ) => SendGridClientResolution | Promise<SendGridClientResolution>;
  /** Create a SendGrid transport bound to an explicit caller-supplied API key (runtime/verified-connection checks). */
  clientForApiKey: (apiKey: string) => SendGridTransport;
}

let pluginSendGridIntegration: SendGridIntegrationHandler | undefined;
let builtinSendGridIntegration: SendGridIntegrationHandler | undefined;

export function registerPluginSendGridIntegration(handler: SendGridIntegrationHandler): void {
  if (pluginSendGridIntegration) {
    throw new Error(
      `A SendGrid integration is already registered by "${pluginSendGridIntegration.owner}".`
    );
  }
  pluginSendGridIntegration = handler;
}

export function unregisterPluginSendGridIntegration(owner: string): void {
  if (pluginSendGridIntegration?.owner === owner) {
    pluginSendGridIntegration = undefined;
  }
}

/** Temporary built-in fallback slot used during PR 2 until PR 3 cutover removes it. */
export function registerBuiltinSendGridIntegration(handler: SendGridIntegrationHandler | undefined): void {
  builtinSendGridIntegration = handler;
}

export function getActiveSendGridIntegration(): SendGridIntegrationHandler | undefined {
  if (pluginSendGridIntegration) {
    if (pluginSendGridIntegration.isActive && !pluginSendGridIntegration.isActive()) {
      pluginSendGridIntegration = undefined;
    } else {
      return pluginSendGridIntegration;
    }
  }
  return builtinSendGridIntegration;
}

export function hasActiveSendGridIntegration(): boolean {
  return Boolean(getActiveSendGridIntegration());
}

export async function resolveSendGridTransportThroughRegistry(
  scopeHints?: string[],
  options?: { verifiedOnly?: boolean; purpose?: string }
): Promise<SendGridClientResolution> {
  const active = getActiveSendGridIntegration();
  if (!active) {
    return {
      error: missingSendGridPluginMessage(options?.purpose ?? 'SendGrid management'),
      pluginMissing: true,
    };
  }
  return await active.client(scopeHints, options);
}

export function createSendGridTransportForApiKeyThroughRegistry(
  apiKey: string,
  purpose = 'SendGrid management'
): { transport: SendGridTransport } | { error: string; pluginMissing: true } {
  const active = getActiveSendGridIntegration();
  if (!active) {
    return {
      error: missingSendGridPluginMessage(purpose),
      pluginMissing: true,
    };
  }
  return { transport: active.clientForApiKey(apiKey) };
}
