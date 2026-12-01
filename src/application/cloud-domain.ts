import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { dnsHostnameSchema, dnsHostnameBelongsToZone } from '../domain/spec/dns.schema.js';
import { environmentDomains, routeEnvironment } from '../domain/services/infrastructure-engine-selection.js';
import type { EnvironmentSpec } from '../domain/spec/spec.schema.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import type { DomainReadiness } from './infrastructure-engine.js';
import type { CloudEngine, EnginePlanParams, EnginePlanOutcome } from './cloud-engines.js';
import type { CommandContext } from './context.js';
import { cloudDomainDnsOwner, ownedCloudDnsDomains, prepareDnsEnginePlan, type DesiredDnsRecord, type DnsPlanDescriptor } from './dns-engine.js';
import { persistDnsPlanRun } from './dns-hosting.js';
import { domainHttpsReady } from './infrastructure-engine-domain.js';
import { certificateIssuerProblem, inspectDomainSecurity } from '../domain/services/domain-security.service.js';
import { dnsZoneIdentity } from '../domain/services/dns-policy.service.js';

export type CloudDomainObservation = { blocked: string } | { identity: string; records: DesiredDnsRecord[]; serving: boolean; needsCertificateIssuance?: boolean; responseHeader?: string };
type Observer = NonNullable<CloudEngine['observeDomain']>;
type Cloud = 'aws' | 'azure';
export function cloudDomainProblem(env: EnvironmentSpec): string | undefined {
  const cloud = env.hosting.provider;
  if (cloud !== 'aws' && cloud !== 'azure') return;
  for (const { domain, dns, service } of environmentDomains(env)) {
    if (!dnsHostnameSchema.safeParse(domain).success || !service) return `Select a declared public web service and a complete hostname for ${domain}.`;
    if (!dns) return `Run hv_launch to find the connected DNS zone for ${domain}.`;
    if (!dnsHostnameBelongsToZone(domain, dns.zone.name)) return `The selected DNS zone must contain ${domain}.`;
    if (env.domainProxy || dns.policy?.proxy === 'on' || dns.policy?.tls === 'disabled' || dns.policy?.exposure === 'private')
      return 'Managed custom HTTPS needs public DNS with the proxy off so the hosting provider can validate the hostname.';
    if (cloud === 'aws' && domain === dns.zone.name && !['cloudflare', 'aws'].includes(dns.provider))
      return 'An AWS edge at the zone apex needs a Route 53 alias or a flattened Cloudflare CNAME. This DNS provider can serve an AWS subdomain.';
  }
}

function retired(environment: Environment | null | undefined, provider: Cloud, env: EnvironmentSpec, teardown: boolean): string[] {
  if (!environment?.platformBindings) return [];
  const retained = new Set(teardown ? [] : environmentDomains(env).map(route => route.domain));
  return ownedCloudDnsDomains(environment, provider).filter(domain => !retained.has(domain));
}

/** Retire the exact owned DNS contribution before the endpoint or its certificate disappears. */
export async function planCloudDomainRemoval(ctx: CommandContext, params: EnginePlanParams, teardown = false): Promise<EnginePlanOutcome | undefined> {
  const env = params.spec.environments[params.environmentName];
  const cloud = env?.hosting.provider;
  if (cloud !== 'aws' && cloud !== 'azure') return;
  const environment = ctx.repos.environments.findByProjectAndName(params.project.id, params.environmentName);
  const domain = retired(environment, cloud, env, teardown)[0];
  if (!environment || !domain) return;
  const prepared = await prepareDnsEnginePlan({ ctx, project: params.project, environment, environmentSpec: env,
    owner: cloudDomainDnsOwner(cloud, domain), domain, records: [], remove: true });
  if (prepared.blocked) return { blocked: prepared.blocked };
  if (!prepared.ready) return persistDnsPlanRun(ctx, { ...params, environment, prepared,
    source: { kind: 'cloud-domain', provider: cloud, domain, operation: teardown ? 'teardown' : 'remove' } });
}

export function cloudDomainRemovalPending(environment: Environment | null, env: EnvironmentSpec | undefined, teardown: boolean): boolean {
  const cloud = env?.hosting.provider;
  return (cloud === 'aws' || cloud === 'azure') && retired(environment, cloud, env!, teardown).length > 0;
}

function sourceDigest(observation: Exclude<CloudDomainObservation, { blocked: string }>) {
  return createHash('sha256').update(JSON.stringify([observation.identity, observation.records])).digest('hex');
}

