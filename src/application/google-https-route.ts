import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { get } from 'node:https';
import { forwardedDirectRoute } from '../domain/services/domain-handoff-guard.js';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { GoogleHttpsFrontendReader } from '../adapters/providers/gcp/google-https-frontend-reader.js';
import { frontendHosts, googleFrontendName } from '../adapters/providers/gcp/tofu/gcp-https-load-balancer.js';
import { gcpEngineBackend } from '../adapters/providers/gcp/tofu/gcp-engine.backend.js';
import { inspectDomainSecurity, certificateIssuerProblem } from '../domain/services/domain-security.service.js';
import { dnsZoneIdentity } from '../domain/services/dns-policy.service.js';
import { dnsHostnameSchema } from '../domain/spec/dns.schema.js';
import type { OpenTofuEngine } from '../adapters/engine/opentofu/engine.js';
import type { EngineContext } from './infrastructure-engine.js';
import type { EnvironmentSpec } from '../domain/spec/spec.schema.js';
import type { EnginePlanParams } from './cloud-engines.js';
import type { CommandContext } from './context.js';
import { getDnsBindingSelection, getDnsOwnedDomain, prepareDnsEnginePlan, readDnsOwnedRecords, type DesiredDnsRecord, type DnsPlanDescriptor } from './dns-engine.js';
import { persistDnsPlanRun } from './dns-hosting.js';
import { domainHttpsReady } from './infrastructure-engine-domain.js';
import { directAddresses } from './google-direct-origin.js';
import { openTofuEngine } from './engine-shared.js';
import { PublicDnsClient, normalizeDnsName } from '../adapters/dns/public-dns.client.js';

import { resolveDnsConnection } from '../adapters/dns-observation/connections.js';
import type { DnsZoneIdentity } from '../domain/ports/dns.port.js';
import { parseGitHubRepoFromRemote } from '../lib/git-remote.js';

const owner = 'google-https';
const sourceKind = 'google-https-frontend';
type Desired = NonNullable<EnvironmentSpec['googleHttpsLoadBalancer']>;
export type FrontendReceipt = Pick<Desired, 'hostname' | 'service' | 'externalHostnames'> & { zone?: DnsZoneIdentity; connectionScope?: string; proofName?: string; dnsPublication?: 'unstarted' | 'attempted'; redirectHttpAttempted?: boolean };
const stateSchema = z.object({ format_version: z.string(), values: z.object({ root_module: z.object({ resources: z.array(
  z.object({ address: z.string(), mode: z.string(), tainted: z.boolean().optional(), values: z.record(z.string(), z.unknown()) })) }) }).optional() });
const dnsRecord = z.object({ name: z.string(), type: z.literal('CNAME'), data: z.string() });
const authSchema = z.object({ name: z.string(), domain: z.string(), type: z.literal('PER_PROJECT_RECORD'), dnsResourceRecord: dnsRecord });
const certSchema = z.object({ managed: z.object({ domains: z.array(z.string()), state: z.string(), dnsAuthorizations: z.array(z.string()) }) });
const forwardSchema = z.object({ id: z.string(), IPAddress: z.string(), IPProtocol: z.literal('TCP'), portRange: z.string(), target: z.string() });
const proofError = 'The saved Google certificate authorization and its current DNS proof differ. Preserve the current DNS.';
type ExternalHost = { name: string; proof?: DesiredDnsRecord; address?: string; replaceCname?: string; serving?: boolean };
export type FrontendObservation = { external?: ExternalHost[]; phase: 'authorize' | 'certificate' | 'serve'; records: DesiredDnsRecord[]; fingerprint: string; publicReady: boolean; httpReady?: boolean };
const fingerprint = (values: unknown) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const name = normalizeDnsName;

function directHealth(hostname: string, path: string, address: string): Promise<boolean> {
  const url = new URL(path, 'https://' + hostname);
  if (isIP(address) !== 4 || url.origin !== 'https://' + hostname || url.username || url.password || url.hash) return Promise.resolve(false);
  return new Promise(resolve => {
    const req = get({ hostname: address, servername: hostname, headers: { host: hostname }, path: url.pathname + url.search,
      agent: false, rejectUnauthorized: true, signal: AbortSignal.timeout(10_000) }, res => {
      res.destroy(); resolve(!!res.statusCode && res.statusCode >= 200 && res.statusCode < 300);
    });
    req.on('error', () => resolve(false));
  });
}

