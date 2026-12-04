import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { get } from 'node:https';
import { handoffReviewSchema } from '../domain/plan/domain-handoff.js';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { googleFrontendName } from '../adapters/providers/gcp/tofu/gcp-https-load-balancer.js';
import { gcpEngineBackend } from '../adapters/providers/gcp/tofu/gcp-engine.backend.js';
import { inspectDomainSecurity, certificateIssuerProblem } from '../domain/services/domain-security.service.js';
import { dnsZoneIdentity } from '../domain/services/dns-policy.service.js';
import type { OpenTofuEngine } from '../adapters/engine/opentofu/engine.js';
import type { EngineContext } from './infrastructure-engine.js';
import type { EnvironmentSpec } from '../domain/spec/spec.schema.js';
import type { EnginePlanParams } from './cloud-engines.js';
import type { CommandContext } from './context.js';
import { getDnsOwnedDomain, prepareDnsEnginePlan, type DesiredDnsRecord, type DnsPlanDescriptor } from './dns-engine.js';
import { persistDnsPlanRun } from './dns-hosting.js';
import { domainHttpsReady } from './infrastructure-engine-domain.js';
import { openTofuEngine } from './engine-shared.js';
import { PublicDnsClient, normalizeDnsName } from '../adapters/dns/public-dns.client.js';

const owner = 'google-https';
const sourceKind = 'google-https-frontend';
type Desired = NonNullable<EnvironmentSpec['googleHttpsLoadBalancer']>;
export type FrontendReceipt = Pick<Desired, 'hostname' | 'service'>;
const stateSchema = z.object({ format_version: z.string(), values: z.object({ root_module: z.object({ resources: z.array(
  z.object({ address: z.string(), mode: z.string(), tainted: z.boolean().optional(), values: z.record(z.string(), z.unknown()) })) }) }).optional() });
const dnsRecord = z.object({ name: z.string(), type: z.literal('CNAME'), data: z.string() });
const authSchema = z.object({ name: z.string(), domain: z.string(), type: z.literal('PER_PROJECT_RECORD'), dnsResourceRecord: dnsRecord });
const certSchema = z.object({ managed: z.object({ domains: z.array(z.string()), state: z.string(), dnsAuthorizations: z.array(z.string()) }) });
const forwardSchema = z.object({ id: z.string(), IPAddress: z.string(), IPProtocol: z.literal('TCP'), portRange: z.string(), target: z.string() });
const proofError = 'The saved Google certificate authorization and its current DNS proof differ. Preserve the current DNS.';
type Observation = { phase: 'authorize' | 'certificate' | 'serve'; records: DesiredDnsRecord[]; fingerprint: string; publicReady: boolean };
const fingerprint = (values: unknown) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const name = normalizeDnsName;

async function providerGet(url: URL, accessToken: string) {
  const res = await fetch(url, { headers: { Authorization: 'Bearer ' + accessToken }, redirect: 'error', signal: AbortSignal.timeout(12_000) });
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error('The selected Google frontend could not be read (HTTP ' + res.status + '). Check its reviewed project access.');
  return await res.json() as unknown;
}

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

