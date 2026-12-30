import type {
  ConnectContext,
  CredentialRole,
  HypervibePlugin,
  HypervibePluginSdk,
  PluginConnectContext,
  PluginConnectResult,
} from '@hypervibe/hypervibe/plugin';
import {
  SendGridAdapter,
  SendGridApiError,
  createSendGridCredentialsSchema,
  parseSendGridCredentials,
} from './sendgrid.adapter.js';
import { sendGridCapabilityEvidence } from './sendgrid-capability-evidence.js';
import {
  SendGridLogsError,
  readSendGridEmailLogs,
  readSendGridTraceReceipt,
} from './sendgrid-email-logs.js';
import { resolveSendGridClient } from './sendgrid-ops.js';
import {
  SENDGRID_DOCS_URL,
  SENDGRID_LOGS_SAFE_MESSAGES,
  SENDGRID_SCOPE_REQUIREMENTS,
  SENDGRID_SETUP_URL,
  assessSendGridScopes,
  missingSendGridScopes,
} from './sendgrid-scopes.js';

export {
  SendGridAdapter,
  SendGridApiError,
  SendGridLogsError,
  SENDGRID_DOCS_URL,
  SENDGRID_LOGS_SAFE_MESSAGES,
  SENDGRID_SCOPE_REQUIREMENTS,
  SENDGRID_SETUP_URL,
  assessSendGridScopes,
  createSendGridCredentialsSchema,
  missingSendGridScopes,
  parseSendGridCredentials,
  readSendGridEmailLogs,
  readSendGridTraceReceipt,
  resolveSendGridClient,
  sendGridCapabilityEvidence,
};
export type {
  CreateSendGridVerifiedSenderInput,
  SendGridCredentials,
  SendGridDnsRecord,
  SendGridDnsRecords,
  SendGridDomainAuthentication,
  SendGridEventWebhookSettings,
  SendGridInboundParseWebhook,
  SendGridInboundSecurityPolicy,
  SendGridPermissionAudit,
  SendGridScopeCapability,
  SendGridSenderIdentityEvidence,
  SendGridValidationResult,
  SendGridVerifiedSender,
} from './sendgrid.adapter.js';
export type {
  SendGridEmailLogEvent,
  SendGridEmailLogMessage,
  SendGridEmailLogs,
  SendGridEmailLogsInput,
  SendGridLogsErrorCategory,
  SendGridLogsValidation,
  SendGridTraceLink,
} from './sendgrid-email-logs.js';

const SENDGRID_ROLES: CredentialRole[] = [
  {
    issuer: 'SendGrid',
    sourceVariable: 'HYPERVIBE_SENDGRID_API_KEY',
    credentialKey: 'apiKey',
    destinationRole: 'provider-management',
    description: 'Manage the selected sender, domain or webhook through the Hypervibe connection. Select the permissions for that operation.',
    permissions: [],
    creationUrl: SENDGRID_SETUP_URL,
  },
  {
    issuer: 'SendGrid',
    sourceVariable: 'SENDGRID_API_KEY',
    destinationRole: 'application-runtime',
    description: 'Send email from the declared application runtime.',
    permissions: ['mail.send'],
    creationUrl: SENDGRID_SETUP_URL,
  },
];