// A traffic instruction is safe only for an unambiguous change. A CNAME must be replaced, never supplemented.
async function externalTraffic(host: string, address: string, path: string) {
  const dns = new PublicDnsClient();
  const [a, v6] = await Promise.all(([1, 28] as const).map(type => dns.queryRecords(host, type, AbortSignal.timeout(10_000))));
  if (a?.status !== 'known' || v6?.status !== 'known' || a.code !== v6.code || ![0, 3].includes(a.code)) return;
  if (!a.answers.length && !v6.answers.length) return { address, serving: false };
  const here = a.answers.filter(row => name(row.name) === host);
  const current = here[0];
  if (a.code !== 0 || here.length !== 1 || !current) return;
  if (current.type === 5) {
    const alias = dnsHostnameSchema.safeParse(current.data);
    const ipv6 = v6.answers.filter(row => name(row.name) === host);
    if (alias.success && alias.data !== host && ipv6.length === 1 && ipv6[0]?.type === 5 && name(ipv6[0].data) === alias.data) {
      return { address, serving: false, replaceCname: alias.data };
    }
    return;
  }
  if (current.type !== 1 || isIP(current.data) !== 4 || v6.answers.length || a.answers.length !== 1) return;
  return current.data === address ? { serving: await domainHttpsReady(host, path) } : { address, serving: false };
}

export const authorizationAddress = 'google_certificate_manager_dns_authorization.https';
const privateConflict = 'This hostname already has a publication or an existing Google route. Keep it in place until the change is reviewed.';

function frontendAddress(address: string) {
  return /\.(?:https(?:_[0-9a-f]{24})?|http_redirect)$/.test(address);
}

const redirectSchema = z.object({
  hostRedirect: z.string(), httpsRedirect: z.literal(true), stripQuery: z.literal(false).default(false),
  redirectResponseCode: z.literal('PERMANENT_REDIRECT'), pathRedirect: z.never().optional(), prefixRedirect: z.never().optional(),
});