/** Intermediate stages report only hostnames checked while preparing this plan. */
export function withDomainReadiness(plan: EnginePlanOutcome, customDomains: DomainReadiness[], primary?: string): EnginePlanOutcome {
  if ('blocked' in plan || !customDomains.length) return plan;
  const customDomain = customDomains.find(route => route.name === primary);
  return { ...plan, customDomains, ...(customDomain && { customDomain }) };
}

export async function planCloudDomain(ctx: CommandContext, params: EnginePlanParams, native: EnginePlanOutcome, observe: Observer): Promise<EnginePlanOutcome> {
  const env = params.spec.environments[params.environmentName]!;
  if ('blocked' in native) return native;
  // Native observations may contain certificate proof. They stay private to this plan invocation.
  const { domainObservations, ...plan } = native;
  const routes = environmentDomains(env);
  if (!routes.length || plan.actions.some(action => action.type !== 'noop')) return plan;
  const cloud = env.hosting.provider;
  if (cloud !== 'aws' && cloud !== 'azure') return plan;
  const environment = ctx.repos.environments.findByProjectAndName(params.project.id, params.environmentName);
  if (!environment) return { blocked: ['The web environment must be bound before its DNS can change.'] };
  const customDomains: DomainReadiness[] = [];
  const primary = env.domain && routes[0]?.domain;
  for (const { domain, service } of routes) {
    const observation = domainObservations?.[domain] ?? await observe(ctx, params, domain);
    if ('blocked' in observation) return { blocked: [observation.blocked] };
    const traffic = observation.records.some(record => record.purpose === 'traffic' && record.name === domain);
    if (observation.records.length) {
      const prepared = await prepareDnsEnginePlan({ ctx, project: params.project, environment, environmentSpec: routeEnvironment(env, domain),
        owner: cloudDomainDnsOwner(cloud, domain), domain, records: observation.records,
        ...(cloud === 'azure' && observation.needsCertificateIssuance && traffic && { requiredCertificateIssuer: 'digicert.com' as const }),
        ...(cloud === 'azure' && !observation.serving && traffic && {
          trafficChangeNotice: 'Azure issues the certificate after public traffic points to the app. HTTPS on this hostname may be unavailable while Azure issues it.',
        }),
        ...(!traffic && { retainExistingTypes: ['A', 'AAAA', 'CNAME'] }) });
      if (prepared.blocked) return { blocked: prepared.blocked, ...(prepared.suggestedDns && { suggestedDns: prepared.suggestedDns, suggestedDnsHostname: domain }) };
      if (!prepared.ready) {
        const stage = persistDnsPlanRun(ctx, { ...params, environment, prepared,
          source: { kind: 'cloud-domain', provider: cloud, domain, operation: 'attach', fingerprint: sourceDigest(observation) } });
        customDomains.push({ name: domain, status: 'pending' });
        return withDomainReadiness(stage, customDomains, primary);
      }
    }
    const ready = traffic && observation.serving && !!service && await domainHttpsReady(domain, env.services[service]!.healthCheckPath ?? '/', observation.responseHeader);
    customDomains.push({ name: domain, status: ready ? 'serving' : 'pending' });
  }
  return withDomainReadiness(plan, customDomains, primary);
}

/** Validate live DNS requirements inside the approved apply attempt before any provider write. */
export async function verifyCloudDomainDns(ctx: CommandContext, params: EnginePlanParams, descriptor: DnsPlanDescriptor,
  source: Record<string, unknown>, observe?: Observer): Promise<string | undefined> {
  const env = params.spec.environments[params.environmentName];
  const cloud = env?.hosting.provider;
  const domain = descriptor.domain;
  const changed = 'The reviewed hostname, DNS zone or cloud target changed. Review a new domain plan.';
  if (!observe || (cloud !== 'aws' && cloud !== 'azure') || cloud !== source.provider || domain !== source.domain
    || descriptor.owner !== cloudDomainDnsOwner(cloud, domain)) return changed;
  const route = environmentDomains(env).find(item => item.domain === domain);
  if (source.operation === 'teardown' || source.operation === 'remove') {
    if (source.operation === 'remove' && route) return changed;
    return;
  }
  if (source.operation !== 'attach' || !route?.dns || !isDeepStrictEqual(dnsZoneIdentity(route.dns), descriptor.zone)) return changed;
  const current = await observe(ctx, params, domain);
  if ('blocked' in current) return current.blocked;
  if (sourceDigest(current) !== source.fingerprint) return changed;
  const traffic = current.records.find(r => r.purpose === 'traffic' && r.name === domain);
  if (cloud === 'azure' && current.needsCertificateIssuance && traffic) {
    const cname = traffic.type === 'CNAME' && traffic.values[0];
    return certificateIssuerProblem((await inspectDomainSecurity(domain, cname ? { cnameTarget: cname } : undefined))?.caa, 'digicert.com');
  }
}
