import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { dnsHostnameSchema, dnsHostnameBelongsToZone } from '../domain/spec/dns.schema.js';
import { environmentDomains, routeEnvironment } from '../domain/services/infrastructure-engine-selection.js';
import type { EnvironmentSpec } from '../domain/spec/spec.schema.js';
import type { DnsSpec } from '../domain/spec/dns.schema.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import type { DomainReadiness } from './infrastructure-engine.js';
import type { CloudEngine, EnginePlanParams, EnginePlanOutcome } from './cloud-engines.js';
import type { CommandContext } from './context.js';
import { teardownSpecBlocker } from './engine-shared.js';
import { cloudDomainDnsOwner, ownedCloudDnsDomains, prepareDnsEnginePlan, type DesiredDnsRecord, type DnsPlanDescriptor } from './dns-engine.js';
import { persistDnsPlanBatch, persistDnsPlanRun, type PreparedDnsEntry } from './dns-hosting.js';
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

/** Retire the exact owned DNS contributions before the endpoints or certificates disappear. */
export async function planCloudDomainRemoval(ctx: CommandContext, params: EnginePlanParams, teardown = false): Promise<EnginePlanOutcome | undefined> {
  const env = params.spec.environments[params.environmentName];
  const cloud = env?.hosting.provider;
  if (cloud !== 'aws' && cloud !== 'azure') return;
  const environment = ctx.repos.environments.findByProjectAndName(params.project.id, params.environmentName);
  const domains = retired(environment, cloud, env, teardown);
  if (!environment || !domains.length) return;
  const pending: PreparedDnsEntry[] = [];
  for (const domain of domains) {
    const prepared = await prepareDnsEnginePlan({ ctx, project: params.project, environment, environmentSpec: env,
      owner: cloudDomainDnsOwner(cloud, domain), domain, records: [], remove: true });
    if (prepared.blocked) return { blocked: prepared.blocked };
    if (!prepared.ready) {
      pending.push({ prepared, source: { kind: 'cloud-domain', provider: cloud, domain, operation: teardown ? 'teardown' : 'remove' } });
    }
  }
  if (pending.length === 1) return persistDnsPlanRun(ctx, { ...params, environment, prepared: pending[0]!.prepared, source: pending[0]!.source });
  if (pending.length > 1) return persistDnsPlanBatch(ctx, { ...params, environment, entries: pending });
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
  if (!routes.length) return plan;
  // Separate DNS plans can precede data-only work. Never split the native OpenTofu plan,
  // or infer a stable endpoint from a pending workload, network or certificate change.
  const changes = plan.actions.filter(action => action.type !== 'noop');
  if (changes.some(action => !['database', 'storage', 'cache'].includes(action.resource.kind)
    || !action.verified || action.metadata?.blockedReason || action.type !== 'update')) return plan;
  const independent = changes.length > 0;
  const cloud = env.hosting.provider;
  if (cloud !== 'aws' && cloud !== 'azure') return plan;
  const environment = ctx.repos.environments.findByProjectAndName(params.project.id, params.environmentName);
  if (!environment) return { blocked: ['The web environment must be bound before its DNS can change.'] };
  const customDomains: DomainReadiness[] = [];
  const primary = env.domain && routes[0]?.domain;
  const pending: PreparedDnsEntry[] = [];
  const suggested: Array<{ hostname: string; dns: DnsSpec }> = [];
  let suggestedBlocked: string[] | undefined;
  for (const { domain, service } of routes) {
    const observation = domainObservations?.[domain] ?? await observe(ctx, params, domain);
    if ('blocked' in observation) return independent ? plan : { blocked: [observation.blocked] };
    const traffic = observation.records.some(record => record.purpose === 'traffic' && record.name === domain);
    if (independent && (!traffic || !observation.serving || observation.needsCertificateIssuance)) return plan;
    let dnsReady = true;
    if (observation.records.length) {
      const prepared = await prepareDnsEnginePlan({ ctx, project: params.project, environment, environmentSpec: routeEnvironment(env, domain),
        owner: cloudDomainDnsOwner(cloud, domain), domain, records: observation.records,
        ...(cloud === 'azure' && observation.needsCertificateIssuance && traffic && { requiredCertificateIssuer: 'digicert.com' as const }),
        ...(cloud === 'azure' && !observation.serving && traffic && {
          trafficChangeNotice: 'Azure issues the certificate after public traffic points to the app. HTTPS on this hostname may be unavailable while Azure issues it.',
        }),
        ...(!traffic && { retainExistingTypes: ['A', 'AAAA', 'CNAME'] }) });
      if (prepared.blocked) {
        if (independent) return plan;
        if (prepared.suggestedDns) {
          suggested.push({ hostname: domain, dns: prepared.suggestedDns });
          suggestedBlocked ??= prepared.blocked;
          customDomains.push({ name: domain, status: 'pending' });
          continue;
        }
        return { blocked: prepared.blocked };
      }
      if (!prepared.ready) {
        dnsReady = false;
        pending.push({ prepared, source: { kind: 'cloud-domain', provider: cloud, domain, operation: 'attach',
          ...(independent && { requireServing: true }), fingerprint: sourceDigest(observation) } });
      }
    }
    if (!dnsReady) {
      customDomains.push({ name: domain, status: 'pending' });
      continue;
    }
    if (independent) continue;
    const ready = traffic && observation.serving && !!service && await domainHttpsReady(domain, env.services[service]!.healthCheckPath ?? '/', observation.responseHeader);
    customDomains.push({ name: domain, status: ready ? 'serving' : 'pending' });
  }
  if (suggested.length) {
    return {
      blocked: suggestedBlocked!,
      suggestedDns: suggested[0]!.dns,
      suggestedDnsHostname: suggested[0]!.hostname,
      ...(suggested.length > 1 && { suggestedDnsEntries: suggested }),
    };
  }
  if (pending.length) {
    const stage = pending.length === 1
      ? persistDnsPlanRun(ctx, { ...params, environment, prepared: pending[0]!.prepared, source: pending[0]!.source })
      : persistDnsPlanBatch(ctx, { ...params, environment, entries: pending });
    return withDomainReadiness(stage, customDomains, primary);
  }
  return independent ? plan : withDomainReadiness(plan, customDomains, primary);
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
  if (source.operation === 'teardown') return teardownSpecBlocker(params);
  if (source.operation === 'remove') return route ? changed : undefined;
  if (source.operation !== 'attach' || !route?.dns || !isDeepStrictEqual(dnsZoneIdentity(route.dns), descriptor.zone)) return changed;
  const current = await observe(ctx, params, domain);
  if ('blocked' in current) return current.blocked;
  if (sourceDigest(current) !== source.fingerprint || source.requireServing && (!current.serving || current.needsCertificateIssuance)) return changed;
  const traffic = current.records.find(r => r.purpose === 'traffic' && r.name === domain);
  if (cloud === 'azure' && current.needsCertificateIssuance && traffic) {
    const cname = traffic.type === 'CNAME' && traffic.values[0];
    return certificateIssuerProblem((await inspectDomainSecurity(domain, cname ? { cnameTarget: cname } : undefined))?.caa, 'digicert.com');
  }
}
