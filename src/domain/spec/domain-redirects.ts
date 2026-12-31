import { z } from 'zod';
import { dnsHostnameBelongsToZone, dnsHostnameSchema, dnsSpecSchema, type DnsSpec } from './dns.schema.js';
import type { EnvironmentSpec } from './spec.schema.js';

export const domainRedirectStatusCodeSchema = z.union([
  z.literal(301),
  z.literal(302),
  z.literal(307),
  z.literal(308),
]);

export const domainRedirectSpecSchema = z.object({
  /** Hostname to redirect from (for example `www.example.com`). */
  from: dnsHostnameSchema,
  /** Canonical target hostname to redirect to over HTTPS, preserving path and query string. */
  to: dnsHostnameSchema,
  /** HTTP redirect status code (defaults to 301 permanent redirect). */
  statusCode: domainRedirectStatusCodeSchema.default(301),
  /** Optional explicit Cloudflare DNS zone. Omit to reuse the environment's declared Cloudflare DNS for the same zone. */
  dns: dnsSpecSchema.optional(),
}).strict().superRefine((entry, ctx) => {
  if (entry.from === entry.to) {
    ctx.addIssue({
      code: 'custom',
      path: ['to'],
      message: 'Redirect source and target hostnames must be different.',
    });
  }
});

export type DomainRedirectSpec = z.infer<typeof domainRedirectSpecSchema>;

export function servesHostname(env: EnvironmentSpec, hostname: string): boolean {
  return env.domain?.trim().toLowerCase().replace(/\.$/, '') === hostname
    || !!env.domains?.some(alias => alias.domain === hostname)
    || env.googleHttpsLoadBalancer?.hostname === hostname
    || !!env.googleHttpsLoadBalancer?.externalHostnames?.includes(hostname)
    || env.edgeDomain?.hostname === hostname;
}

export interface DomainRedirectDnsContext {
  dns?: DnsSpec;
  domains?: ReadonlyArray<{ dns?: DnsSpec }>;
  googleHttpsLoadBalancer?: { dns?: DnsSpec };
}

/**
 * Resolve the DNS zone governing a redirect's source hostname.
 * Explicit `redirect.dns` wins; otherwise reuse any declared Cloudflare DNS
 * entry on the environment whose zone owns `redirect.from`.
 */
export function resolveDomainRedirectDns(
  environment: DomainRedirectDnsContext,
  redirect: Pick<DomainRedirectSpec, 'from' | 'dns'>
): DnsSpec | undefined {
  if (redirect.dns) return redirect.dns;
  const candidates: DnsSpec[] = [
    ...(environment.googleHttpsLoadBalancer?.dns ? [environment.googleHttpsLoadBalancer.dns] : []),
    ...(environment.domains ?? []).flatMap(entry => entry.dns ? [entry.dns] : []),
    ...(environment.dns ? [environment.dns] : []),
  ];
  return candidates.find(candidate =>
    candidate.provider === 'cloudflare' && dnsHostnameBelongsToZone(redirect.from, candidate.zone.name)
  ) ?? candidates.find(candidate => dnsHostnameBelongsToZone(redirect.from, candidate.zone.name));
}
