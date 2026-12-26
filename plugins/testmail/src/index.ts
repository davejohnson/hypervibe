import type {
  ConnectContext,
  HypervibePlugin,
  HypervibePluginSdk,
  PluginConnectContext,
  PluginConnectResult,
} from '@hypervibe/hypervibe/plugin';
import {
  createTestmailCredentialsSchema,
  normalizeTestmailNamespace,
  parseTestmailCredentials,
  TestmailAdapter,
  testmailAddressPattern,
} from './testmail.adapter.js';
import { readTestInboxEmails } from './test-inbox.js';

export {
  extractEmailLinks,
  normalizeTestmailNamespace,
  TestmailAdapter,
  TestmailApiError,
  testmailAddress,
  testmailAddressPattern,
  type TestmailCredentials,
  type TestmailMessageSummary,
  type TestmailReadOptions,
  type TestmailReadResult,
} from './testmail.adapter.js';
export { readTestInboxEmails, type ReadTestInboxParams } from './test-inbox.js';

const TESTMAIL_CONSOLE_URL = 'https://testmail.app/console';
const TESTMAIL_DOCS_URL = 'https://testmail.app/docs';
const COMPLETED_CONNECT_TTL_MS = 5 * 60 * 1000;

const completedConnects = new Map<string, { result: PluginConnectResult; expiresAt: number }>();

function connectedHintFor(scope: string): string {
  return `Use hv_logs source="test-inbox" tag="<tag>" waitSeconds=30 to read emails sent to ${scope || '<namespace>'}.<tag>@inbox.testmail.app.`;
}