export async function observeGoogleHttps(context: EngineContext, selected: Desired, path: string, engine: Pick<OpenTofuEngine, 'inspectState'>,
  probe = directHealth, trafficHostname = selected.hostname, prepareOnly = false): Promise<FrontendObservation> {
  const project = context.gcpProjectId;
  const short = googleFrontendName(context.environment.id, selected.hostname);
  const hosts = frontendHosts(context.environment.id, selected.hostname, selected.externalHostnames);
  const prior = (context.environment.platformBindings.engine as { httpsFrontend?: FrontendReceipt } | undefined)?.httpsFrontend;
  if (!isDeepStrictEqual(prior?.externalHostnames ?? [], selected.externalHostnames ?? [])
    && (prior?.externalHostnames?.length || (prior && !prepareOnly))) {
    throw new Error('Keep the external hostnames on the existing Google route. Review its retirement before changing them.');
  }
  const google = new GoogleHttpsFrontendReader(project, context.region, short, await context.adapter.engineAccessToken());
  const authorizations = await Promise.all(hosts.map(h => google.read('dnsAuthorizations', h.name)));
  if (!prepareOnly && hosts.length > 1 && !prior && authorizations.every(item => item === undefined)) {
    throw new Error('Prepare verification for the external hostnames with the web service private first. Leave existing traffic unchanged.');
  }
  const absent: FrontendObservation = { phase: 'authorize', records: [], fingerprint: 'absent', publicReady: false };
  if (hosts.length === 1 && authorizations[0] === undefined && !prepareOnly) return absent;
  const state = await engine.inspectState({ backend: gcpEngineBackend, state: context.state, auth: context.auth, configuration: { files: {}, resources: {} },
    exactIntegerField: 'forwarding_rule_id',
    project: value => stateSchema.parse(value).values?.root_module.resources.filter(r => frontendAddress(r.address) && r.mode === 'managed')
      .map(r => ({ address: r.address, tainted: r.tainted, id: r.values.id, native: r.values.forwarding_rule_id, dns: r.values.dns_resource_record })) ?? [] });
  if (!state.ok) throw new Error(proofError);
  if (prepareOnly) {
    if (trafficHostname !== selected.hostname || getDnsOwnedDomain(context.environment, owner)
      || (prior && (prior.dnsPublication !== 'unstarted' || prior.redirectHttpAttempted || prior.hostname !== selected.hostname
        || prior.service !== selected.service || !isDeepStrictEqual(prior.zone, dnsZoneIdentity(selected.dns)) || prior.connectionScope !== selected.dns.connectionScope))
      || (state.present && state.value.some(r => !hosts.some((h, i) => r.address === h.address && authorizations[i] !== undefined)))) throw new Error(privateConflict);
    const existing = await Promise.all([google.read('certificates'), google.read('forwardingRules'), google.readRedirect('forwardingRules')]);
    if (existing.some(resource => resource !== undefined)) throw new Error(privateConflict);
  }
  const stamp: string[] = [];
  const external: ExternalHost[] = [];
  const records: DesiredDnsRecord[] = [];
  for (const [index, host] of hosts.entries()) {
    const raw = authorizations[index];
    const saved = state.present ? state.value.find(r => r.address === host.address) : undefined;
    if (raw === undefined) {
      if (saved || !prepareOnly) throw new Error(proofError);
      stamp.push(host.name, 'absent');
      if (index) external.push({ name: host.domain });
      continue;
    }
    const parsed = authSchema.safeParse(raw);
    const path = 'dnsAuthorizations/' + host.name;
    const id = 'projects/' + project + '/locations/global/' + path;
    if (!parsed.success || parsed.data.domain !== host.domain || !await google.matchesCertificateResource(parsed.data.name, path)) throw new Error(proofError);
    const proof = parsed.data.dnsResourceRecord;
    const label = name(proof.name);
    const target = name(proof.data);
    const stored = z.array(dnsRecord).length(1).safeParse(saved?.dns);
    if (!/^_acme-challenge_[a-z0-9-]+\./.test(label) || label.slice(label.indexOf('.') + 1) !== host.domain
      || !dnsHostnameSchema.safeParse(target).success || !target.endsWith('.authorize.certificatemanager.goog')
      || saved?.tainted || saved?.id !== id || !stored.success
      || !stored.data.some(row => name(row.name) === label && name(row.data) === target)) throw new Error(proofError);
    const record: DesiredDnsRecord = { key: 'certificate', purpose: 'verification', name: label, type: 'CNAME', values: [target], ttl: 300, proxied: false };
    // Only the primary hostname belongs to the managed DNS zone.
    if (index) external.push({ name: host.domain, proof: record });
    else records.push(record);
    stamp.push(id, label, target);
  }
  const extra = external.length ? { external } : {};
  if (prepareOnly) return !external.length && !records.length ? absent
    : { ...extra, phase: 'authorize', records, publicReady: false, fingerprint: fingerprint(stamp) };
  if (!state.present) throw new Error(proofError);
  const cert = await google.read('certificates');
  const forward = await google.read('forwardingRules');
  const c = cert === undefined ? undefined : certSchema.parse(cert).managed;
  if (c) {
    if (c.domains.length !== hosts.length || c.dnsAuthorizations.length !== hosts.length) throw new Error(proofError);
    for (const host of hosts) {
      const reference = c.dnsAuthorizations.find(ref => ref.endsWith('/dnsAuthorizations/' + host.name));
      if (!c.domains.includes(host.domain) || !reference
        || !await google.matchesCertificateResource(reference, 'dnsAuthorizations/' + host.name)) throw new Error(proofError);
    }
  }
  stamp.push(c?.state ?? 'no-certificate', String(forward !== undefined));
  const result: FrontendObservation = { ...extra, phase: 'serve', publicReady: false, records, fingerprint: fingerprint(stamp) };
  // With per-project DNS authorization the certificate can be issued before the paid IPv4 listener exists.
  // A previously running listener is kept if Google temporarily cannot confirm renewal.
  if (!c || c.state !== 'ACTIVE') {
    if (!forward && state.value.some(resource => resource.address.endsWith('.http_redirect'))) {
      throw new Error(c
        ? 'The HTTP redirect is already owned. Wait for the Google certificate to be active before reconciling the listeners.'
        : 'The HTTPS certificate and listener are absent while Google redirect resources remain. Use the reviewed frontend retirement and recreation steps after moving any remaining traffic to a working route.');
    }
    return { ...result, phase: forward ? 'serve' : 'certificate' };
  }
  if (!forward) return result;
  const f = forwardSchema.parse(forward);
  const rule = state.value.find(r => r.address === 'google_compute_global_forwarding_rule.https');
  const expectedRule = 'projects/' + project + '/global/forwardingRules/' + short;
  if (rule?.tainted || rule?.id !== expectedRule || String(rule.native) !== f.id || !['443','443-443'].includes(f.portRange)
    || !f.target.endsWith('/projects/' + project + '/global/targetHttpsProxies/' + short) || !await probe(selected.hostname, path, f.IPAddress)) {
    throw new Error('The managed certificate, retained Google forwarding rule or direct HTTPS health response could not be verified. Keep the current traffic records.');
  }
  const [proxy, urlMap, backend, neg, entries] = await Promise.all([
    google.read('targetHttpsProxies').then(v => z.object({ urlMap: z.string(), certificateMap: z.string() }).parse(v)),
    google.read('urlMaps').then(v => z.object({ defaultService: z.string(), hostRules: z.array(z.unknown()).default([]) }).parse(v)),
    google.read('backendServices').then(v => z.object({ loadBalancingScheme: z.literal('EXTERNAL_MANAGED'),
      securityPolicy: z.string().optional(), edgeSecurityPolicy: z.string().optional(),
      backends: z.array(z.object({ group: z.string() })).length(1) }).parse(v)),
    google.read('networkEndpointGroups')
      .then(v => z.object({ networkEndpointType: z.literal('SERVERLESS'), cloudRun: z.object({ service: z.string(), tag: z.string().optional(), urlMask: z.string().optional() }) }).parse(v)),
    Promise.all(hosts.map(async h => {
      const entry = z.object({ hostname: z.literal(h.domain), certificates: z.array(z.string()).length(1) })
        .parse(await google.read('certificateMapEntries', h.name));
      return google.matchesCertificateResource(entry.certificates[0] ?? '', 'certificates/' + short);
    })),
  ]);
  const { serviceResourceName } = await import('./infrastructure-engine.js');
  const linked = (value: string, path: string) => value.endsWith('/projects/' + project + '/' + path + '/' + short);
  if (!await google.matchesCertificateResource(proxy.certificateMap, 'certificateMaps/' + short) || !entries.every(Boolean) || !linked(proxy.urlMap, 'global/urlMaps')
    || urlMap.hostRules.length || !linked(urlMap.defaultService, 'global/backendServices') || !linked(backend.backends[0]!.group, 'regions/' + context.region + '/networkEndpointGroups')
    || neg.cloudRun.service !== serviceResourceName(context, context.environment.name, selected.service) || neg.cloudRun.tag || neg.cloudRun.urlMask) {
    throw new Error('The Google HTTPS frontend no longer points exclusively to the reviewed Cloud Run service and managed certificate. Preserve its DNS.');
  }
  const policy = state.value.find(r => r.address === 'google_compute_security_policy.https');
  const policyId = 'projects/' + project + '/global/securityPolicies/' + short;
  if (backend.edgeSecurityPolicy || (policy && (policy.tainted || policy.id !== policyId))
    || (backend.securityPolicy && (!policy || !linked(backend.securityPolicy, 'global/securityPolicies')))) {
    throw new Error('The existing Google firewall policy is outside this review. Preserve it and verify ownership.');
  }
  if (selected.cloudArmorPreview || policy) {
    // Older saved previews also enabled full request logging. Require a new review before applying one.
    stamp.push('armor:preserve-logging');
    await google.requireArmorAccess();
    const current = await google.read('securityPolicies');
    if (current !== undefined) {
      const live = z.object({ selfLink: z.string(), fingerprint: z.string().min(1), type: z.literal('CLOUD_ARMOR'),
        rules: z.array(z.object({ priority: z.number(), preview: z.boolean().optional(), action: z.string() })) }).parse(current);
      if (!policy || !linked(live.selfLink, 'global/securityPolicies')
        || live.rules.some(r => r.priority === 2147483647 ? r.action !== 'allow' : !r.preview)) {
        throw new Error('The Google firewall has an existing or enforced policy. Preserve its rules and review ownership.');
      }
      stamp.push(live.fingerprint, backend.securityPolicy ?? 'unattached');
    } else if (backend.securityPolicy) throw new Error('The attached Google firewall policy could not be verified.');
  }
  if (selected.redirectHttp) {
    const redirect = await google.readRedirect('forwardingRules');
    result.httpReady = false;
    if (redirect !== undefined) {
      const redirectRule = forwardSchema.parse(redirect);
      const name = short + '-http';
      const ruleReceipt = state.value.find(r => r.address === 'google_compute_global_forwarding_rule.http_redirect');
      const [proxy, map] = await Promise.all([
        google.readRedirect('targetHttpProxies').then(v => z.object({ urlMap: z.string() }).parse(v)),
        google.readRedirect('urlMaps').then(v => z.object({ defaultUrlRedirect: redirectSchema,
          hostRules: z.array(z.object({ hosts: z.array(z.string()).length(1), pathMatcher: z.string() })).default([]),
          pathMatchers: z.array(z.object({ name: z.string(), defaultUrlRedirect: redirectSchema,
            pathRules: z.array(z.unknown()).max(0).optional(), routeRules: z.array(z.unknown()).max(0).optional() })).default([]),
        }).parse(v)),
      ]);
      if (ruleReceipt?.tainted || ruleReceipt?.id !== 'projects/' + project + '/global/forwardingRules/' + name || String(ruleReceipt.native) !== redirectRule.id
        || !['80', '80-80'].includes(redirectRule.portRange) || redirectRule.IPAddress !== f.IPAddress
        || !redirectRule.target.endsWith('/projects/' + project + '/global/targetHttpProxies/' + name)
        || !proxy.urlMap.endsWith('/projects/' + project + '/global/urlMaps/' + name) || map.hostRules.length !== external.length
        || map.pathMatchers.length !== external.length || map.defaultUrlRedirect.hostRedirect !== selected.hostname
        || hosts.slice(1).some(h => !map.hostRules.some(r => r.hosts[0] === h.domain && r.pathMatcher === h.name)
          || !map.pathMatchers.some(m => m.name === h.name && m.defaultUrlRedirect.hostRedirect === h.domain))) {
        throw new Error('The managed HTTP listener does not redirect the selected hostname to HTTPS on the same Google address.');
      }
      result.httpReady = true;
      stamp.push(redirectRule.id);
    }
  }
  for (const host of external) {
    if (!await probe(host.name, path, f.IPAddress)) throw new Error('Google HTTPS did not answer for ' + host.name + '. Keep the existing DNS records.');
    if (result.httpReady === false) continue;
    Object.assign(host, await externalTraffic(host.name, f.IPAddress, path));
  }
  records.push({ key: 'traffic', name: trafficHostname, type: 'A', purpose: 'traffic', values: [f.IPAddress], ttl: 300, proxied: false });
  // During a Worker transfer, its existing owner keeps the public record. This DNS owner stages
  // the dedicated address on a separate name. The handoff independently checks the public RRset.
  if (trafficHostname !== selected.hostname) {
    const traffic = records.filter(record => record.purpose === 'traffic');
    const publicReady = result.httpReady !== false && Boolean(context.environment.platformBindings.directDomain)
      && (await directAddresses(selected.hostname, traffic, trafficHostname)).length > 0 && await domainHttpsReady(selected.hostname, path);
    return { ...result, publicReady, fingerprint: fingerprint([...stamp, f.id, f.IPAddress]) };
  }
  const publicA = await new PublicDnsClient().queryRecords(selected.hostname, 1, AbortSignal.timeout(10_000));
  const publicV6 = await new PublicDnsClient().queryRecords(selected.hostname, 28, AbortSignal.timeout(10_000));
  if (publicV6.status !== 'known' || ![0, 3].includes(publicV6.code) || publicV6.answers.length) {
    throw new Error('The dedicated IPv4 Google frontend requires an unambiguous public IPv6 lookup. Preserve any existing AAAA or CNAME traffic.');
  }
  const publicReady = result.httpReady !== false && publicA.status === 'known' && publicA.code === 0 && publicA.answers.length === 1 && publicA.answers[0]?.type === 1
    && name(publicA.answers[0].name) === selected.hostname && publicA.answers[0].data === f.IPAddress && publicV6.status === 'known'
    && publicV6.code === 0 && !publicV6.answers.length && await domainHttpsReady(selected.hostname, path);
  return { ...result, publicReady, fingerprint: fingerprint([...stamp, f.id, f.IPAddress]) };
}