/** Correlate the live project-scoped native objects with the original private OpenTofu resource identities. */
export async function observeGoogleHttps(context: EngineContext, selected: Desired, path: string, engine: Pick<OpenTofuEngine, 'inspectState'>, probe = directHealth): Promise<Observation> {
  const project = context.gcpProjectId;
  const short = googleFrontendName(context.environment.id, selected.hostname);
  const certificateRoot = 'projects/' + project + '/locations/global';
  const certificate = (resource: string) => new URL('https://certificatemanager.googleapis.com/v1/' + certificateRoot + '/' + resource + '/' + short);
  const compute = (resource: string) => new URL('https://compute.googleapis.com/compute/v1/projects/' + project + '/global/' + resource + '/' + short);
  const authId = certificateRoot + '/dnsAuthorizations/' + short;
  const token = await context.adapter.engineAccessToken();
  const auth = await providerGet(certificate('dnsAuthorizations'), token);
  if (!auth) return { phase: 'authorize', records: [], fingerprint: 'absent', publicReady: false };
  const parsed = authSchema.safeParse(auth);
  if (!parsed.success || parsed.data.domain !== selected.hostname) throw new Error(proofError);
  const nativeProject = parsed.data.name.split('/')[1];
  if (!nativeProject || nativeProject !== project && !/^\d+$/.test(nativeProject)
    || parsed.data.name !== 'projects/' + nativeProject + '/locations/global/dnsAuthorizations/' + short) throw new Error(proofError);
  const certMatches = (value: string, suffix: string) => [project, nativeProject].some(p => {
    const resource = 'projects/' + p + '/locations/global/' + suffix;
    return value === resource || value === '//certificatemanager.googleapis.com/' + resource;
  });
  const proof = parsed.data.dnsResourceRecord;
  const label = name(proof.name);
  if (!label.endsWith('.' + selected.hostname) || !/^_acme-challenge_[a-z0-9-]+\./.test(label) || !name(proof.data).endsWith('.authorize.certificatemanager.goog')) throw new Error(proofError);
  const state = await engine.inspectState({ backend: gcpEngineBackend, state: context.state, auth: context.auth, configuration: { files: {}, resources: {} },
    project: value => stateSchema.parse(value).values?.root_module.resources.filter(r => r.address.endsWith('.https') && r.mode === 'managed' && !r.tainted)
      .map(r => ({ address: r.address, id: r.values.id, native: r.values.forwarding_rule_id, dns: r.values.dns_resource_record })) ?? [] });
  if (!state.ok || !state.present) throw new Error(proofError);
  const saved = state.value.find(r => r.address === 'google_certificate_manager_dns_authorization.https');
  const storedProof = z.array(dnsRecord).length(1).safeParse(saved?.dns);
  if (saved?.id !== authId || !storedProof.success || name(storedProof.data[0]!.name) !== label || name(storedProof.data[0]!.data) !== name(proof.data)) throw new Error(proofError);
  const records: DesiredDnsRecord[] = [{ key: 'certificate', purpose: 'verification', name: label, type: 'CNAME', values: [name(proof.data)], ttl: 300, proxied: false }];
  const stamp = [authId, label, name(proof.data)];
  const cert = await providerGet(certificate('certificates'), token);
  const forward = await providerGet(compute('forwardingRules'), token);
  const result: Observation = { phase: 'serve', publicReady: false, records, fingerprint: fingerprint(stamp) };
  const c = cert === undefined ? undefined : certSchema.parse(cert).managed;
  // With per-project DNS authorization the certificate can be issued before the paid IPv4 listener exists.
  // A previously running listener is kept if Google temporarily cannot confirm renewal.
  if (!c || c.state !== 'ACTIVE') return { ...result, phase: forward ? 'serve' : 'certificate' };
  if (!forward) return result;
  const f = forwardSchema.parse(forward);
  const rule = state.value.find(r => r.address === 'google_compute_global_forwarding_rule.https');
  const expectedRule = 'projects/' + project + '/global/forwardingRules/' + short;
  if (c.domains.length !== 1 || c.domains[0] !== selected.hostname || c.dnsAuthorizations.length !== 1 || !certMatches(c.dnsAuthorizations[0]!, 'dnsAuthorizations/' + short)
    || rule?.id !== expectedRule || String(rule.native) !== f.id || !['443','443-443'].includes(f.portRange)
    || !f.target.endsWith('/projects/' + project + '/global/targetHttpsProxies/' + short) || !await probe(selected.hostname, path, f.IPAddress)) {
    throw new Error('The managed certificate, retained Google forwarding rule or direct HTTPS health response could not be verified. Keep the current traffic records.');
  }
  const [proxy, urlMap, backend, neg, entry] = await Promise.all([
    providerGet(compute('targetHttpsProxies'), token).then(v => z.object({ urlMap: z.string(), certificateMap: z.string() }).parse(v)),
    providerGet(compute('urlMaps'), token).then(v => z.object({ defaultService: z.string(), hostRules: z.array(z.unknown()).default([]) }).parse(v)),
    providerGet(compute('backendServices'), token).then(v => z.object({ loadBalancingScheme: z.literal('EXTERNAL_MANAGED'),
      backends: z.array(z.object({ group: z.string() })).length(1) }).parse(v)),
    providerGet(new URL('https://compute.googleapis.com/compute/v1/projects/' + project + '/regions/' + context.region + '/networkEndpointGroups/' + short), token)
      .then(v => z.object({ networkEndpointType: z.literal('SERVERLESS'), cloudRun: z.object({ service: z.string(), tag: z.string().optional(), urlMask: z.string().optional() }) }).parse(v)),
    providerGet(new URL(certificate('certificateMaps').href + '/certificateMapEntries/' + short), token)
      .then(v => z.object({ hostname: z.string(), certificates: z.array(z.string()).length(1) }).parse(v)),
  ]);
  const { serviceResourceName } = await import('./infrastructure-engine.js');
  const linked = (value: string, path: string) => value.endsWith('/projects/' + project + '/' + path + '/' + short);
  if (!certMatches(proxy.certificateMap, 'certificateMaps/' + short) || entry.hostname !== selected.hostname
    || !certMatches(entry.certificates[0]!, 'certificates/' + short) || !linked(proxy.urlMap, 'global/urlMaps')
    || urlMap.hostRules.length || !linked(urlMap.defaultService, 'global/backendServices') || !linked(backend.backends[0]!.group, 'regions/' + context.region + '/networkEndpointGroups')
    || neg.cloudRun.service !== serviceResourceName(context, context.environment.name, selected.service) || neg.cloudRun.tag || neg.cloudRun.urlMask) {
    throw new Error('The Google HTTPS frontend no longer points exclusively to the reviewed Cloud Run service and managed certificate. Preserve its DNS.');
  }
  records.push({ key: 'traffic', name: selected.hostname, type: 'A', purpose: 'traffic', values: [f.IPAddress], ttl: 300, proxied: false });
  const publicA = await new PublicDnsClient().query(selected.hostname, 1, AbortSignal.timeout(10_000));
  const publicV6 = await new PublicDnsClient().query(selected.hostname, 28, AbortSignal.timeout(10_000));
  if (publicV6.status !== 'known' || ![0, 3].includes(publicV6.code) || publicV6.answers.length) {
    throw new Error('The dedicated IPv4 Google frontend requires an unambiguous public IPv6 lookup. Preserve any existing AAAA or CNAME traffic.');
  }
  const publicReady = publicA.status === 'known' && publicA.code === 0 && publicA.answers.length === 1 && publicA.answers[0]?.type === 1
    && name(publicA.answers[0].name) === selected.hostname && publicA.answers[0].data === f.IPAddress && publicV6.status === 'known'
    && publicV6.code === 0 && !publicV6.answers.length && await domainHttpsReady(selected.hostname, path);
  return { ...result, publicReady, fingerprint: fingerprint([...stamp, f.id, f.IPAddress]) };
}

