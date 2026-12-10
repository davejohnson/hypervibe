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

function managedCloudflareProxyHostnames(
  envSpec: EnvironmentSpec,
  environment?: Environment | null
): string[] {
  const hostnames = new Set<string>();
  const add = (host: string) => hostnames.add(host.trim().toLowerCase().replace(/\.$/, ''));

  if (envSpec.edgeDomain?.hostname) {
    add(envSpec.edgeDomain.hostname);
  }

  if (envSpec.domain) {
    const explicitlyOff = envSpec.dns?.policy?.proxy === 'off' || envSpec.domainProxy === false;
    const recordedProxied = recordedProxiedForDomain(environment, envSpec.domain);
    const usesCloudflare = envSpec.dns?.provider === 'cloudflare' || hasCloudflareDnsBinding(environment);
    const isDirectGoogleOrigin = envSpec.hosting.provider === 'cloudrun'
      && !envSpec.edgeDomain
      && envSpec.dns?.policy?.proxy !== 'on'
      && envSpec.domainProxy !== true
      && recordedProxied !== true;

    if (usesCloudflare && !explicitlyOff && !isDirectGoogleOrigin) {
      add(envSpec.domain);
    }
  }

  for (const extra of envSpec.domains ?? []) {
    const explicitlyOff = extra.dns?.policy?.proxy === 'off';
    const isDirectGoogleOrigin = envSpec.hosting.provider === 'cloudrun' && extra.dns?.policy?.proxy !== 'on';
    if (extra.dns?.provider === 'cloudflare' && !explicitlyOff && !isDirectGoogleOrigin) {
      add(extra.domain);
    }
  }

  return [...hostnames];
}

/**
 * Read-only Cloudflare proxy and SSL/TLS drift check for hv_status and hv_plan (#1222).
 * Surfaces actionable warnings when a managed Cloudflare web domain is live as DNS-only
 * (proxied: false) or its zone SSL/TLS encryption mode is "flexible" or "off".
 */
export async function observeCloudflareWebDomainDrift(params: {
  environmentSpec: EnvironmentSpec;
  environment?: Environment | null;
}): Promise<CloudflareDomainDriftResult> {
  const hostnames = managedCloudflareProxyHostnames(params.environmentSpec, params.environment);
  if (hostnames.length === 0) return { warnings: [], checks: [] };

  const warnings: string[] = [];
  const checks: CloudflareDomainDriftCheck[] = [];
  const warnedSslZones = new Set<string>();

  for (const hostname of hostnames) {
    const cloudflare = getCloudflareAdapter(hostname);
    if ('error' in cloudflare || typeof cloudflare.adapter.inspectWebDomainProxyAndSsl !== 'function') {
      continue;
    }
    try {
      const observed = await cloudflare.adapter.inspectWebDomainProxyAndSsl(hostname);
      checks.push({
        hostname: observed.hostname,
        zoneName: observed.zoneName,
        proxied: observed.proxied,
        sslMode: observed.sslMode,
        dnsUrl: observed.dnsUrl,
        sslUrl: observed.sslUrl,
      });

      if (observed.proxied === false) {
        const recordedProxied = recordedProxiedForDomain(params.environment, hostname);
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
    } catch {
      // Read-only drift check must not crash hv_status or hv_plan when Cloudflare API is unreachable.
    }
  }

  return { warnings, checks };
}