export function loadBalancerOrigin(env: EnvironmentSpec, target: EngineContext['environment']): string | undefined {
  if (!target.platformBindings.edgeDomain && !target.platformBindings.directDomain) return;
  const intent = forwardedDirectRoute(env, target);
  if (intent && 'blocked' in intent) throw new Error(intent.blocked);
  if (!intent?.review || !intent.loadBalancer) return;
  return stagedOrigin(intent.review.hostname, intent.review.zone.zoneName);
}

function stagedOrigin(hostname: string, zoneName: string) {
  return 'hv-lb-' + fingerprint(hostname).slice(0, 12) + '.' + zoneName;
}

/** A missing local DNS journal is common after a fresh checkout. Verify the original zone
 * directly before releasing the global address, even on the computer that created it. */
export async function verifyFrontendRelease(ctx: CommandContext, params: EnginePlanParams, context: EngineContext, prior: FrontendReceipt, removingDns: boolean) {
  const local = getDnsBindingSelection(context.environment, owner);
  const zone = prior.zone ?? local?.zone;
  if (!zone || local && !isDeepStrictEqual(zone, local.zone)) throw new Error('Restore the original Google frontend DNS zone receipt before retiring it.');
  const connection = await resolveDnsConnection({ context: ctx, zone, connectionScope: prior.connectionScope ?? local?.connectionScope,
    scopeHints: [parseGitHubRepoFromRemote(params.project.gitRemoteUrl), prior.hostname, zone.zoneName].filter((s): s is string => Boolean(s)) });
  if ('blocked' in connection) throw new Error(connection.blocked);
  const verifiedZone = await connection.observer.observeZone();
  if (verifiedZone.status !== 'present' || verifiedZone.value.visibility !== 'public') throw new Error('The original public DNS zone could not be verified.');
  const values = async (host: string, type: 'A' | 'CNAME') => {
    const rrset = await connection.observer.observeRecordSets(host, type);
    if (rrset.status === 'unknown') throw new Error('Google frontend DNS records could not be verified.');
    return rrset.status === 'absent' ? [] : rrset.value.flatMap(record => record.values.map(name));
  };
  const staged = stagedOrigin(prior.hostname, zone.zoneName);
  if ((await values(prior.hostname, 'CNAME')).includes(staged)) throw new Error('The public hostname still points to the staged load balancer address. Restore or release its traffic record before removing the frontend.');
  const short = googleFrontendName(context.environment.id, prior.hostname);
  const google = new GoogleHttpsFrontendReader(context.gcpProjectId, context.region, short, await context.adapter.engineAccessToken());
  const backend = await google.read('backendServices');
  if (backend !== undefined) {
    const { securityPolicy, edgeSecurityPolicy } = z.object({ securityPolicy: z.string().optional(), edgeSecurityPolicy: z.string().optional() }).parse(backend);
    if (securityPolicy || edgeSecurityPolicy) throw new Error('Review removal of the attached firewall separately before retiring Google HTTPS or its DNS.');
  }
  if (removingDns) return;
  if (getDnsOwnedDomain(context.environment, owner)) throw new Error('Finish the reviewed Google frontend DNS retirement before releasing its address.');
  const [auth, address] = await Promise.all([google.read('dnsAuthorizations'), google.read('addresses')]);
  for (const host of frontendHosts(context.environment.id, prior.hostname, prior.externalHostnames).slice(1)) {
    const raw = await google.read('dnsAuthorizations', host.name);
    const dns = new PublicDnsClient();
    if (raw !== undefined) {
      const entry = authSchema.parse(raw);
      const label = name(entry.dnsResourceRecord.name);
      if (entry.domain !== host.domain || !await google.matchesCertificateResource(entry.name, 'dnsAuthorizations/' + host.name)
        || !label.startsWith('_acme-challenge_') || label.slice(label.indexOf('.') + 1) !== host.domain) throw new Error(proofError);
      const answer = await dns.queryRecords(label, 5, AbortSignal.timeout(10_000));
      if (answer.status !== 'known' || ![0, 3].includes(answer.code) || answer.answers.length) {
        throw new Error('Confirm removal of the external verification CNAME for ' + host.domain + ' before retiring its authorization.');
      }
    }
    if (address !== undefined) {
      const ip = z.object({ address: z.string().refine(value => isIP(value) === 4) }).parse(address).address;
      const answer = await dns.queryRecords(host.domain, 1, AbortSignal.timeout(10_000));
      if (answer.status !== 'known' || ![0, 3].includes(answer.code) || answer.answers.some(row => row.type !== 1 || row.data === ip)) {
        throw new Error('Verify that ' + host.domain + ' no longer uses this Google address before releasing it.');
      }
    }
  }
  const proof = auth === undefined ? prior.proofName : name(authSchema.parse(auth).dnsResourceRecord.name);
  if (!proof && !local && (prior.dnsPublication !== 'unstarted' || address !== undefined)) throw new Error('The original DNS proof could not be identified. Restore the DNS ownership journal to verify its retirement.');
  if (proof && (!proof.startsWith('_acme-challenge_') || !proof.endsWith('.' + prior.hostname) || (await values(proof, 'CNAME')).length)) {
    throw new Error('The original certificate verification record must be released through its DNS ownership plan.');
  }
  if ((await values(staged, 'A')).length) throw new Error('The staged load balancer address still has a DNS record in its original zone.');
  if (address !== undefined && (await values(prior.hostname, 'A')).includes(z.object({ address: z.string().refine(value => isIP(value) === 4) }).parse(address).address)) {
    throw new Error('The original public DNS record still sends traffic to this Google address. Retire its DNS ownership first.');
  }
}

