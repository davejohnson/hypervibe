import { failureDiagnostic } from '../../../domain/errors/failure-diagnostic.js';
import {
  AUTHORITATIVE_CLOUDFLARE_PROVIDER_PIN,
  createCloudflareTransportRejection,
} from '../../../domain/plan/cloudflare-plugin.contract.js';
import type { DnsZoneIdentity } from '../../../domain/ports/dns.port.js';
import {
  registerBuiltinCloudflareIntegration,
  type CloudflareIntegrationHandler,
} from '../../../domain/registry/cloudflare-integration.registry.js';
import { normalizeDnsName } from '../../dns/public-dns.client.js';
import { HttpDnsObserver, textValue } from '../../dns-observation/http-observer.js';
import { check, object, pages, readJson } from '../../runtime-observation/read.js';

function rows(value: unknown): Record<string, unknown>[] {
  check(Array.isArray(value) && value.length <= 100);
  return value.map(object);
}

/**
 * Temporary built-in Cloudflare integration bridge (PRs 3–5).
 * Routes core zone discovery, drift posture, and future Registrar/Turnstile/Email/Redirect
 * transports through `cloudflare-integration.registry.ts` so every caller is plugin-ready
 * before PR 6 moves the implementation into `@hypervibe/plugin-cloudflare` and deletes this file.
 */
