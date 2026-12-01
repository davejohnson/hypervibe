import { createHash } from 'node:crypto';
import type { CommandContext } from './context.js';
import type { EnginePlanParams } from './cloud-engines.js';
import type { CloudDomainObservation } from './cloud-domain.js';
import { verifyDnsTrafficAbsent } from './dns-absence.js';
import { resolveDnsConnection, dnsZoneFingerprint } from '../adapters/dns-observation/connections.js';
import { dnsZoneIdentity } from '../domain/services/dns-policy.service.js';
import type { DnsSpec } from '../domain/spec/dns.schema.js';
import { parseGitHubRepoFromRemote } from '../lib/git-remote.js';
import type { Project } from '../domain/entities/project.entity.js';
import { cloudFrontAliasZoneId, type DnsObservedRecord } from '../domain/ports/dns.port.js';
import type { DesiredDnsRecord } from './dns-engine.js';
import type { EnvironmentSpec } from '../domain/spec/spec.schema.js';
import { domainServiceFor, environmentDomains, routeEnvironment } from '../domain/services/infrastructure-engine-selection.js';
import { cloudDomainProblem } from './cloud-domain.js';
import { dnsHostnameSchema } from '../domain/spec/dns.schema.js';
import { projectAwsWorkloadBindings } from '../adapters/providers/aws/aws-diagnostics.client.js';
import type { AwsDomainInventory, AwsDomainState } from '../adapters/providers/aws/aws-custom-domain.client.js';
import { type EngineWorkloadBinding } from '../domain/ports/workload-diagnostics.port.js';
import { awsKey } from '../adapters/providers/aws/tofu/aws-engine.config.js';
import { awsEngineBackend } from '../adapters/providers/aws/tofu/aws-engine.backend.js';
import { AwsDomainEvidenceError, projectAwsDomainState, readAwsDomain } from '../adapters/providers/aws/aws-custom-domain.client.js';
import { observeAwsExpressIdentity } from '../adapters/providers/aws/aws-manual-release-target.js';
import type { AwsDomainInput } from '../adapters/providers/aws/tofu/aws-custom-domain.config.js';
import { awsWebServiceArn } from '../adapters/providers/aws/aws-release.client.js';
import { awsBinding, awsResourceName, resolveAwsEngineContext, type AwsEngineContext } from './infrastructure-engine-aws.js';
import { openTofuEngine } from './engine-shared.js';

export function awsDomainIntent(env: EnvironmentSpec, prefix?: string): AwsDomainInput | { blocked: string } {
  const problem = cloudDomainProblem(env);
  if (problem) return { blocked: problem };
  const domain = dnsHostnameSchema.safeParse(env.domain);
  const serviceName = domainServiceFor(env);
  if (!domain.success || domain.data.length > 64 || !serviceName) return { blocked: 'AWS HTTPS enrollment requires one public web service and a hostname of up to 64 characters.' };
  if (Object.keys(env.services).some(name => name !== serviceName && (awsKey(name) === awsKey(serviceName)
    || prefix && awsResourceName(prefix, name) === awsResourceName(prefix, serviceName)))) {
    return { blocked: 'The selected web service shares an AWS resource name with another workload. Give them distinct names before routing this hostname.' };
  }
  return { domain: domain.data, serviceName };
}

type StoredAwsDomain = Pick<AwsDomainInput, 'domain' | 'serviceName'> & { dns: DnsSpec };
export interface AwsDomainBindings {
  customDomain?: StoredAwsDomain;
  customDomains?: StoredAwsDomain[];
}
interface AwsRoute {
  intent: AwsDomainInput;
  retire: boolean;
  dns: DnsSpec;
}
export interface AwsDomainReview extends AwsRoute {
  identity: string;
  aliasTraffic?: { fingerprint: string; destinations: string[] };
}