export function createSendGridPlugin(sdk: HypervibePluginSdk): HypervibePlugin {
  const { z, definePlugin, escapeHtml, contextRows } = sdk;
  const credentialsSchema = createSendGridCredentialsSchema(z);

  return definePlugin({
    apiVersion: 4,
    name: '@hypervibe/plugin-sendgrid',
    version: '0.1.0',
    description: 'SendGrid domain authentication, sender verification, delivery event webhooks, Inbound Parse, and Email Logs.',
    providers: [
      {
        name: 'sendgrid',
        displayName: 'SendGrid',
        category: 'email',
        credentialsSchema,
        defaultScalarKey: 'apiKey',
        maturity: sendGridCapabilityEvidence,
        roles: SENDGRID_ROLES,
        factory: (credentials) => {
          const parsed = parseSendGridCredentials(credentials);
          if (!parsed.success) throw new Error(parsed.error);
          const adapter = new SendGridAdapter();
          adapter.connect(parsed.data);
          return adapter;
        },
        guidance: {
          setupMethod: 'manual',
          displayName: 'SendGrid',
          tokenType: 'SendGrid management API key (Restricted Access for domain authentication; separate from the application sending key)',
          setupUrl: SENDGRID_SETUP_URL,
          setupDocsUrl: SENDGRID_DOCS_URL,
          permissions: [
            'For domain authentication: whitelabel.read, whitelabel.create, whitelabel.update (SendGrid still names these scopes "whitelabel" even though the UI says Sender Authentication).',
            'For single-sender verification: SendGrid publishes no restricted scope for the /verified_senders API — use a Full Access key for this path; hypervibe checks user.email.* as a best-effort signal.',
            'For event webhook setup: user.webhooks.event.settings.read and user.webhooks.event.settings.update.',
            'For SendGrid Inbound Parse: user.webhooks.parse.settings read/create/delete.',
          ],
          credentialExample: 'hv_connections provider="sendgrid" action="connect"',
          notes: [
            'action="connect" opens a local page that takes the management key and stores it encrypted; it is never pasted in chat or kept in the app\'s .env. A key already kept in a private file still works: credentialsRef="dotenv:/absolute/path/.env#HYPERVIBE_SENDGRID_API_KEY". Setup needs either domain authentication or sender verification; it does not need Mail Send.',
            'Save a separate application key as SENDGRID_API_KEY and declare it as a delegated runtime secret. Use Restricted/Custom Access, Mail Send > Mail Send > Full Access (mail.send), and every other permission No Access. Use separate keys per project/environment.',
            'Never install the management credential into application runtime or widen the sending key for setup or readiness checks. Note some restricted keys cannot call GET /v3/scopes, which fails connection verification even for usable keys.',
          ],
        },
        connect: async (
          ctx: PluginConnectContext,
          params: { scope?: string; context?: Partial<ConnectContext>; waitMs?: number; openBrowser?: (url: string) => void }
        ): Promise<PluginConnectResult> => {
          const rawScope = params.scope?.trim();
          const scope = rawScope && rawScope.toLowerCase() !== 'global' ? rawScope : undefined;
          const context: ConnectContext = { ...params.context, agent: params.context?.agent ?? ctx.requestingAgent() };
          const setupUrl = sdk.connectionSetupUrl
            ? sdk.connectionSetupUrl(SENDGRID_SETUP_URL, { project: context.project, scope })
            : SENDGRID_SETUP_URL;

          const result = await ctx.servePastePage({
            provider: 'sendgrid',
            scope: scope ?? 'global',
            ...(scope ? { setupScope: scope } : {}),
            context,
            requiredCredentialKeys: ['apiKey'],
            ...(params.waitMs !== undefined ? { waitMs: params.waitMs } : {}),
            ...(params.openBrowser ? { openBrowser: params.openBrowser } : {}),
            accept: async (apiKey: string) => {
              const saved = await ctx.saveVerifiedConnection({
                provider: 'sendgrid',
                ...(scope ? { scope } : {}),
                credentials: { apiKey },
                credentialsSource: 'local-connect-page',
              });
              if (!saved.ok) {
                if (saved.conflict) {
                  return { ok: false as const, error: saved.error };
                }
                return {
                  ok: false as const,
                  error: 'SendGrid did not accept that key. Copy it again from SendGrid and paste the whole value.',
                };
              }
              const warning = saved.warning ? ` ${saved.warning}` : '';
              return {
                ok: true as const,
                ...(scope ? { scope } : {}),
                message: `Hypervibe can now use SendGrid for you.${warning}`,
              };
            },
            spec: {
              tabTitle: 'Connect SendGrid',
              eyebrow: 'Connect SendGrid',
              titleHtml: 'Give Hypervibe a SendGrid key',
              leadHtml: `${escapeHtml(context.agent)} needs a SendGrid key to ${escapeHtml(context.purpose ?? 'set up email sending for your app in SendGrid')}.`,
              rows: [...contextRows(context), ...(scope ? [['Used for', scope] as [string, string]] : [])],
              link: {
                url: setupUrl,
                label: "Open SendGrid's key page",
                hintHtml: 'Create a key there, then copy it. Give it the permissions your agent listed for this setup. This is not the key your app sends email with.',
              },
              input: {
                label: 'SendGrid key',
                placeholder: 'Paste your SendGrid key',
                button: 'Connect',
                missing: 'Paste the key SendGrid showed you.',
              },
              done: {
                title: 'SendGrid is connected',
                note: 'The key is stored encrypted on this computer, not in your app\'s files.',
              },
              agent: context.agent,
              checkedAgainst: 'SendGrid',
              storedWhere: 'Saved encrypted on this computer',
            },
          });

          if (result.status === 'connected') {
            return {
              ...result,
              connectedNext: ['hv_launch', 'hv_plan'],
            };
          }
          return result;
        },
      },
    ],
    sendgridIntegration: {
      provider: 'sendgrid',
      client: (ctx, scopeHints, options) => resolveSendGridClient(ctx, scopeHints, options),
      clientForApiKey: (apiKey) => {
        const adapter = new SendGridAdapter();
        adapter.connect({ apiKey });
        return adapter;
      },
    },
    skill: [
      'Use `@hypervibe/plugin-sendgrid` for SendGrid domain authentication, sender verification, delivery event webhooks, Inbound Parse, and Email Logs:',
      '1. Connect a SendGrid management key with `hv_connections provider="sendgrid" action="connect"` (keep it separate from your runtime `SENDGRID_API_KEY`).',
      '2. Managed SendGrid email provisioning (`email.enabled: true`, `email.sender`, `email.inbound`, `email.deliveryEvents`) is currently supported on Railway environments; on GCP, AWS, and Azure shared-engine environments, supply `SENDGRID_API_KEY` as a delegated runtime secret and use this plugin for sender readiness checks and Email Logs.',
      '3. Inspect sanitized delivery logs with `hv_logs source="sendgrid" project="<project>" env="<env>"`.',
    ].join('\n'),
  });
}

export default createSendGridPlugin;