export function createBuiltinCloudflareIntegration(): CloudflareIntegrationHandler {
  return {
    owner: 'builtin:cloudflare',
    providerPin: AUTHORITATIVE_CLOUDFLARE_PROVIDER_PIN,
    async registrar(scopeHint) {
      const cloudflareOps = await import('../../../domain/services/cloudflare-ops.service.js');
      const resolved = cloudflareOps.getCloudflareAdapter(scopeHint);
      if ('error' in resolved) {
        return { error: resolved.error, connectionMissing: true as const };
      }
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
              const { RegistrarPurchaseRejected } = await import('./cloudflare.adapter.js');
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
      async discoverZones({ name, token, accountId, signal }) {
        const candidates: Array<DnsZoneIdentity & { listedNativeId?: string }> = [];
        const add = (zoneId: string, scope: DnsZoneIdentity['scope']) => {
          check(candidates.length < 20 && !candidates.some((zone) => zone.zoneId === zoneId));
          candidates.push({ provider: 'cloudflare', zoneId, zoneName: name, scope });
        };
        let totalCloudflareZones: number | undefined;
        await pages(async (cursor) => {
          signal.throwIfAborted();
          const page = Number(cursor ?? '1');
          const url = new URL('https://api.cloudflare.com/client/v4/zones');
          url.search = new URLSearchParams({ name, per_page: '50', page: String(page) }).toString();
          if (accountId) url.searchParams.set('account.id', textValue(accountId));
          const data = await readJson(url.href, token, undefined, signal);
          check(data.success === true);
          const info = object(data.result_info);
          const zones = rows(data.result);
          const total = info.total_count;
          check(
            info.page === page
            && info.per_page === 50
            && typeof total === 'number'
            && Number.isSafeInteger(total)
            && total >= 0
            && (totalCloudflareZones === undefined || total === totalCloudflareZones)
            && (info.total_pages === Math.ceil(total / 50) || (total === 0 && info.total_pages === 1))
            && zones.length === Math.min(50, total - (page - 1) * 50)
          );
          totalCloudflareZones = total;
          for (const zone of zones) {
            check(normalizeDnsName(textValue(zone.name)) === name);
            const id = textValue(zone.id);
            const zoneAccountId = textValue(object(zone.account).id);
            check(/^[a-f0-9]{32}$/.test(id) && /^[a-f0-9]{32}$/.test(zoneAccountId) && (!accountId || zoneAccountId === accountId));
            add(id, { accountId: zoneAccountId });
          }
          return page < Number(info.total_pages) ? String(page + 1) : undefined;
        });
        return candidates;
      },
      observeZone(zone, token, fetchImpl) {
        return new HttpDnsObserver(zone, token, fetchImpl).observeZone();
      },
      observeRecordSets(zone, token, name, type, fetchImpl) {
        return new HttpDnsObserver(zone, token, fetchImpl).observeRecordSets(name, type);
      },
    },
    turnstile: {
      async listWidgets(accountId, token) {
        const { CloudflareTurnstile } = await import('./turnstile.client.js');
        return new CloudflareTurnstile(accountId, token).list();
      },
      async getWidgetPair(accountId, siteKey, token) {
        const { CloudflareTurnstile } = await import('./turnstile.client.js');
        return new CloudflareTurnstile(accountId, token).pair(siteKey);
      },
    },
    emailRouting: {
      async findZone({ domain, token, accountId }) {
        const [{ CloudflareAdapter }, { findCloudflareZone }] = await Promise.all([
          import('./cloudflare.adapter.js'),
          import('../../../domain/services/cloudflare-ops.service.js'),
        ]);
        const adapter = new CloudflareAdapter();
        adapter.connect({ apiToken: token, ...(accountId ? { accountId } : {}) });
        return findCloudflareZone(adapter, domain);
      },
      async listDnsRecords({ zoneId, token, accountId }) {
        const { CloudflareAdapter } = await import('./cloudflare.adapter.js');
        const adapter = new CloudflareAdapter();
        adapter.connect({ apiToken: token, ...(accountId ? { accountId } : {}) });
        return adapter.listDnsRecords(zoneId);
      },
      async getSettings({ zoneId, token, accountId }) {
        const { CloudflareAdapter } = await import('./cloudflare.adapter.js');
        const adapter = new CloudflareAdapter();
        adapter.connect({ apiToken: token, ...(accountId ? { accountId } : {}) });
        return adapter.getEmailRoutingSettings(zoneId);
      },
      async listAddresses({ accountId, token }) {
        const { CloudflareAdapter } = await import('./cloudflare.adapter.js');
        const adapter = new CloudflareAdapter();
        adapter.connect({ apiToken: token, accountId });
        return adapter.listEmailRoutingAddresses(accountId);
      },
      async listRules({ zoneId, token, accountId }) {
        const { CloudflareAdapter } = await import('./cloudflare.adapter.js');
        const adapter = new CloudflareAdapter();
        adapter.connect({ apiToken: token, ...(accountId ? { accountId } : {}) });
        return adapter.listEmailRoutingRules(zoneId);
      },
      async getCatchAll({ zoneId, token, accountId }) {
        const { CloudflareAdapter } = await import('./cloudflare.adapter.js');
        const adapter = new CloudflareAdapter();
        adapter.connect({ apiToken: token, ...(accountId ? { accountId } : {}) });
        return adapter.getEmailRoutingCatchAll(zoneId);
      },
    },
    async resolveEmailSession(scopeHints) {
      const [{ ConnectionRepository }, { getSecretStore }, { formatConnectionGuidance }] = await Promise.all([
        import('../../db/repositories/connection.repository.js'),
        import('../../secrets/secret-store.js'),
        import('../../../domain/services/connection-guidance.js'),
      ]);
      const connection = new ConnectionRepository().findBestMatchFromHints('cloudflare', scopeHints);
      if (!connection) {
        return {
          error: `No Cloudflare connection found. ${formatConnectionGuidance('cloudflare', { scope: scopeHints[0] })}`,
          connectionMissing: true as const,
        };
      }
      let credentials: { apiToken?: string; accountId?: string };
      try {
        credentials = getSecretStore().decryptObject<{ apiToken?: string; accountId?: string }>(connection.credentialsEncrypted);
      } catch {
        return {
          error: 'Saved Cloudflare connection could not be decrypted. Reconnect it before continuing.',
          unreadable: true as const,
        };
      }
      if (!credentials.apiToken) {
        return {
          error: 'Saved Cloudflare connection is missing an API token. Reconnect it before continuing.',
          unreadable: true as const,
        };
      }
      const self = createBuiltinCloudflareIntegration();
      return {
        transport: self.emailRouting!,
        token: credentials.apiToken,
        ...(credentials.accountId ? { accountId: credentials.accountId } : {}),
      };
    },
    domainRedirects: {
      async findZone({ zoneName, token, accountId }) {
        const [{ CloudflareAdapter }, { findCloudflareZone }] = await Promise.all([
          import('./cloudflare.adapter.js'),
          import('../../../domain/services/cloudflare-ops.service.js'),
        ]);
        const adapter = new CloudflareAdapter();
        adapter.connect({ apiToken: token, ...(accountId ? { accountId } : {}) });
        return findCloudflareZone(adapter, zoneName);
      },
      async observeZoneRedirects({ zoneId, token, accountId }) {
        const { CloudflareAdapter } = await import('./cloudflare.adapter.js');
        const adapter = new CloudflareAdapter();
        adapter.connect({ apiToken: token, ...(accountId ? { accountId } : {}) });
        const [dnsRecords, ruleset] = await Promise.all([
          adapter.listDnsRecords(zoneId),
          adapter.getDynamicRedirectRuleset(zoneId),
        ]);
        return { dnsRecords, ruleset };
      },
    },
    async edge(scopeHint) {
      const cloudflareOps = await import('../../../domain/services/cloudflare-ops.service.js');
      const resolved = cloudflareOps.getCloudflareAdapter(scopeHint);
      if ('error' in resolved) {
        return { error: resolved.error, connectionMissing: true as const };
      }
      return { transport: resolved.adapter, scope: resolved.scope };
    },
    async observeWebDomainPosture({ hostname, connectionScope, zoneScope }) {
      const cloudflareOps = await import('../../../domain/services/cloudflare-ops.service.js');
      const cloudflare = cloudflareOps.getCloudflareAdapter(connectionScope ?? hostname);
      if ('error' in cloudflare) {
        return {
          error: cloudflare.error,
          diagnostic: failureDiagnostic({
            category: 'authorization',
            provider: 'cloudflare',
            operation: 'observe_domain_drift',
          }),
        };
      }
      if (typeof cloudflare.adapter.inspectWebDomainProxyAndSsl !== 'function') {
        return undefined;
      }
      const observed = await cloudflare.adapter.inspectWebDomainProxyAndSsl(hostname, zoneScope);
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
  };
}

export function registerBuiltinCloudflareBridge(): void {
  registerBuiltinCloudflareIntegration(createBuiltinCloudflareIntegration());
}

registerBuiltinCloudflareBridge();