export async function planGoogleHttpsRoute(ctx: CommandContext, params: EnginePlanParams, context: EngineContext, prior?: FrontendReceipt): Promise<{ observed?: Observation; stage?: ReturnType<typeof persistDnsPlanRun> }> {
  const env = params.spec.environments[params.environmentName]!;
  const selected = env.googleHttpsLoadBalancer;
  const moved = handoffReviewSchema.safeParse(context.environment.platformBindings.edgeDomain);
  if (selected && moved.success && selected.hostname === moved.data.hostname) throw new Error('The adopted Worker still owns this hostname. Keep it serving and use the dedicated hostname handoff workflow before changing its DNS owner.');
  if (selected && prior && (selected.hostname !== prior.hostname || selected.service !== prior.service)) throw new Error('Retire the previously owned Google HTTPS frontend before changing its hostname or service.');
  const domain = getDnsOwnedDomain(context.environment, owner);
  if (domain && selected && domain !== selected.hostname || domain && prior && domain !== prior.hostname) throw new Error('The retained Google HTTPS DNS ownership differs from the current hostname.');
  if (!selected && !domain) return {};
  if (!selected && !prior) throw new Error('The retained Google HTTPS DNS has no matching original frontend ownership.');
  const engine = await openTofuEngine();
  if ('blocked' in engine) throw new Error(engine.blocked);
  const observed = selected ? await observeGoogleHttps(context, selected, env.services[selected.service]!.healthCheckPath ?? '/', engine) : undefined;
  if (observed?.phase === 'authorize') {
    if (domain) throw new Error('The previous certificate authorization disappeared while DNS was still held. Preserve existing traffic.');
    return { observed };
  }
  const prepared = await prepareDnsEnginePlan({ ctx, project: params.project, environment: context.environment, owner,
    domain: selected?.hostname ?? domain!, environmentSpec: selected ? { ...env, domain: selected.hostname, dns: selected.dns } : env,
    records: observed?.records ?? [], remove: !selected, ...(selected && { retainExistingTypes: ['A'] }) });
  if (prepared.blocked) throw new Error(prepared.blocked.join(' '));
  if (prepared.ready && selected && observed && observed.records.length === 1) {
    const proof = observed.records[0]!;
    const lookup = await new PublicDnsClient().query(proof.name, 5, AbortSignal.timeout(10_000));
    const row = lookup.status === 'known' && lookup.code === 0 && lookup.answers.length === 1 && lookup.answers[0];
    if (!row || row.type !== 5 || name(row.name) !== proof.name || name(row.data) !== proof.values[0]) throw new Error('Wait for public DNS to resolve Google’s certificate authorization before reviewing the dedicated HTTPS frontend.');
    const caa = await inspectDomainSecurity(selected.hostname);
    if (certificateIssuerProblem(caa?.caa, 'pki.goog')) throw new Error('Google Trust Services (pki.goog) must be allowed by the effective public CAA policy before preparing this certificate.');
  }
  if (selected && prepared.ready && observed?.phase === 'serve' && !observed.records.some(r => r.purpose === 'traffic')) {
    const lookups = await Promise.all(([1, 5, 28] as const).map(type => new PublicDnsClient().query(selected.hostname, type, AbortSignal.timeout(10_000))));
    const [a, cname, aaaa] = lookups;
    if (lookups.some(r => r.status !== 'known' || ![0, 3].includes(r.code)) || !a || a.status !== 'known'
      || cname?.status !== 'known' || cname.answers.length || aaaa?.status !== 'known' || aaaa.answers.length
      || a.answers.some(row => row.type !== 1 || !selected.dns.adoptRecords?.some(r => r.type === 'A' && r.name === selected.hostname && r.values.includes(row.data)))) {
      throw new Error('Before provisioning a paid listener, confirm a vacant public hostname or explicitly adopt its current IPv4 record. Existing CNAME and IPv6 routes stay in service.');
    }
  }
  return { observed, ...(!prepared.ready && { stage: persistDnsPlanRun(ctx, { ...params, environment: context.environment, prepared,
    source: { kind: sourceKind, domain: selected?.hostname ?? domain, fingerprint: observed?.fingerprint, remove: !selected } }) }) };
}