export function createTestmailPlugin(sdk: HypervibePluginSdk): HypervibePlugin {
  const { z, definePlugin, escapeHtml, contextRows } = sdk;
  const credentialsSchema = createTestmailCredentialsSchema(z);

  return definePlugin({
    apiVersion: 1,
    name: '@hypervibe/plugin-testmail',
    version: '0.1.0',
    description: 'Temporary non-production test inboxes via Testmail.app for verifying signup, password-reset, and notification emails.',
    providers: [
      {
        name: 'testmail',
        displayName: 'Testmail.app',
        category: 'email',
        credentialsSchema,
        defaultScalarKey: 'apiKey',
        maturity: {
          testInbox: {
            access: 'read',
            status: 'live-unverified',
            summary: 'Non-production test email verification via Testmail.app JSON API (free tier: 100 emails/mo, unlimited {namespace}.{tag}@inbox.testmail.app addresses, zero DNS changes).',
          },
        },
        factory: (credentials) => {
          const parsed = parseTestmailCredentials(credentials);
          if (!parsed.success) throw new Error(parsed.error);
          const adapter = new TestmailAdapter();
          adapter.connect(parsed.data);
          return adapter;
        },
        guidance: {
          setupMethod: 'manual',
          displayName: 'Testmail.app',
          tokenType: 'Testmail.app API key and namespace for temporary non-production email testing ({namespace}.{tag}@inbox.testmail.app)',
          setupUrl: TESTMAIL_CONSOLE_URL,
          setupDocsUrl: TESTMAIL_DOCS_URL,
          permissions: [
            'Read received test messages in your Testmail.app namespace via https://api.testmail.app/api/json (no DNS or MX record changes required).',
          ],
          credentialExample: 'hv_connections provider="testmail" action="connect"',
          notes: [
            'action="connect" opens a local page where you paste your Testmail.app namespace and API key directly; Hypervibe verifies them live and stores them encrypted, never in chat or the app\'s .env.',
            'A key already stored in a private dotenv file also works: credentialsRef="dotenv:/absolute/path/.env" credentialsMap={"apiKey":"HYPERVIBE_TESTMAIL_API_KEY","namespace":"HYPERVIBE_TESTMAIL_NAMESPACE"}. Keep management variables under HYPERVIBE_* so deploy env loading does not inject them into deployed apps.',
            'Testmail.app Free Forever includes 100 emails/month, 1-day retention, and unlimited catch-all addresses ({namespace}.{tag}@inbox.testmail.app) with zero DNS changes.',
            'Once connected, read received test emails (with extracted verification links) using hv_logs source="test-inbox" tag="<tag>" waitSeconds=30. Never use a test inbox for production.',
          ],
        },
        roles: [
          {
            issuer: 'Testmail.app',
            sourceVariable: 'HYPERVIBE_TESTMAIL_API_KEY',
            credentialKey: 'apiKey',
            destinationRole: 'provider-management',
            description: 'Read received test emails for non-production signup, password-reset, and notification checks.',
            permissions: ['read messages in your Testmail namespace'],
            creationUrl: TESTMAIL_CONSOLE_URL,
          },
          {
            issuer: 'Testmail.app',
            sourceVariable: 'TESTMAIL_API_KEY',
            destinationRole: 'application-runtime',
            description: 'Query received test emails from automated CI smoke tests (for example staging GitHub Actions workflows).',
            permissions: ['read messages in your Testmail namespace'],
            creationUrl: TESTMAIL_CONSOLE_URL,
          },
        ],
        connect: async (
          ctx: PluginConnectContext,
          params: { scope?: string; context?: Partial<ConnectContext>; waitMs?: number; openBrowser?: (url: string) => void }
        ): Promise<PluginConnectResult> => {
          const initialNamespace = normalizeTestmailNamespace(params.scope);
          const scopeKey = initialNamespace ?? 'default';
          const pageKey = `testmail:${scopeKey}`;
          const recent = completedConnects.get(pageKey);
          if (recent && recent.expiresAt > Date.now()) {
            completedConnects.delete(pageKey);
            return recent.result;
          }
          completedConnects.delete(pageKey);

          const context: ConnectContext = { ...params.context, agent: params.context?.agent ?? ctx.requestingAgent() };
          const result = await ctx.servePastePage({
            provider: 'testmail',
            scope: initialNamespace ?? '',
            context,
            requiredCredentialKeys: ['apiKey'],
            ...(params.waitMs !== undefined ? { waitMs: params.waitMs } : {}),
            ...(params.openBrowser ? { openBrowser: params.openBrowser } : {}),
            accept: async (apiKey: string, rawNamespace?: string) => {
              const namespace = normalizeTestmailNamespace(rawNamespace ?? initialNamespace);
              if (!namespace) {
                return { ok: false as const, error: 'Enter your Testmail.app namespace (lowercase letters, digits, or dashes, for example "abc12").' };
              }
              const adapter = new TestmailAdapter();
              try {
                adapter.connect({ apiKey, namespace });
                const checked = await adapter.verify(namespace);
                if (!checked.success) {
                  return { ok: false as const, error: checked.error ?? 'Testmail.app did not accept that API key and namespace.' };
                }
              } catch {
                return { ok: false as const, error: 'Testmail.app did not accept that API key and namespace. Check both values in the Testmail console.' };
              }
              const saved = await ctx.saveVerifiedConnection({
                provider: 'testmail',
                scope: namespace,
                credentials: { apiKey, namespace },
                credentialsSource: 'local-connect-page',
              });
              if (!saved.ok) {
                return { ok: false as const, error: saved.error };
              }
              const message = `Testmail.app is connected. Send test emails to ${testmailAddressPattern(namespace)}.`;
              completedConnects.set(pageKey, {
                result: {
                  status: 'connected',
                  provider: 'testmail',
                  scope: namespace,
                  message,
                  connectedHint: connectedHintFor(namespace),
                  connectedNext: ['hv_logs'],
                },
                expiresAt: Date.now() + COMPLETED_CONNECT_TTL_MS,
              });
              return { ok: true as const, scope: namespace, message };
            },
            spec: {
              tabTitle: 'Connect Testmail.app',
              eyebrow: 'Connect Testmail.app',
              titleHtml: 'Connect a temporary test inbox on Testmail.app',
              leadHtml: `${escapeHtml(context.agent)} needs your Testmail.app namespace and API key to ${escapeHtml(context.purpose ?? 'check signup, password-reset, and notification emails in non-production tests')}.`,
              rows: [...contextRows(context), ...(initialNamespace ? [['Namespace', initialNamespace] as [string, string]] : [])],
              link: {
                url: TESTMAIL_CONSOLE_URL,
                label: 'Open Testmail.app console',
                hintHtml: 'Sign in (Free Forever includes 100 emails/month, 1-day retention, and unlimited addresses with zero DNS changes), then copy your <strong>Namespace</strong> and <strong>API Key</strong> below.',
              },
              extraInput: {
                name: 'namespace',
                label: 'Testmail namespace',
                placeholder: 'Testmail namespace (for example abc12)',
                missing: 'Enter the Namespace shown in your Testmail.app console.',
                ...(initialNamespace ? { value: initialNamespace } : {}),
              },
              input: {
                label: 'Testmail API key',
                placeholder: 'Paste your Testmail.app API key',
                button: 'Connect',
                missing: 'Paste the API key shown in your Testmail.app console.',
              },
              done: {
                title: 'Testmail.app is connected',
                note: 'Your API key is stored encrypted on this computer, not in your app\'s files.',
              },
              agent: context.agent,
              checkedAgainst: 'api.testmail.app',
              storedWhere: 'Saved encrypted on this computer',
            },
          });

          if (result.status === 'connected') {
            completedConnects.delete(pageKey);
            return {
              ...result,
              connectedHint: connectedHintFor(result.scope),
              connectedNext: ['hv_logs'],
            };
          }
          return result;
        },
      },
    ],
    logSources: [
      {
        name: 'test-inbox',
        description: 'non-production Testmail.app test emails with extracted verification links',
        options: {
          tag: z.string().trim().min(1).max(64).optional().describe('source=test-inbox only: inbox tag matching {namespace}.{tag}@inbox.testmail.app.'),
          namespace: z.string().trim().min(1).max(32).optional().describe('source=test-inbox only: Testmail.app namespace (auto-selected when one connection exists).'),
          waitSeconds: z.number().int().min(0).max(45).optional().describe('source=test-inbox only: wait up to 45s for a matching test email via Testmail livequery (default 0).'),
        },
        read: (ctx, input) => readTestInboxEmails(ctx, {
          project: input.project,
          env: input.env,
          since: input.since,
          until: input.until,
          limit: input.limit,
          tag: typeof input.options.tag === 'string' ? input.options.tag : undefined,
          namespace: typeof input.options.namespace === 'string' ? input.options.namespace : undefined,
          waitSeconds: typeof input.options.waitSeconds === 'number' ? input.options.waitSeconds : undefined,
        }),
      },
    ],
    skill: [
      'Use Testmail.app for temporary non-production email testing (signup, password reset, and notification flows) without changing DNS/MX records:',
      '1. Connect once via `hv_connections provider="testmail" action="connect"` (Free Forever tier: 100 emails/month, 1-day retention, unlimited `<namespace>.<tag>@inbox.testmail.app` catch-all addresses).',
      '2. Trigger your non-production flow against `<namespace>.<tag>@inbox.testmail.app` using a unique per-run tag (for example `signup-42`).',
      '3. Read received emails and extracted links via `hv_logs source="test-inbox" tag="signup-42" since="<iso-start>" waitSeconds=30` (refused when `env` is not explicitly `production: false`).',
      '4. For automated GitHub Actions staging smoke tests, declare `TESTMAIL_API_KEY` as a `delegated` secret targeted at `githubActions: { environments: ["staging"] }`.',
    ].join('\n'),
  });
}

export default createTestmailPlugin;