export async function planGoogleHttpsRoute(ctx: CommandContext, params: EnginePlanParams, context: EngineContext, prior?: FrontendReceipt): Promise<{ observed?: FrontendObservation; stage?: ReturnType<typeof persistDnsPlanRun> }> {
  const env = params.spec.environments[params.environmentName]!;
  const selected = env.googleHttpsLoadBalancer;
  const staged = selected && loadBalancerOrigin(env, context.environment);
  if (selected && prior && (selected.hostname !== prior.hostname || selected.service !== prior.service)) throw new Error('Retire the previously owned Google HTTPS frontend before changing its hostname or service.');
  const domain = getDnsOwnedDomain(context.environment, owner);
  if (domain && selected && domain !== selected.hostname || domain && prior && domain !== prior.hostname) throw new Error('The retained Google HTTPS DNS ownership differs from the current hostname.');
  if (!selected && prior) await verifyFrontendRelease(ctx, params, context, prior, Boolean(domain));
  if (!selected && !domain) return {};
  if (!selected && !prior) throw new Error('The retained Google HTTPS DNS has no matching original frontend ownership.');
  const engine = await openTofuEngine();
  if ('blocked' in engine) throw new Error(engine.blocked);
  const observed = selected ? await observeGoogleHttps(context, selected, env.services[selected.service]!.healthCheckPath ?? '/', engine,
    undefined, staged, env.services[selected.service]?.public === false) : undefined;
  if (selected && observed) requirePublicRoute(selected, observed, staged);
  if (observed?.phase === 'authorize') {
    if (domain) throw new Error('The previous certificate authorization disappeared while DNS was still held. Preserve existing traffic.');
    return { observed };
  }
  const records = observed?.records ?? [];
  const protectNewPublicDns = !staged && selected?.redirectHttp && observed?.httpReady === false
    && !readDnsOwnedRecords(ctx, context.environment, owner).some(record => record.type === 'A' && record.name === selected.hostname);
  const prepared = await prepareDnsEnginePlan({ ctx, project: params.project, environment: context.environment, owner,
    domain: selected?.hostname ?? domain!, environmentSpec: selected ? { ...env, domain: selected.hostname, dns: selected.dns } : env,
    records: protectNewPublicDns ? records.filter(record => record.purpose !== 'traffic') : records, remove: !selected, ...(selected && { retainExistingTypes: ['A'] }) });
  if (prepared.blocked) throw new Error(prepared.blocked.join(' '));
  if (prepared.ready && selected && observed) await verifyFrontendPrerequisites(selected, observed, staged);
  return { observed, ...(!prepared.ready && { stage: persistDnsPlanRun(ctx, { ...params, environment: context.environment, prepared,
    source: { kind: sourceKind, domain: selected?.hostname ?? domain, fingerprint: observed?.fingerprint, remove: !selected } }) }) };
}