export function awsDomainRoutes(env: EnvironmentSpec, binding: AwsDomainBindings, prefix: string): AwsRoute[] | { blocked: string } {
  const saved = [ ...(binding.customDomain ? [binding.customDomain] : []), ...(binding.customDomains ?? []) ];
  if (new Set(saved.map(route => route.domain)).size !== saved.length) return { blocked: 'The AWS hostname ownership bindings contain a duplicate. Recover their original identities before continuing.' };
  const desired = environmentDomains(env);
  const routes: AwsRoute[] = [];
  for (const { domain, dns } of desired) {
    const intent = awsDomainIntent(routeEnvironment(env, domain), prefix);
    if ('blocked' in intent) return intent;
    if (!dns) return { blocked: 'The AWS hostname needs its exact public DNS zone.' };
    const prior = saved.find(route => route.domain === domain);
    if (prior && intent.serviceName !== prior.serviceName) return { blocked: 'Retire ' + domain + ' and its DNS route before attaching it to a different AWS web service.' };
    // Keep the original .site address with its bound hostname even if the primary hostname changes.
    const legacy = binding.customDomain ? binding.customDomain.domain === domain : !prior && env.domain?.trim().toLowerCase().replace(/\.$/, '') === domain;
    routes.push({ intent: { ...intent, ...(!legacy && { additional: true }) }, retire: false,
      dns: { provider: dns.provider, zone: dns.zone, connectionScope: dns.connectionScope } as DnsSpec });
  }
  for (const prior of saved.filter(route => !desired.some(item => item.domain === route.domain))) {
    if (!prior.dns) return { blocked: 'The original AWS hostname has no saved DNS zone. Preserve the existing route.' };
    routes.push({ intent: { domain: prior.domain, serviceName: prior.serviceName, ...(prior !== binding.customDomain && { additional: true }) }, dns: prior.dns, retire: true });
  }
  return routes;
}

export function updateAwsDomainBindings<T extends AwsDomainBindings>(binding: T, reviews: AwsDomainReview[]): T {
  const updated = { ...binding };
  const additional = new Map((binding.customDomains ?? []).map(route => [route.domain, route]));
  for (const { intent, dns, retire } of reviews) {
    const receipt = { domain: intent.domain, serviceName: intent.serviceName, dns };
    if (intent.additional) {
      if (retire) additional.delete(intent.domain);
      else additional.set(intent.domain, receipt);
    } else if (!retire) updated.customDomain = receipt;
    else if (updated.customDomain?.domain === intent.domain) delete updated.customDomain;
  }
  if (additional.size) updated.customDomains = [...additional.values()];
  else delete updated.customDomains;
  return updated;
}

interface ObservedAwsDomain {
  input: AwsDomainInput;
  hasDistribution: boolean;
  hasCertificate: boolean;
  delivery?: string;
  observation: Exclude<CloudDomainObservation, { blocked: string }>;
}

export async function observeAwsDomainRoutes(context: AwsEngineContext, routes: AwsRoute[], teardown = false): Promise<
  { domains: Map<string, ObservedAwsDomain> } | { blocked: string }
> {
  const domains = new Map<string, ObservedAwsDomain>();
  if (!routes.length) return { domains };
  const engine = await openTofuEngine();
  if ('blocked' in engine) return engine;
  const scope = { ...context.connection, environmentId: context.environment.id };
  const inspected = await engine.inspectState({ backend: awsEngineBackend, auth: context.auth, state: context.state, configuration: { files: {}, resources: {} },
    project: doc => {
      const services = Object.fromEntries(routes.map(({intent}) => [intent.serviceName, { workloadKind: 'web' }]));
      return { workloads: projectAwsWorkloadBindings(doc, services, { ...scope, includeReleaseOwner: true }),
        native: Object.fromEntries(routes.map(({intent}) => [intent.domain, projectAwsDomainState(doc, { ...scope, ...intent }, 'aws_ecs_express_gateway_service.' + awsKey(intent.serviceName))])) };
    } });
  if (!inspected.ok) return { blocked: 'The exact AWS domain resources could not be read from this environment’s private state. Preserve the existing route and review the saved hostname and service.' };
  const inventory: AwsDomainInventory = {};
  const services = new Map<string, Awaited<ReturnType<typeof observeAwsExpressIdentity>>>();
  try {
    for (const route of routes) {
      const state = inspected.present ? inspected.value.native[route.intent.domain]! : {};
      const workload = inspected.present ? inspected.value.workloads[route.intent.serviceName] : undefined;
      domains.set(route.intent.domain, await observeAwsRoute(context, route, state, workload, services, inventory, teardown));
    }
    return { domains };
  } catch (error) {
    return { blocked: error instanceof AwsDomainEvidenceError ? error.message
      : 'Hypervibe could not verify the exact AWS hostname, certificate and public route. Check AWS access and plan again.' };
  }
}

