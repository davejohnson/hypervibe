import type {
  ConnectContext,
  HypervibePlugin,
  HypervibePluginSdk,
  PluginConnectContext,
  PluginConnectResult,
} from '@hypervibe/hypervibe/plugin';
import {
  CloudflareAdapter,
  CloudflareApiError,
  RegistrarPurchaseRejected,
  createCloudflareCredentialsSchema,
  inspectCloudflareResources,
  parseCloudflareCredentials,
} from './cloudflare.adapter.js';
import {
  CloudflareHttpDnsObserver,
  discoverCloudflareZones,
} from './cloudflare-dns-observer.js';
import {
  findCloudflareZone,
  resolveCloudflareAdapter,
  type ZoneScopeResolver,
} from './cloudflare-ops.js';
import {
  AUTHORITATIVE_CLOUDFLARE_PROVIDER_PIN,
  CLOUDFLARE_TOKEN_GUIDE,
  CLOUDFLARE_TOKEN_URLS,
  FailureDiagnosticError,
  cloudflareSetupUrl,
  cloudflareTokenForm,
  createCloudflareTransportRejection,
  fallbackZoneScopeForDomain,
} from './diagnostics.js';
import {
  CloudflareTurnstile,
  turnstileWidgetName,
} from './turnstile.client.js';

export {
  CloudflareAdapter,
  CloudflareApiError,
  CloudflareHttpDnsObserver,
  CloudflareTurnstile,
  FailureDiagnosticError,
  RegistrarPurchaseRejected,
  CLOUDFLARE_TOKEN_URLS,
  cloudflareTokenForm,
  createCloudflareCredentialsSchema,
  discoverCloudflareZones,
  findCloudflareZone,
  inspectCloudflareResources,
  parseCloudflareCredentials,
  resolveCloudflareAdapter,
  turnstileWidgetName,
};
export type {
  CloudflareAccount,
  CloudflareCredentials,
  CloudflareDnsRecord,
  CloudflareEmailRoutingAddress,
  CloudflareEmailRoutingAction,
  CloudflareEmailRoutingDnsRecord,
  CloudflareEmailRoutingDnsSettings,
  CloudflareEmailRoutingMatcher,
  CloudflareEmailRoutingRule,
  CloudflareEmailRoutingSettings,
  CloudflareRedirectRule,
  CloudflareRedirectRuleset,
  CloudflareZone,
} from './cloudflare.adapter.js';

const CLOUDFLARE_PERMISSIONS: Array<{ name: string; why: string }> = [
  { name: 'DNS: Edit', why: 'point your domain at your app' },
  { name: 'Zone and Zone Settings: Read', why: 'find the domain and check its settings' },
  { name: 'Workers Routes and Scripts: Edit', why: 'show a maintenance page and move traffic during a migration' },
  { name: 'Single Redirect: Edit', why: 'redirect one hostname to another, such as www to the main domain' },
  { name: 'Account Settings: Read', why: 'find the Cloudflare account the domain belongs to' },
];

async function checkCloudflareZoneAndWorkers(
  token: string,
  domain: string,
  zoneScopeForDomain: ZoneScopeResolver
): Promise<{ ok: true; zone: string } | { ok: false; error: string }> {
  const adapter = new CloudflareAdapter();
  let zoneName: string;
  try {
    adapter.connect({ apiToken: token });
    const zone = await findCloudflareZone(adapter, domain, zoneScopeForDomain);
    if (!zone) {
      return {
        ok: false,
        error: `That token cannot see ${zoneScopeForDomain(domain)}. In Cloudflare, edit the token and include this zone under Zone Resources.`,
      };
    }
    await adapter.listRecords(zone.id);
    zoneName = zone.name;
  } catch {
    return { ok: false, error: 'That token cannot read DNS records for this domain. Make sure it has the DNS Edit permission.' };
  }
  const workers = await adapter.observeMaintenanceEdge(domain).catch(() => undefined);
  if (!workers || /cannot manage Workers/.test(workers.reason ?? '')) {
    return {
      ok: false,
      error: 'That token cannot manage Cloudflare Workers, which Hypervibe uses for maintenance pages and moving traffic. Create it again from the button above and keep the Workers Routes and Workers Scripts permissions.',
    };
  }
  return { ok: true, zone: zoneName };
}

