import type { Environment } from '../domain/entities/environment.entity.js';
import type { EnvironmentSpec } from '../domain/spec/spec.schema.js';
import { getCloudflareAdapter } from '../domain/services/cloudflare-ops.service.js';

export interface CloudflareDomainDriftCheck {
  hostname: string;
  zoneName: string;
  proxied: boolean | null;
  sslMode: 'off' | 'flexible' | 'full' | 'strict' | 'unknown';
  dnsUrl: string;
  sslUrl: string;
}

export interface CloudflareDomainDriftResult {
  warnings: string[];
  checks: CloudflareDomainDriftCheck[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function recordedProxiedForDomain(environment: Environment | null | undefined, hostname: string): boolean | undefined {
  const domainDns = asRecord(environment?.platformBindings?.domainDns);
  if (!domainDns) return undefined;
  const boundName = typeof domainDns.name === 'string' ? domainDns.name.trim().toLowerCase().replace(/\.$/, '') : '';
  if (boundName !== hostname.trim().toLowerCase().replace(/\.$/, '')) return undefined;
  return typeof domainDns.proxied === 'boolean' ? domainDns.proxied : undefined;
}

function hasCloudflareDnsBinding(environment: Environment | null | undefined): boolean {
  const bindings = environment?.platformBindings;
  if (!bindings) return false;
  const domainDns = asRecord(bindings.domainDns);
  if (domainDns && (typeof domainDns.zoneId === 'string' || typeof domainDns.proxied === 'boolean')) return true;
  for (const [key, value] of Object.entries(bindings)) {
    if (!key.startsWith('dnsEngine')) continue;
    const zone = asRecord(asRecord(value)?.zone);
    if (zone?.provider === 'cloudflare') return true;
  }
  return false;
}

interface CloudflareDriftTarget {
  hostname: string;
  connectionScope?: string;
  zoneScope?: { zoneId: string; zoneName?: string; accountId?: string };
}

function managedCloudflareProxyTargets(
  envSpec: EnvironmentSpec,
  environment?: Environment | null
): CloudflareDriftTarget[] {
  const targets = new Map<string, CloudflareDriftTarget>();
  const add = (host: string, dns?: EnvironmentSpec['dns']) => {
    const normalized = host.trim().toLowerCase().replace(/\.$/, '');
    targets.set(normalized, {
      hostname: normalized,
      ...(dns?.connectionScope ? { connectionScope: dns.connectionScope } : {}),
      ...(dns?.provider === 'cloudflare' && dns.zone?.id
        ? { zoneScope: { zoneId: dns.zone.id, zoneName: dns.zone.name, accountId: dns.zone.accountId } }
        : {}),
    });
  };

  if (envSpec.edgeDomain?.hostname) {
    add(envSpec.edgeDomain.hostname, envSpec.dns);
  }

  if (envSpec.domain) {
    const explicitlyOff = envSpec.dns?.policy?.proxy === 'off' || envSpec.domainProxy === false;
    const explicitlyOn = envSpec.dns?.policy?.proxy === 'on' || envSpec.domainProxy === true;
    const recordedProxied = recordedProxiedForDomain(environment, envSpec.domain);
    const usesCloudflare = envSpec.dns?.provider === 'cloudflare' || hasCloudflareDnsBinding(environment);
    // Only warn when proxying is explicitly enabled, recorded as proxied in bindings,
    // or a new Railway domain using Cloudflare's default proxy posture. Never warn on
    // healthy DNS-only AWS/Azure/Cloud Run routes or existing gray-cloud domains.
    const expectsProxied = explicitlyOn
      || recordedProxied === true
      || (envSpec.hosting.provider === 'railway' && recordedProxied !== false);

    if (usesCloudflare && !explicitlyOff && expectsProxied) {
      add(envSpec.domain, envSpec.dns);
    }
  }

  for (const extra of envSpec.domains ?? []) {
    const recordedProxied = recordedProxiedForDomain(environment, extra.domain);
    if (extra.dns?.provider === 'cloudflare' && (extra.dns.policy?.proxy === 'on' || recordedProxied === true)) {
      add(extra.domain, extra.dns);
    }
  }

  return [...targets.values()];
}

/**
 * Read-only Cloudflare proxy and SSL/TLS drift check for hv_status and hv_plan (#1222).
 * Surfaces actionable warnings when a managed Cloudflare web domain expecting proxy
 * is live as DNS-only (proxied: false) or its zone SSL/TLS encryption mode is "flexible" or "off".
 */
export async function observeCloudflareWebDomainDrift(params: {
  environmentSpec: EnvironmentSpec;
  environment?: Environment | null;
}): Promise<CloudflareDomainDriftResult> {
  const targets = managedCloudflareProxyTargets(params.environmentSpec, params.environment);
  if (targets.length === 0) return { warnings: [], checks: [] };

  const warnings: string[] = [];
  const checks: CloudflareDomainDriftCheck[] = [];
  const warnedSslZones = new Set<string>();

  const observations = await Promise.all(targets.map(async (target) => {
    try {
      const cloudflare = getCloudflareAdapter(target.connectionScope ?? target.hostname);
      if ('error' in cloudflare || typeof cloudflare.adapter.inspectWebDomainProxyAndSsl !== 'function') {
        return undefined;
      }
      return { target, observed: await cloudflare.adapter.inspectWebDomainProxyAndSsl(target.hostname, target.zoneScope) };
    } catch {
      // Read-only drift check must not crash hv_status or hv_plan when Cloudflare credentials are unreadable or API is unreachable.
      return undefined;
    }
  }));

  for (const item of observations) {
    if (!item) continue;
    const { target, observed } = item;
    checks.push({
      hostname: observed.hostname,
      zoneName: observed.zoneName,
      proxied: observed.proxied,
      sslMode: observed.sslMode,
      dnsUrl: observed.dnsUrl,
      sslUrl: observed.sslUrl,
    });

    if (observed.proxied === false) {
      const recordedProxied = recordedProxiedForDomain(params.environment, target.hostname);
      const mismatchNote = recordedProxied === true
        ? ' (even though local bindings record proxied: true)'
        : '';
      warnings.push(
        `Cloudflare DNS drift for ${observed.hostname}: live web record is DNS only (proxied: false / gray cloud)${mismatchNote} instead of Proxied (orange cloud), so traffic bypasses Cloudflare's edge and breaks maintenance pages and cutovers. Enable Proxied at ${observed.dnsUrl} or set dns.policy.proxy="on" and apply a fresh plan (or set dns.policy.proxy="off" to opt out).`
      );
    }

    if ((observed.sslMode === 'flexible' || observed.sslMode === 'off') && !warnedSslZones.has(observed.zoneId)) {
      warnedSslZones.add(observed.zoneId);
      warnings.push(
        `Cloudflare SSL/TLS drift for ${observed.zoneName}: zone encryption mode is "${observed.sslMode}" instead of "Full" or "Full (strict)", which causes redirect loops or broken HTTPS when proxied. Change SSL/TLS encryption mode at ${observed.sslUrl}.`
      );
    }
  }

  return { warnings, checks };
}