function requirePublicRoute(selected: Desired, observed: FrontendObservation, staged?: string) {
  if ((selected.loadBalancerOnly || selected.cloudArmorPreview) && (staged || observed.phase !== 'serve'
    || !observed.publicReady || (selected.externalHostnames ?? []).some(h => !observed.external?.some(e => e.name === h && e.serving)))) {
    throw new Error('Verify Google HTTPS and public health on every hostname before restricting access or previewing Cloud Armor.');
  }
}

export async function verifyFrontendPrerequisites(selected: Desired, observed: FrontendObservation, staged?: string) {
  requirePublicRoute(selected, observed, staged);
  if (observed.records.length === 1) {
    const proofs = [{ name: selected.hostname, proof: observed.records[0] }, ...(observed.external ?? [])];
    if (!isDeepStrictEqual(proofs.map(h => h.name), [selected.hostname, ...selected.externalHostnames ?? []])) throw new Error(proofError);
    for (const host of proofs) {
      const proof = host.proof;
      if (!proof) throw new Error(proofError);
      const lookup = await new PublicDnsClient().queryRecords(proof.name, 5, AbortSignal.timeout(10_000));
      const row = lookup.status === 'known' && lookup.code === 0 && lookup.answers.length === 1 && lookup.answers[0];
      if (!row || row.type !== 5 || name(row.name) !== proof.name || name(row.data) !== proof.values[0]) throw new Error('Wait for the verification CNAME for ' + host.name + ' before creating its Google certificate.');
      const caa = await inspectDomainSecurity(host.name);
      if (certificateIssuerProblem(caa?.caa, 'pki.goog')) throw new Error('The CAA policy for ' + host.name + ' must allow Google Trust Services (pki.goog).');
    }
  }
  if (!staged && observed.phase === 'serve' && !observed.records.some(r => r.purpose === 'traffic')) {
    const lookups = await Promise.all(([1, 5, 28] as const).map(type => new PublicDnsClient().queryRecords(selected.hostname, type, AbortSignal.timeout(10_000))));
    const [a, cname, aaaa] = lookups;
    if (lookups.some(r => r.status !== 'known' || ![0, 3].includes(r.code)) || !a || a.status !== 'known'
      || cname?.status !== 'known' || cname.answers.length || aaaa?.status !== 'known' || aaaa.answers.length
      || a.answers.some(row => row.type !== 1 || !selected.dns.adoptRecords?.some(r => r.type === 'A' && r.name === selected.hostname && r.values.includes(row.data)))) {
      throw new Error('Before provisioning a paid listener, confirm a vacant public hostname or explicitly adopt its current IPv4 record. Existing CNAME and IPv6 routes stay in service.');
    }
  }
}

