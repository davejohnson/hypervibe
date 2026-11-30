import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { dnsHostnameSchema, dnsHostnameBelongsToZone } from '../domain/spec/dns.schema.js';
import { domainServiceFor } from '../domain/services/infrastructure-engine-selection.js';
import type { EnvironmentSpec } from '../domain/spec/spec.schema.js';
import type { Environment } from '../domain/entities/environment.entity.js';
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
const hostname = (domain?: string) => domain?.trim().toLowerCase().replace(/\.$/, '');

export function cloudDomainProblem(env: EnvironmentSpec): string | undefined {
  if (!['aws', 'azure'].includes(env.hosting.provider) || !env.domain) return;
  const domain = hostname(env.domain)!;
  if (!dnsHostnameSchema.safeParse(domain).success || !domainServiceFor(env)) return 'A custom hostname needs one public web service and a complete domain name.';
  if (!env.dns || !dnsHostnameBelongsToZone(domain, env.dns.zone.name)) return `Select the existing public DNS zone that owns ${domain} before launching the app.`;
  if (env.domainProxy || env.dns.policy?.proxy === 'on' || env.dns.policy?.tls === 'disabled' || env.dns.policy?.exposure === 'private')
    return 'Managed custom HTTPS needs public DNS with the proxy off so the hosting provider can validate the hostname.';
  const apex = domain === hostname(env.dns.zone.name);
  if (env.hosting.provider === 'aws' && apex && !['cloudflare', 'aws'].includes(env.dns.provider))
    return 'An AWS edge at the zone apex needs a Route 53 alias or a flattened Cloudflare CNAME. This DNS provider can serve an AWS subdomain.';
}

function retired(environment: Environment | null | undefined, provider: Cloud, desired?: string): string[] {
  return environment?.platformBindings ? ownedCloudDnsDomains(environment, provider).filter(domain => domain !== desired) : [];
}

/** Retire the exact owned DNS contribution before the endpoint or its certificate disappears. */
export async function planCloudDomainRemoval(ctx: CommandContext, params: EnginePlanParams, teardown = false): Promise<EnginePlanOutcome | undefined> {
  const env = params.spec.environments[params.environmentName];
  const cloud = env?.hosting.provider;
  if (cloud !== 'aws' && cloud !== 'azure') return;
  const environment = ctx.repos.environments.findByProjectAndName(params.project.id, params.environmentName);
  const domain = retired(environment, cloud, teardown ? undefined : hostname(env.domain))[0];
  if (!environment || !domain) return;
  const prepared = await prepareDnsEnginePlan({ ctx, project: params.project, environment, environmentSpec: env,
    owner: cloudDomainDnsOwner(cloud, domain), domain, records: [], remove: true });
  if (prepared.blocked) return { blocked: prepared.blocked };
  if (!prepared.ready) return persistDnsPlanRun(ctx, { ...params, environment, prepared,
    source: { kind: 'cloud-domain', provider: cloud, domain, operation: teardown ? 'teardown' : 'remove' } });
}

export function cloudDomainRemovalPending(environment: Environment | null, env: EnvironmentSpec | undefined, teardown: boolean): boolean {
  const cloud = env?.hosting.provider;
  return (cloud === 'aws' || cloud === 'azure') && retired(environment, cloud, teardown ? undefined : hostname(env?.domain)).length > 0;
}

function sourceDigest(observation: Exclude<CloudDomainObservation, { blocked: string }>) {
  return createHash('sha256').update(JSON.stringify([observation.identity, observation.records])).digest('hex');
}

export async function planCloudDomain(ctx: CommandContext, params: EnginePlanParams, native: EnginePlanOutcome, observe: Observer): Promise<EnginePlanOutcome> {
  const env = params.spec.environments[params.environmentName]!;
  const domain = hostname(env.domain);
  if (!domain || 'blocked' in native || native.actions.some(action => action.type !== 'noop')) return native;
  const cloud = env.hosting.provider;
  if (cloud !== 'aws' && cloud !== 'azure') return native;
  const environment = ctx.repos.environments.findByProjectAndName(params.project.id, params.environmentName);
  if (!environment) return { blocked: ['The web environment must be bound before its DNS can change.'] };
  const observation = await observe(ctx, params);
  if ('blocked' in observation) return { blocked: [observation.blocked] };
  const traffic = observation.records.some(record => record.purpose === 'traffic' && record.name === domain);
  if (observation.records.length) {
    const prepared = await prepareDnsEnginePlan({ ctx, project: params.project, environment, environmentSpec: env,
      owner: cloudDomainDnsOwner(cloud, domain), domain, records: observation.records,
      ...(cloud === 'azure' && observation.needsCertificateIssuance && traffic && { requiredCertificateIssuer: 'digicert.com' as const }),
      ...(cloud === 'azure' && !observation.serving && traffic && {
        trafficChangeNotice: 'Azure issues the certificate after public traffic points to the app. HTTPS on this hostname may be unavailable while Azure issues it.',
      }),
      ...(!traffic && { retainExistingTypes: ['A', 'AAAA', 'CNAME'] }) });
    if (prepared.blocked) return { blocked: prepared.blocked, ...(prepared.suggestedDns && { suggestedDns: prepared.suggestedDns }) };
    if (!prepared.ready) return persistDnsPlanRun(ctx, { ...params, environment, prepared,
      source: { kind: 'cloud-domain', provider: cloud, domain, operation: 'attach', fingerprint: sourceDigest(observation) } });
  }
  const service = domainServiceFor(env);
  const ready = traffic && observation.serving && !!service && await domainHttpsReady(domain, env.services[service]!.healthCheckPath ?? '/', observation.responseHeader);
  return { ...native, customDomain: { name: domain, status: ready ? 'serving' : 'pending' } };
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
  if (source.operation === 'teardown' || source.operation === 'remove') {
    if (source.operation === 'remove' && hostname(env.domain) === domain) return changed;
    return;
  }
  if (source.operation !== 'attach' || hostname(env.domain) !== domain || !env.dns || !isDeepStrictEqual(dnsZoneIdentity(env.dns), descriptor.zone)) return changed;
  const current = await observe(ctx, params);
  if ('blocked' in current) return current.blocked;
  if (sourceDigest(current) !== source.fingerprint) return changed;
  const route = current.records.find(r => r.purpose === 'traffic' && r.name === domain);
  if (cloud === 'azure' && current.needsCertificateIssuance && route) {
    const cname = route.type === 'CNAME' && route.values[0];
    return certificateIssuerProblem((await inspectDomainSecurity(domain, cname ? { cnameTarget: cname } : undefined))?.caa, 'digicert.com');
  }
}