export async function checkGoogleHttpsDns(ctx: CommandContext, params: EnginePlanParams, descriptor: DnsPlanDescriptor, source: Record<string, unknown>) {
  const { resolveEngineContext } = await import('./infrastructure-engine.js');
  const context = await resolveEngineContext(ctx, params.project, params.spec, params.environmentName);
  if ('blocked' in context) throw new Error(context.blocked);
  const env = params.spec.environments[params.environmentName]!;
  const selected = env.googleHttpsLoadBalancer;
  if (descriptor.owner !== owner || descriptor.domain !== source.domain || source.remove !== !selected) throw new Error('The reviewed Google frontend DNS intent changed.');
  if (!selected) {
    if (getDnsOwnedDomain(context.environment, owner) !== descriptor.domain) throw new Error('The retired frontend DNS is no longer owned by this environment.');
    return;
  }
  if (selected.hostname !== descriptor.domain || !isDeepStrictEqual(dnsZoneIdentity(selected.dns), descriptor.zone)) throw new Error('The selected Google hostname or DNS zone changed.');
  const engine = await openTofuEngine();
  if ('blocked' in engine) throw new Error(engine.blocked);
  const observation = await observeGoogleHttps(context, selected, env.services[selected.service]!.healthCheckPath ?? '/', engine);
  if (observation.fingerprint !== source.fingerprint) throw new Error('Google’s certificate authorization or public route changed after review.');
}

/** A lost delete acknowledgement or already-absent native graph can finish only after all component reads agree. */
export async function googleHttpsAbsent(context: EngineContext, hostname: string, engine: Pick<OpenTofuEngine, 'inspectState'>): Promise<boolean> {
  if (getDnsOwnedDomain(context.environment, owner)) return false;
  const short = googleFrontendName(context.environment.id, hostname);
  const project = context.gcpProjectId;
  const cert = 'https://certificatemanager.googleapis.com/v1/projects/' + project + '/locations/global/';
  const compute = 'https://compute.googleapis.com/compute/v1/projects/' + project + '/';
  const resources = [
    ...['dnsAuthorizations','certificates','certificateMaps'].map(type => cert + type + '/' + short),
    cert + 'certificateMaps/' + short + '/certificateMapEntries/' + short,
    ...['backendServices','urlMaps','targetHttpsProxies','addresses','forwardingRules'].map(type => compute + 'global/' + type + '/' + short),
    compute + 'regions/' + context.region + '/networkEndpointGroups/' + short,
  ];
  const token = await context.adapter.engineAccessToken();
  const live = await Promise.all(resources.map(url => providerGet(new URL(url), token)));
  if (live.some(value => value !== undefined)) return false;
  const state = await engine.inspectState({ backend: gcpEngineBackend, state: context.state, auth: context.auth, configuration: { files: {}, resources: {} },
    project: value => stateSchema.parse(value).values?.root_module.resources.some(row => row.address.endsWith('.https')) ?? false });
  return state.ok && (!state.present || state.value === false);
}