export function createCloudflarePlugin(sdk: HypervibePluginSdk): HypervibePlugin {
  const { z, definePlugin, escapeHtml, contextRows } = sdk;
  const zoneScopeForDomain: ZoneScopeResolver = sdk.dnsZoneScopeForDomain ?? fallbackZoneScopeForDomain;
  const credentialsSchema = createCloudflareCredentialsSchema(z);

  return definePlugin({
    apiVersion: 4,
    name: '@hypervibe/plugin-cloudflare',
    version: '0.1.0',
    description: 'Cloudflare DNS observation, Registrar, Turnstile, Email Routing, Single Redirects, and Worker-based edge maintenance.',
    providers: [
      {
        name: 'cloudflare',
        displayName: 'Cloudflare',
        category: 'dns',
        credentialsSchema,
        defaultScalarKey: 'apiToken',
        hostedMonitoring: { credentialKind: 'cloudflare-api-token', credentialKey: 'apiToken', scope: 'project' },
        localEnvInputs: [
          {
            envKey: 'CLOUDFLARE_API_TOKEN',
            credentialKeys: ['apiToken'],
            comment: 'Cloudflare API token for DNS, custom-domain, and account automation',
            connectPage: true,
          },
          {
            envKey: 'CLOUDFLARE_ACCOUNT_ID',
            credentialKeys: ['accountId'],
            comment: 'Cloudflare account ID required when the API token is account-owned',
          },
          {
            envKey: 'CLOUDFLARE_REGISTRAR_API_TOKEN',
            credentialKeys: ['registrarApiToken'],
            comment: 'Cloudflare User API Token with Registrar write permission for domain purchases',
          },
        ],
        dnsMaturity: {
          status: 'ready-for-live',
          reason: 'Pinned OpenTofu DNS configuration and scoped read-only API contracts; live DNS lifecycle remains unverified.',
        },
        lifecycle: {
          dns: { engine: 'opentofu', records: ['A', 'AAAA', 'CNAME', 'TXT', 'CAA', 'MX'] },
        },
        factory: (credentials) => {
          const parsed = parseCloudflareCredentials(credentials);
          if (!parsed.success) throw new Error(parsed.error);
          const adapter = new CloudflareAdapter();
          adapter.connect(parsed.data);
          return adapter;
        },
        inspection: {
          resources: ['zone', 'dns', 'account', 'email-routing'],
          defaultResource: 'zone',
          selectors: {
            zone: { mode: 'provider-resource', optional: ['project', 'scope', 'id', 'name', 'limit'], mutuallyExclusive: [['id', 'name']], list: true, collectionKey: 'zones' },
            dns: { mode: 'provider-resource', required: ['scope'], optional: ['project', 'id', 'name', 'limit'], mutuallyExclusive: [['id', 'name']], list: true, collectionKey: 'records' },
            account: { mode: 'provider-resource', optional: ['project', 'scope', 'limit'], list: true, collectionKey: 'accounts' },
            'email-routing': { mode: 'provider-resource', required: ['scope'], optional: ['project', 'limit'], list: true },
          },
          inspect: (adapter, request) => inspectCloudflareResources(adapter as CloudflareAdapter, request),
        },
        guidance: {
          setupMethod: 'prefilled',
          displayName: 'Cloudflare',
          tokenType: 'Cloudflare User API Token as apiToken for simple DNS, custom domains, email routing, and Registrar/domain purchase; or Cloudflare Account API Token as apiToken for durable DNS, custom domains, and email routing automation, with a separate User API Token only when that account-token setup also buys domains',
          setupUrl: CLOUDFLARE_TOKEN_URLS.user,
          setupDocsUrl: CLOUDFLARE_TOKEN_GUIDE,
          setupUrls: [
            {
              label: 'Create pre-filled User API Token for DNS/custom domains; add optional Registrar or email permissions below',
              url: CLOUDFLARE_TOKEN_URLS.user,
            },
            {
              label: 'Create pre-filled Account API Token for durable DNS/custom-domain automation; add optional email permissions below',
              url: CLOUDFLARE_TOKEN_URLS.account,
            },
          ],
          permissions: [
            `For the simplest setup, create a Cloudflare User API Token from the pre-filled Hypervibe template at ${CLOUDFLARE_TOKEN_URLS.user} and map it as apiToken/CLOUDFLARE_API_TOKEN. That one token can manage DNS and custom domains; add the optional permissions below for email routing or Registrar.`,
            `For durable team/service automation that should not be tied to one user, create a Cloudflare Account API Token from the pre-filled Hypervibe template at ${CLOUDFLARE_TOKEN_URLS.account} and map it as apiToken/CLOUDFLARE_API_TOKEN plus accountId/CLOUDFLARE_ACCOUNT_ID.`,
            'For DNS/custom domains with either token type: grant Zone -> Zone -> Read.',
            'For DNS/custom domains with either token type: grant Zone -> DNS -> Edit.',
            'For maintenance pages and traffic changes during migrations, the template includes Zone -> Workers Routes -> Edit and Account -> Workers Scripts -> Edit.',
            'For canonical hostname redirects (such as www to apex): grant Zone -> Single Redirect -> Edit (included in the pre-filled Hypervibe token template).',
            'For Railway/custom-domain verification and some zone lookups: grant Zone -> Zone Settings -> Read or Edit.',
            'For DNS/custom domains with either token type: Zone Resources must be Include -> Specific zone -> the target domain, for example hlspropertycare.com.',
            'For account-scoped permissions: Account Resources must be Include -> Specific account -> the target account. If the template selects all accounts or zones, narrow both selectors before creating the token.',
            'For email routing only: grant Zone -> Zone Settings -> Edit (to enable Email Routing DNS), Zone -> Email Routing Rules -> Edit, and Account -> Email Routing Addresses -> Edit.',
            'For Turnstile widgets only: grant Account -> Turnstile -> Edit, with Account Resources including the account declared in the environment\'s turnstile settings.',
            'For accountId auto-resolution: grant Account -> Account Settings -> Read; otherwise pass accountId/CLOUDFLARE_ACCOUNT_ID explicitly.',
            'For Registrar/domain purchase: grant Registrar write permissions on a Cloudflare User API Token. If apiToken is already that User API Token, no second token is needed. If apiToken is an Account API Token, add a User API Token as registrarApiToken/CLOUDFLARE_REGISTRAR_API_TOKEN because Account API Tokens cannot be used for Registrar.',
          ],
          credentialExample: 'single User API Token: hv_connections provider="cloudflare" scope="example.com" credentialsRef="dotenv:/absolute/path/.env" credentialsMap={"apiToken":"CLOUDFLARE_API_TOKEN","accountId":"CLOUDFLARE_ACCOUNT_ID"}; account-token setup that also buys domains: hv_connections provider="cloudflare" scope="example.com" credentialsRef="dotenv:/absolute/path/.env" credentialsMap={"apiToken":"CLOUDFLARE_API_TOKEN","accountId":"CLOUDFLARE_ACCOUNT_ID","registrarApiToken":"CLOUDFLARE_REGISTRAR_API_TOKEN"}',
          notes: [
            `Create user tokens with ${CLOUDFLARE_TOKEN_URLS.user} or account tokens with ${CLOUDFLARE_TOKEN_URLS.account}. Both links pre-fill the token name, Zone Read, Zone Settings Read, DNS Edit, Workers Routes Edit, Workers Scripts Edit, Single Redirect Edit and Account Settings Read.`,
            'User API Tokens are fine for DNS, custom domains, and email routing, and are the simplest path when Hypervibe may also register domains. New user tokens use the documented cfut_ prefix.',
            'Account API Tokens are for durable service-principal style automation that should survive an individual user leaving the account. New account tokens use the documented cfat_ prefix (older tokens are unprefixed and still work). Cloudflare lists Registrar as NOT supported by Account API Tokens, so account-token setups need a User API Token only for Registrar/domain purchase.',
            'If the spec does not purchase/register domains, omit registrarApiToken. If apiToken is a User API Token with Registrar permissions, omit registrarApiToken even when registering domains.',
            'For either token type, review the pre-filled permissions and narrow resources to the intended account and zone before creating it. Cloudflare does not document template keys for Hypervibe\'s optional Email Routing, Load Balancing, or Registrar permissions, so add those manually only when the spec needs them. Cloudflare token verification only proves the token is active, not that it has these permissions — missing permissions surface at plan/apply time.',
            'Use the token secret itself as apiToken/CLOUDFLARE_API_TOKEN; do not use the token name or token id. Do not use the legacy Global API Key.',
          ],
        },
        connect: async (
          ctx: PluginConnectContext,
          params: { scope?: string; context?: Partial<ConnectContext>; waitMs?: number; openBrowser?: (url: string) => void }
        ): Promise<PluginConnectResult> => {
          const rawScope = params.scope?.trim();
          if (!rawScope) {
            return {
              status: 'failed',
              provider: 'cloudflare',
              scope: '',
              message: 'action="connect" with provider="cloudflare" requires scope set to the domain to manage.',
            };
          }
          const domain = rawScope.toLowerCase();
          const scope = zoneScopeForDomain(domain);
          const context: ConnectContext = { ...params.context, agent: params.context?.agent ?? ctx.requestingAgent() };
          const zone = escapeHtml(scope);
          const setupUrl = sdk.connectionSetupUrl
            ? sdk.connectionSetupUrl(CLOUDFLARE_TOKEN_URLS.user, { project: context.project, scope: domain })
            : cloudflareSetupUrl('user', { project: context.project, scope: domain });

          const result = await ctx.servePastePage({
            provider: 'cloudflare',
            scope,
            setupScope: domain,
            context,
            requiredCredentialKeys: ['apiToken'],
            ...(params.waitMs !== undefined ? { waitMs: params.waitMs } : {}),
            ...(params.openBrowser ? { openBrowser: params.openBrowser } : {}),
            accept: async (token: string) => {
              let verifiedZone = scope;
              let extraRan = false;
              let extraError: string | undefined;
              const saved = await ctx.saveVerifiedConnection({
                provider: 'cloudflare',
                scope,
                credentials: { apiToken: token },
                credentialsSource: 'local-connect-page',
                verifyExtra: async () => {
                  extraRan = true;
                  const checked = await checkCloudflareZoneAndWorkers(token, domain, zoneScopeForDomain);
                  if (!checked.ok) {
                    extraError = checked.error;
                    return checked;
                  }
                  verifiedZone = checked.zone;
                  return { ok: true as const };
                },
              });
              if (!saved.ok) {
                if (extraError) return { ok: false as const, error: extraError };
                if (extraRan) return { ok: false as const, error: saved.error || 'Hypervibe could not save the connection. Try again.' };
                return {
                  ok: false as const,
                  error: 'Cloudflare did not accept that token. Copy it again from Cloudflare and paste the whole value.',
                };
              }
              return { ok: true as const, scope, message: `Hypervibe can now manage DNS for ${verifiedZone}.` };
            },
            spec: {
              tabTitle: 'Connect Cloudflare',
              eyebrow: 'Connect Cloudflare',
              titleHtml: `Let Hypervibe manage <span class="nowrap">${zone}</span> on Cloudflare`,
              leadHtml: `${escapeHtml(context.agent)} needs a Cloudflare token to ${escapeHtml(context.purpose ?? `manage DNS and traffic for ${domain}`)}.`,
              rows: [...contextRows(context), ['Domain', domain]],
              link: {
                url: setupUrl,
                label: "Open Cloudflare's token form",
                hintHtml: `1. Under <strong>Account Resources</strong>, pick <em>Include → Specific account → your account</em> (or leave your account selected).<br>2. Under <strong>Zone Resources</strong>, pick <em>Include → Specific zone → <strong>${zone}</strong></em>.<br>3. Click <strong>Continue to summary → Create Token</strong>, then paste the token below.<br><strong>Permissions:</strong> pre-selected; keep them all (${CLOUDFLARE_PERMISSIONS.map((entry) => escapeHtml(entry.name)).join(', ')}).`,
              },
              input: {
                label: 'Cloudflare API token',
                placeholder: 'Paste your Cloudflare token',
                button: 'Connect',
                missing: 'Paste the token Cloudflare showed you.',
              },
              details: {
                summary: 'What this token can do',
                items: CLOUDFLARE_PERMISSIONS,
                note: 'Revoke it any time under My Profile → API Tokens.',
              },
              done: {
                title: 'Cloudflare is connected',
                note: 'The token is stored encrypted on this computer.',
              },
              agent: context.agent,
              checkedAgainst: scope,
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
    cloudflareIntegration: {
      provider: 'cloudflare',
      packageName: '@hypervibe/plugin-cloudflare',
      providerPin: AUTHORITATIVE_CLOUDFLARE_PROVIDER_PIN,
      registrar(ctx, scopeHint) {
        const resolved = resolveCloudflareAdapter(ctx, scopeHint, zoneScopeForDomain);
        if ('error' in resolved) return resolved;
        const { adapter } = resolved;
        return {
          transport: {
            resolveAccountId: (explicitAccountId) => adapter.resolveAccountId(explicitAccountId),
            async searchDomains(params) {
              const accountId = await adapter.resolveAccountId(params.accountId);
              return adapter.searchRegistrarDomains({ accountId, query: params.query });
            },
            checkDomains: (accountId, domains) => adapter.checkRegistrarDomains(accountId, domains),
            async createRegistration(accountId, domainName, options) {
              try {
                return await adapter.createRegistrarRegistration(accountId, {
                  domainName,
                  ...(options.years !== undefined ? { years: options.years } : {}),
                  ...(options.autoRenew !== undefined ? { autoRenew: options.autoRenew } : {}),
                  ...(options.privacyMode !== undefined ? { privacyMode: options.privacyMode } : {}),
                });
              } catch (error) {
                if (error instanceof RegistrarPurchaseRejected) {
                  return createCloudflareTransportRejection({
                    kind: 'registrar_purchase_rejected',
                    message: error.message,
                    httpStatus: error.status,
                  });
                }
                throw error;
              }
            },
            getRegistrationStatus: (accountId, domainName) => adapter.getRegistrarRegistrationStatus(accountId, domainName),
            hasActiveRegistration: (accountId, domainName) => adapter.hasActiveRegistrarRegistration(accountId, domainName),
          },
        };
      },
      dnsObservation: {
        discoverZones: ({ name, token, accountId, signal }) => discoverCloudflareZones({ name, token, accountId, signal }),
        observeZone: (zone, token, fetchImpl) => new CloudflareHttpDnsObserver(zone, token, fetchImpl).observeZone(),
        observeRecordSets: (zone, token, name, type, fetchImpl) =>
          new CloudflareHttpDnsObserver(zone, token, fetchImpl).observeRecordSets(name, type),
      },
      turnstile: {
        listWidgets: (accountId, token) => new CloudflareTurnstile(accountId, token).list(),
        getWidgetPair: (accountId, siteKey, token) => new CloudflareTurnstile(accountId, token).pair(siteKey),
      },
      emailRouting: {
        findZone: async ({ domain, token, accountId }) => {
          const adapter = new CloudflareAdapter();
          adapter.connect({ apiToken: token, ...(accountId ? { accountId } : {}) });
          return findCloudflareZone(adapter, domain, zoneScopeForDomain);
        },
        listDnsRecords: async ({ zoneId, token, accountId }) => {
          const adapter = new CloudflareAdapter();
          adapter.connect({ apiToken: token, ...(accountId ? { accountId } : {}) });
          return adapter.listDnsRecords(zoneId);
        },
        getSettings: async ({ zoneId, token, accountId }) => {
          const adapter = new CloudflareAdapter();
          adapter.connect({ apiToken: token, ...(accountId ? { accountId } : {}) });
          return adapter.getEmailRoutingSettings(zoneId);
        },
        listAddresses: async ({ accountId, token }) => {
          const adapter = new CloudflareAdapter();
          adapter.connect({ apiToken: token, accountId });
          return adapter.listEmailRoutingAddresses(accountId);
        },
        listRules: async ({ zoneId, token, accountId }) => {
          const adapter = new CloudflareAdapter();
          adapter.connect({ apiToken: token, ...(accountId ? { accountId } : {}) });
          return adapter.listEmailRoutingRules(zoneId);
        },
        getCatchAll: async ({ zoneId, token, accountId }) => {
          const adapter = new CloudflareAdapter();
          adapter.connect({ apiToken: token, ...(accountId ? { accountId } : {}) });
          return adapter.getEmailRoutingCatchAll(zoneId);
        },
      },
      domainRedirects: {
        findZone: async ({ zoneName, token, accountId }) => {
          const adapter = new CloudflareAdapter();
          adapter.connect({ apiToken: token, ...(accountId ? { accountId } : {}) });
          return findCloudflareZone(adapter, zoneName, zoneScopeForDomain);
        },
        observeZoneRedirects: async ({ zoneId, token, accountId }) => {
          const adapter = new CloudflareAdapter();
          adapter.connect({ apiToken: token, ...(accountId ? { accountId } : {}) });
          const [dnsRecords, ruleset] = await Promise.all([
            adapter.listDnsRecords(zoneId),
            adapter.getDynamicRedirectRuleset(zoneId),
          ]);
          return { dnsRecords, ruleset };
        },
      },
      edge(ctx, scopeHint) {
        const resolved = resolveCloudflareAdapter(ctx, scopeHint, zoneScopeForDomain);
        if ('error' in resolved) return resolved;
        return { transport: resolved.adapter, scope: resolved.scope };
      },
      async observeWebDomainPosture(ctx, { hostname, connectionScope, zoneScope }) {
        const resolved = resolveCloudflareAdapter(ctx, connectionScope ?? hostname, zoneScopeForDomain);
        if ('error' in resolved) {
          return {
            error: resolved.error,
            diagnostic: {
              category: 'authorization',
              provider: 'cloudflare',
              operation: 'observe_domain_drift',
            },
          };
        }
        const observed = await resolved.adapter.inspectWebDomainProxyAndSsl(hostname, zoneScope);
        return {
          hostname: observed.hostname,
          zoneId: observed.zoneId,
          zoneName: observed.zoneName,
          proxied: observed.proxied,
          sslMode: observed.sslMode,
          dnsUrl: observed.dnsUrl,
          sslUrl: observed.sslUrl,
          ...(observed.sslDiagnostic ? { sslDiagnostic: observed.sslDiagnostic } : {}),
        };
      },
    },
    skill: [
      'Use `@hypervibe/plugin-cloudflare` for Cloudflare DNS, Registrar, Turnstile, Email Routing, Single Redirects, and Worker-based edge maintenance:',
      '1. Connect with `hv_connections provider="cloudflare" scope="<domain>" action="connect"` (browser paste page with pre-filled permissions) or via a `.env` reference.',
      '2. Declare Cloudflare DNS (`dns.provider: "cloudflare"`), `domainRedirects`, `turnstile`, `email.forwarding`, `domainRegistration`, or edge maintenance in `hv_spec`, then converge via `hv_plan` and `hv_apply`.',
      '3. Inspect zones, DNS records, accounts, or email routing with `hv_inspect provider="cloudflare"`.',
    ].join('\n'),
  });
}

export default createCloudflarePlugin;