async function observeAwsRoute(context: AwsEngineContext, route: AwsRoute, state: AwsDomainState, fromState: EngineWorkloadBinding | undefined,
  services: Map<string, Awaited<ReturnType<typeof observeAwsExpressIdentity>>>, inventory: AwsDomainInventory, teardown: boolean): Promise<ObservedAwsDomain> {
  const { intent } = route;
  const scope = { ...context.connection, environmentId: context.environment.id, ...intent };
  const retiring = route.retire || teardown;
  let origin: string | undefined;
  let serviceCreatedAt: string | undefined;
  if (state.serviceArn) {
    const expected = awsWebServiceArn({ ...context.connection, prefix: context.prefix }, awsResourceName(context.prefix, intent.serviceName));
    if (state.serviceArn !== expected) throw new AwsDomainEvidenceError('The saved ECS identity belongs to a different service. Preserve the existing AWS route.');
    // A partial first apply can retain the exact ECS resource before exporting a portable receipt.
    const prior = (context.environment.platformBindings.services as Record<string, EngineWorkloadBinding> | undefined)?.[intent.serviceName];
    if (!fromState || fromState.serviceId !== state.serviceArn || fromState.region !== scope.region || fromState.resourceType !== 'ecs-express'
      || fromState.ownerEnvironmentId !== scope.environmentId || !fromState.url ||
      prior && (prior.serviceId !== state.serviceArn || prior.url && prior.url !== fromState.url || prior.ownerEnvironmentId && prior.ownerEnvironmentId !== scope.environmentId)) {
      throw new AwsDomainEvidenceError('The public AWS web service needs an exact applied ownership binding before hosting this hostname.');
    }
    const live = services.get(state.serviceArn) ?? await observeAwsExpressIdentity({ region: scope.region, credentials: context.credentials }, fromState);
    services.set(state.serviceArn, live);
    const url = new URL(fromState.url);
    const publicOrigins = new Set((live.service.activeConfigurations ?? []).flatMap(config =>
      (config.ingressPaths ?? []).filter(path => path.accessType === 'PUBLIC' && path.endpoint).map(path => path.endpoint!.replace(/^https:\/\//,'').replace(/\/$/,''))));
    if (prior?.resourceCreatedAt && live.createdAt !== prior.resourceCreatedAt || url.protocol !== 'https:' || url.href !== 'https://' + url.hostname + '/'
      || !url.hostname.endsWith('.ecs.' + scope.region + '.on.aws') || publicOrigins.size !== 1 || !publicOrigins.has(url.hostname)) {
      throw new AwsDomainEvidenceError('The native public endpoint or creation time of the bound ECS service changed.');
    }
    origin = url.hostname;
    serviceCreatedAt = live.createdAt;
  }
  const live = await readAwsDomain({ region: scope.region, credentials: context.credentials }, scope, state, origin, retiring, inventory);
  const records: DesiredDnsRecord[] = [];
  if (live.verification) records.push({ key: 'certificate_validation', name: live.verification.name, type: 'CNAME',
    values: [live.verification.value], purpose: 'verification', ttl: 60, proxied: false });
  if (live.delivery && !retiring) {
    const alias = route.dns.provider === 'aws';
    records.push({ key: 'domain_traffic', name: scope.domain, purpose: 'traffic', type: alias ? 'A' : 'CNAME',
      values: [live.delivery], ttl: 60, ...(alias ? { route53Alias: { hostedZoneId: cloudFrontAliasZoneId, evaluateTargetHealth: false } }
        : { proxied: false }) });
  }
  const identity = createHash('sha256').update(JSON.stringify([scope.accountId, scope.region, scope.environmentId, intent.domain, intent.serviceName,
    state.certificateArn, state.distributionArn, state.serviceArn, serviceCreatedAt, origin])).digest('hex');
  return { hasCertificate: Boolean(state.certificateArn), hasDistribution: Boolean(state.distributionArn), delivery: live.delivery, input: { ...intent, ...((live.issued || state.distributionArn) && origin ? { origin } : {}) }, observation: { identity, records, serving: Boolean(live.delivery), responseHeader: 'x-amz-cf-id' } };
}

/** Single-route observer used to refresh an approved DNS action. */
export async function observeAwsEngineDomain(ctx: CommandContext, params: EnginePlanParams, domain: string): Promise<CloudDomainObservation> {
  const context = await resolveAwsEngineContext(ctx, params.project, params.environmentName, params.spec);
  if ('blocked' in context) return context;
  const routes = awsDomainRoutes(params.spec.environments[params.environmentName]!, awsBinding(context.environment), context.prefix);
  if ('blocked' in routes) return routes;
  const route = routes.find(item => item.intent.domain === domain && !item.retire);
  if (!route) return { blocked: 'The selected AWS hostname is no longer declared.' };
  const read = await observeAwsDomainRoutes(context, [route]);
  return 'blocked' in read ? read : read.domains.get(domain)!.observation;
}

/** CloudFront selects the most specific alias even when DNS names another distribution. Bind this early traffic effect to the review. */
export async function reviewAwsAliasTraffic(ctx: CommandContext, project: Project, dns: DnsSpec, domain: string, releaseTarget?: string):
  Promise<{ fingerprint: string; destinations: string[] } | { blocked: string }> {
  const zone = dnsZoneIdentity(dns);
  try {
    const connection = await resolveDnsConnection({ context: ctx, zone, connectionScope: dns.connectionScope,
      scopeHints: [parseGitHubRepoFromRemote(project.gitRemoteUrl), domain, zone.zoneName].filter((s): s is string => Boolean(s)) });
    if ('blocked' in connection) return connection;
    const observed = await connection.observer.observeZone();
    if (observed.status !== 'present' || observed.value.visibility !== 'public') return { blocked: 'The authoritative public DNS zone could not be verified before reviewing the CloudFront alias.' };
    const records: DnsObservedRecord[] = [];
    for (const type of ['A', 'AAAA', 'CNAME'] as const) {
      const read = await connection.observer.observeRecordSets(domain, type);
      if (read.status === 'unknown') return { blocked: 'The existing traffic route could not be verified. Preserve the current CloudFront hostname.' };
      if (read.status === 'present') {
        if (!read.value.length || read.value.some(record => !record.nativeId || record.type !== type ||
          record.name.toLowerCase().replace(/\.$/, '') !== domain || !record.values.length)) {
          return { blocked: 'The DNS provider returned an incomplete traffic record.' };
        }
        records.push(...read.value.map(record => ({ ...record, values: [...record.values].sort() })));
      }
    }
    if (!records.length) {
      const vacant = await verifyDnsTrafficAbsent({ ctx, project, domain, zone, connectionScope: dns.connectionScope,
        expected: { zoneFingerprint: dnsZoneFingerprint(observed.value), connectionId: connection.connectionId } });
      if (!vacant.ready) return { blocked: 'No exact record identifies the existing route. Confirm DNS propagation and wildcard ownership before changing the AWS alias. ' + vacant.reason };
    }
    records.sort((left,right) => left.nativeId.localeCompare(right.nativeId));
    const targets = records.flatMap(record => record.values.map(value => value.toLowerCase().replace(/\.$/, '')));
    if (releaseTarget && targets.includes(releaseTarget)) return { blocked: 'The hostname still points to the AWS distribution. Remove its traffic DNS before releasing the alias.' };
    const fingerprint = createHash('sha256').update(JSON.stringify([connection.connectionId, dnsZoneFingerprint(observed.value), records])).digest('hex');
    return { fingerprint, destinations: records.map(record => record.type + ' ' + record.values.join(', ')) };
  } catch { return { blocked: 'The existing DNS destinations could not be verified before changing the AWS alias.' }; }
}
