import type { PluginConnectionSummary, PluginReadContext } from '@hypervibe/hypervibe/plugin';
import {
  CloudflareAdapter,
  type CloudflareCredentials,
  type CloudflareZone,
} from './cloudflare.adapter.js';
import { fallbackZoneScopeForDomain, normalizeDomainName } from './diagnostics.js';

export type ZoneScopeResolver = (domain: string) => string;

export async function findCloudflareZone(
  adapter: CloudflareAdapter,
  domain: string,
  zoneScopeForDomain: ZoneScopeResolver = fallbackZoneScopeForDomain
): Promise<CloudflareZone | null> {
  const normalizedDomain = normalizeDomainName(domain);
  const direct = await adapter.findZoneByName(normalizedDomain);
  if (direct) return direct;
  const zoneScope = zoneScopeForDomain(normalizedDomain);
  if (zoneScope !== normalizedDomain) {
    const byScope = await adapter.findZoneByName(zoneScope);
    if (byScope) return byScope;
  }
  return null;
}

function pickBestConnection(
  pool: PluginConnectionSummary[],
  scopeHints: string[]
): PluginConnectionSummary | undefined {
  for (const hint of scopeHints) {
    const exact = pool.find((entry) => entry.scope === hint);
    if (exact) return exact;
  }
  for (const hint of scopeHints) {
    const wildcard = pool.find((entry) => entry.scope?.endsWith('/*') && hint.startsWith(entry.scope.slice(0, -1)));
    if (wildcard) return wildcard;
  }
  return pool.find((entry) => entry.scope === null);
}

/**
 * Resolve a verified, connected CloudflareAdapter through the host-owned
 * provider-scoped PluginReadContext. A zone-scoped connection (example.com)
 * satisfies subdomain hints (app.example.com).
 */
export function resolveCloudflareAdapter(
  ctx: PluginReadContext,
  scopeHint?: string,
  zoneScopeForDomain: ZoneScopeResolver = fallbackZoneScopeForDomain
): { adapter: CloudflareAdapter; scope: string | null } | { error: string; connectionMissing?: true; unreadable?: true } {
  const trimmed = scopeHint?.trim();
  const scopeHints = trimmed
    ? [...new Set([trimmed, zoneScopeForDomain(normalizeDomainName(trimmed))].filter(Boolean))]
    : [];
  const all = ctx.listConnections('cloudflare');
  const verified = all.filter((entry) => entry.status === 'verified');
  const chosen = pickBestConnection(verified, scopeHints);

  if (chosen) {
    const decrypted = ctx.decryptConnection<CloudflareCredentials>(chosen);
    if (decrypted.kind !== 'ok' || !decrypted.credentials.apiToken) {
      return {
        error: 'Saved Cloudflare connection could not be decrypted. Reconnect it before continuing.',
        unreadable: true,
      };
    }
    const adapter = new CloudflareAdapter();
    adapter.connect(decrypted.credentials);
    return { adapter, scope: chosen.scope };
  }

  const unverified = pickBestConnection(all, scopeHints);
  if (unverified) {
    return {
      error: ctx.connectionVerificationMessage(unverified),
      connectionMissing: true,
    };
  }

  const fallback = ctx.resolveVerifiedConnection<CloudflareCredentials>('cloudflare', trimmed);
  if (fallback.kind === 'ok') {
    const adapter = new CloudflareAdapter();
    adapter.connect(fallback.credentials);
    return { adapter, scope: fallback.connection.scope };
  }
  if (fallback.kind === 'unreadable') {
    return { error: fallback.error, unreadable: true };
  }
  return { error: fallback.error, connectionMissing: true };
}
