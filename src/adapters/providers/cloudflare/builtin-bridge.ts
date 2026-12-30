import { failureDiagnostic } from '../../../domain/errors/failure-diagnostic.js';
import { AUTHORITATIVE_CLOUDFLARE_PROVIDER_PIN } from '../../../domain/plan/cloudflare-plugin.contract.js';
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
      observeZone(zone, token) {
        return new HttpDnsObserver(zone, token).observeZone();
      },
      observeRecordSets(zone, token, name, type) {
        return new HttpDnsObserver(zone, token).observeRecordSets(name, type);
      },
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