export async function checkGoogleHttpsDns(ctx: CommandContext, params: EnginePlanParams, descriptor: DnsPlanDescriptor, source: Record<string, unknown>) {
  const { resolveEngineContext } = await import('./infrastructure-engine.js');
  const context = await resolveEngineContext(ctx, params.project, params.spec, params.environmentName);
  if ('blocked' in context) throw new Error(context.blocked);
  const env = params.spec.environments[params.environmentName]!;
  const selected = env.googleHttpsLoadBalancer;
  if (descriptor.owner !== owner || descriptor.domain !== source.domain || source.remove !== !selected) throw new Error('The reviewed Google frontend DNS intent changed.');
  if (!selected) {
    const prior = (context.environment.platformBindings.engine as { httpsFrontend?: FrontendReceipt } | undefined)?.httpsFrontend;
    if (!prior || prior.hostname !== descriptor.domain) throw new Error('The original frontend receipt must match the reviewed DNS retirement.');
    await verifyFrontendRelease(ctx, params, context, prior, true);
    if (getDnsOwnedDomain(context.environment, owner) !== descriptor.domain) throw new Error('The retired frontend DNS is no longer owned by this environment.');
    return;
  }
  if (env.services[selected.service]?.public === false) throw new Error('A private service cannot publish Google frontend DNS.');
  if (selected.hostname !== descriptor.domain || !isDeepStrictEqual(dnsZoneIdentity(selected.dns), descriptor.zone)) throw new Error('The selected Google hostname or DNS zone changed.');
  const engine = await openTofuEngine();
  if ('blocked' in engine) throw new Error(engine.blocked);
  const observation = await observeGoogleHttps(context, selected, env.services[selected.service]!.healthCheckPath ?? '/', engine, undefined, loadBalancerOrigin(env, context.environment));
  requirePublicRoute(selected, observation, loadBalancerOrigin(env, context.environment));
  if (observation.fingerprint !== source.fingerprint) throw new Error('Google’s certificate authorization or public route changed after review.');
  const proofName = observation.records.find(record => record.purpose === 'verification')?.name;
  const current = ctx.repos.environments.findById(context.environment.id);
  const binding = current?.platformBindings.engine as { httpsFrontend?: FrontendReceipt } | undefined;
  if (!current || !proofName || binding?.httpsFrontend?.hostname !== selected.hostname) throw new Error('The original Google authorization receipt must match this DNS change.');
  // Journal the proof name before the first provider write, including a write whose acknowledgement is lost.
  if ((binding.httpsFrontend.proofName !== proofName || binding.httpsFrontend.dnsPublication !== 'attempted')
    && !ctx.repos.environments.replacePlatformBindingsIfUnchanged(current, { ...current.platformBindings, engine: { ...binding,
      httpsFrontend: { ...binding.httpsFrontend, proofName, dnsPublication: 'attempted' } } })) throw new Error('The Google DNS publication receipt changed. Review a fresh plan.');
}

/** A lost delete acknowledgement or already-absent native graph can finish only after all component reads agree. */
export async function googleHttpsAbsent(context: EngineContext, receipt: FrontendReceipt, engine: Pick<OpenTofuEngine, 'inspectState'>): Promise<boolean> {
  if (getDnsOwnedDomain(context.environment, owner)) return false;
  const short = googleFrontendName(context.environment.id, receipt.hostname);
  const google = new GoogleHttpsFrontendReader(context.gcpProjectId, context.region, short, await context.adapter.engineAccessToken());
  if (!await google.allAbsent(receipt.redirectHttpAttempted === true)) return false;
  for (const host of frontendHosts(context.environment.id, receipt.hostname, receipt.externalHostnames).slice(1)) {
    if (await google.read('dnsAuthorizations', host.name) !== undefined
      || await google.read('certificateMapEntries', host.name) !== undefined) return false;
  }
  const state = await engine.inspectState({ backend: gcpEngineBackend, state: context.state, auth: context.auth, configuration: { files: {}, resources: {} },
    project: value => stateSchema.parse(value).values?.root_module.resources.some(row => frontendAddress(row.address)) ?? false });
  return state.ok && (!state.present || state.value === false);
}
