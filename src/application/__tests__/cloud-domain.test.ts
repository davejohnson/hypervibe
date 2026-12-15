import { afterEach, expect, it, vi } from 'vitest';
import { planCloudDomain, planCloudDomainRemoval, verifyCloudDomainDns } from '../cloud-domain.js';
import { cloudEngineFor, type EnginePlanParams } from '../cloud-engines.js';
import { planInfrastructureEngine } from '../infrastructure-engine.js';
import * as dns from '../dns-engine.js';
import * as hosting from '../dns-hosting.js';
import * as network from '../../utils/fetch-retry.js';
import type { CommandContext } from '../context.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';

const domain = 'shop.example.org';
const environment = { id: 'env-id', name: 'site', platformBindings: {} };
const ctx = { repos: { environments: { findByProjectAndName: () => environment } } } as unknown as CommandContext;
const saved = { planRunId: 'infra-plan', environmentName: 'site', specRevision: 1, actions: [], confirmActions: [], warnings: [] };
const params = (provider: 'aws' | 'azure') => ({ project: { id: 'app-id' }, specRevision: 1, environmentName: 'site',
  spec: { environments: { site: { domain, dns: { provider: 'cloudflare', zone: { id: 'zone', name: 'example.org', accountId: 'acct' } },
    hosting: { provider }, services: { web: { workloadKind: 'web', healthCheckPath: '/health' } } } } } } as unknown as EnginePlanParams);
const records = [{ key: 'route', name: domain, type: 'CNAME' as const, values: ['bound.example.net'], ttl: 300, purpose: 'traffic' as const }];
afterEach(() => vi.restoreAllMocks());

it.each(['aws', 'azure'] as const)('plans DNS on a serving %s target independently of a storage update', async provider => {
  const input = params(provider);
  const native = { ...saved, actions: [{ type: 'update' as const, id: 'storage:images', verified: true, billable: true,
    resource: { provider, kind: 'storage' as const, name: 'images' }, reason: 'Adjust storage' }], confirmActions: ['storage:images'] };
  const observe = vi.fn().mockResolvedValue({ identity: 'bound-web', records, serving: true });
  const prepare = vi.spyOn(dns, 'prepareDnsEnginePlan').mockResolvedValue({ actions: [], ready: false, descriptor: {} as never });
  const separate = { ...saved, planRunId: 'review-dns' };
  const persist = vi.spyOn(hosting, 'persistDnsPlanRun').mockReturnValue(separate);
  expect(await planCloudDomain(ctx, input, native, observe)).toMatchObject({ planRunId: 'review-dns', confirmActions: [] });
  expect(persist).toHaveBeenCalledOnce();
  prepare.mockResolvedValue({ actions: [], ready: false, blocked: ['Zone unavailable'] });
  expect(await planCloudDomain(ctx, input, native, observe)).toEqual(native);
  observe.mockResolvedValue({ identity: 'bound-web', records, serving: false });
  expect(await planCloudDomain(ctx, input, native, observe)).toEqual(native);
  expect(prepare).toHaveBeenCalledTimes(2);
  const workload = { ...native, actions: [{ ...native.actions[0]!, resource: { provider, kind: 'service' as const, name: 'web' } }] };
  expect(await planCloudDomain(ctx, input, workload, observe)).toEqual(workload);
  expect(observe).toHaveBeenCalledTimes(3);
  expect(persist).toHaveBeenCalledOnce();
  const descriptor = { owner: dns.cloudDomainDnsOwner(provider, domain), domain,
    zone: { provider: 'cloudflare', zoneName: 'example.org', zoneId: 'zone', scope: { accountId: 'acct' } } } as dns.DnsPlanDescriptor;
  const source = persist.mock.lastCall![1].source!;
  expect(await verifyCloudDomainDns(ctx, input, descriptor, source, observe)).toContain('changed');
  observe.mockResolvedValue({ identity: 'bound-web', records, serving: true });
  expect(await verifyCloudDomainDns(ctx, input, descriptor, source, observe)).toBeUndefined();
});

it.each(['aws', 'azure'] as const)('routes %s DNS through the reviewed DNS engine after native provisioning', async provider => {
  const input = params(provider);
  const engine = cloudEngineFor(input.spec, 'site')!;
  vi.spyOn(engine, 'plan').mockResolvedValue(saved);
  const observe = vi.fn().mockResolvedValue({ identity: 'native-web-id', records, serving: true });
  const original = Object.getOwnPropertyDescriptor(engine, 'observeDomain');
  Object.defineProperty(engine, 'observeDomain', { configurable: true, value: observe });
  try {
    const prepare = vi.spyOn(dns, 'prepareDnsEnginePlan').mockResolvedValue({ actions: [], ready: false, descriptor: {} as never });
    const dnsPlan = { ...saved, planRunId: 'exact-dns-plan' };
    vi.spyOn(hosting, 'persistDnsPlanRun').mockReturnValue(dnsPlan);
    expect(await planInfrastructureEngine(ctx, input)).toEqual({ ...dnsPlan, customDomain: { name: domain, status: 'pending' },
      customDomains: [{ name: domain, status: 'pending' }] });
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ domain, records, environment }));
    const suggestedDns = { ...input.spec.environments.site!.dns!, adoptRecords: [{ id: 'verified-id', name:domain, type:'CNAME' as const, values:['original.example.org'] }] };
    prepare.mockResolvedValue({actions:[],ready:false,blocked:['save the exact record'],suggestedDns});
    expect(await planInfrastructureEngine(ctx, input)).toEqual({blocked:['save the exact record'],suggestedDns,suggestedDnsHostname:domain});
    prepare.mockResolvedValue({ actions: [], ready: true });
    const fetch = vi.spyOn(network, 'fetchWithRetry').mockResolvedValue(new Response('wrong', { status: 503 }));
    expect(await planInfrastructureEngine(ctx, input)).toMatchObject({ customDomain: { name: domain, status: 'pending' } });
    fetch.mockResolvedValue(new Response('ok'));
    expect(await planInfrastructureEngine(ctx, input)).toMatchObject({ customDomain: { name: domain, status: 'serving' } });
    expect(String(fetch.mock.lastCall?.[0])).toBe('https://shop.example.org/health');
    observe.mockResolvedValue({ blocked: 'Cannot verify bound app.' });
    expect(await planInfrastructureEngine(ctx, input)).toEqual({ blocked: ['Cannot verify bound app.'] });
  } finally {
    if (original) Object.defineProperty(engine, 'observeDomain', original);
    else Reflect.deleteProperty(engine, 'observeDomain');
  }
});

it.each(['aws', 'azure'] as const)('batches pending %s hostnames into one reviewed DNS plan while reporting each hostname status', async provider => {
  const input = params(provider);
  const env = input.spec.environments.site!;
  const waiting = 'api.example.org';
  const third = 'later.example.org';
  env.domains = [{ domain: waiting, dns: env.dns }, { domain: third, dns: env.dns }];
  const observe = vi.fn(async (_ctx, _params, name) => ({
    identity: name, records: [{ ...records[0]!, name }], serving: true,
  }));
  vi.spyOn(network, 'fetchWithRetry').mockResolvedValue(new Response('healthy'));
  vi.spyOn(dns, 'prepareDnsEnginePlan')
    .mockResolvedValueOnce({ ready: true, actions: [] })
    .mockResolvedValueOnce({ ready: false, actions: [], descriptor: { domain: waiting } as never })
    .mockResolvedValueOnce({ ready: false, actions: [], descriptor: { domain: third } as never });
  const persistBatch = vi.spyOn(hosting, 'persistDnsPlanBatch').mockReturnValue({ ...saved, planRunId: 'batched-dns' });
  const result = await planCloudDomain(ctx, input, saved, observe);
  if ('blocked' in result) throw Error(result.blocked.join(' '));
  expect(result.planRunId).toBe('batched-dns');
  expect(persistBatch).toHaveBeenCalledOnce();
  expect(persistBatch.mock.calls[0]![1].entries.map(entry => entry.source?.domain)).toEqual([waiting, third]);
  expect(result.customDomains).toEqual([
    { name: domain, status: 'serving' },
    { name: waiting, status: 'pending' },
    { name: third, status: 'pending' },
  ]);
  expect(result.customDomain).toEqual({ name: domain, status: 'serving' });
  expect(observe.mock.calls.map(([, , name]) => name)).toEqual([domain, waiting, third]);
});

it.each(['aws', 'azure'] as const)('collects all %s suggestedDns record adoptions in one pass', async provider => {
  const input = params(provider);
  const env = input.spec.environments.site!;
  const second = 'www.example.org';
  env.domains = [{ domain: second, dns: env.dns }];
  const observe = vi.fn(async (_ctx, _params, name) => ({
    identity: name, records: [{ ...records[0]!, name }], serving: false,
  }));
  const firstSuggested = { ...env.dns!, adoptRecords: [{ id: 'rec-1', name: domain, type: 'CNAME' as const, values: ['old-1.example.net'] }] };
  const secondSuggested = { ...env.dns!, adoptRecords: [{ id: 'rec-2', name: second, type: 'CNAME' as const, values: ['old-2.example.net'] }] };
  vi.spyOn(dns, 'prepareDnsEnginePlan')
    .mockResolvedValueOnce({ actions: [], ready: false, blocked: ['save records'], suggestedDns: firstSuggested })
    .mockResolvedValueOnce({ actions: [], ready: false, blocked: ['save records'], suggestedDns: secondSuggested });
  const result = await planCloudDomain(ctx, input, saved, observe);
  expect(result).toEqual({
    blocked: ['save records'],
    suggestedDns: firstSuggested,
    suggestedDnsHostname: domain,
    suggestedDnsEntries: [
      { hostname: domain, dns: firstSuggested },
      { hostname: second, dns: secondSuggested },
    ],
  });
});

it.each(['aws', 'azure'] as const)('protects %s traffic before planning or applying teardown DNS removal', async provider => {
  const input = params(provider);
  input.spec = projectSpecSchema.parse({ version: 1, project: 'example', environments: {
    site: { hosting: { provider }, services: { web: {} } },
    live: { hosting: { provider: 'railway' }, services: { web: {} }, domain: 'live.example.org', domainProxy: true,
      domainTarget: { environment: 'site', service: 'web' }, maintenance: { enabled: true, mode: 'application', page: 'off' } },
  } });
  const engine = cloudEngineFor(input.spec, 'site')!;
  vi.spyOn(dns, 'ownedCloudDnsDomains').mockReturnValue([domain]);
  const prepare = vi.spyOn(dns, 'prepareDnsEnginePlan').mockResolvedValue({ actions: [], ready: false, descriptor: {} as never });
  vi.spyOn(hosting, 'persistDnsPlanRun').mockReturnValue(saved);
  const descriptor = { owner: dns.cloudDomainDnsOwner(provider, domain), domain } as dns.DnsPlanDescriptor;
  const source = { kind: 'cloud-domain', provider, domain, operation: 'teardown' };
  const blocked = /live.*traffic.*site/i;
  expect.soft(await verifyCloudDomainDns(ctx, input, descriptor, source, engine.observeDomain)).toMatch(blocked);
  expect(await engine.planTeardown!(ctx, input)).toEqual({ blocked: [expect.stringMatching(blocked)] });
  expect(prepare).not.toHaveBeenCalled();
  expect(await verifyCloudDomainDns(ctx, input, descriptor, { ...source, operation: 'remove' }, engine.observeDomain)).toBeUndefined();
});

it('batches multiple retired hostnames into one DNS removal plan', async () => {
  const input = params('aws');
  const retired = ['shop.example.org', 'www.example.org', 'env.example.org'];
  vi.spyOn(dns, 'ownedCloudDnsDomains').mockReturnValue(retired);
  const prepare = vi.spyOn(dns, 'prepareDnsEnginePlan').mockImplementation(async ({ domain: name }) => ({
    actions: [], ready: false, descriptor: { domain: name } as never,
  }));
  const persistBatch = vi.spyOn(hosting, 'persistDnsPlanBatch').mockReturnValue({ ...saved, planRunId: 'batched-remove' });
  const result = await planCloudDomainRemoval(ctx, input, true);
  expect(result).toEqual({ ...saved, planRunId: 'batched-remove' });
  expect(prepare).toHaveBeenCalledTimes(3);
  expect(persistBatch).toHaveBeenCalledOnce();
  expect(persistBatch.mock.calls[0]![1].entries.map(entry => entry.source)).toEqual(
    retired.map(name => ({ kind: 'cloud-domain', provider: 'aws', domain: name, operation: 'teardown' })),
  );
});

it('rechecks issuer authorization before applying Azure traffic and leaves an already-issued certificate alone', async () => {
  const input = params('azure');
  const observe = vi.fn().mockResolvedValue({ identity: 'original-app', records, serving: false, needsCertificateIssuance: true });
  const prepare = vi.spyOn(dns, 'prepareDnsEnginePlan').mockResolvedValue({ actions: [], ready: false, descriptor: {} as never });
  const persist = vi.spyOn(hosting, 'persistDnsPlanRun').mockReturnValue(saved);
  await planCloudDomain(ctx, input, saved, observe);
  expect(prepare.mock.lastCall?.[0].requiredCertificateIssuer).toBe('digicert.com');
  const descriptor = { owner: dns.cloudDomainDnsOwner('azure', domain), domain,
    zone: { provider: 'cloudflare', zoneName: 'example.org', zoneId: 'zone', scope: { accountId: 'acct' } } } as dns.DnsPlanDescriptor;
  const source = persist.mock.lastCall![1].source!;
  const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const u = new URL(String(input)), name = u.searchParams.get('name')!, type = Number(u.searchParams.get('type'));
    return Response.json({ Status: 0, TC: false, AD: true, CD: false, Question: [{ name, type }],
      Answer: name === 'example.org' && type === 257 ? [{ name, type, data: '0 issue "letsencrypt.org"' }] : [] });
  });
  expect(await verifyCloudDomainDns(ctx, input, descriptor, source, observe)).toMatch(/CAA.*digicert.com/);
  transport.mockClear();
  observe.mockResolvedValue({ identity: 'original-app', records, serving: false, needsCertificateIssuance: false });
  expect(await verifyCloudDomainDns(ctx, input, descriptor, source, observe)).toBeUndefined();
  expect(transport).not.toHaveBeenCalled();
});

it('rejects stale hosting and changed zones when an approved DNS stage runs', async () => {
  const input = params('azure');
  const observe = vi.fn().mockResolvedValue({ identity: 'original-app', records, serving: false });
  const prepared = vi.spyOn(dns, 'prepareDnsEnginePlan').mockResolvedValue({ actions: [], ready: false, descriptor: {} as never });
  const persist = vi.spyOn(hosting, 'persistDnsPlanRun').mockReturnValue(saved);
  await planCloudDomain(ctx, input, saved, observe);
  expect(prepared.mock.lastCall?.[0].trafficChangeNotice).toContain('HTTPS');
  const source = persist.mock.lastCall![1].source!;
  const descriptor = { owner: dns.cloudDomainDnsOwner('azure', domain), domain,
    zone: { provider: 'cloudflare', zoneName: 'example.org', zoneId: 'zone', scope: { accountId: 'acct' } } } as dns.DnsPlanDescriptor;
  expect(await verifyCloudDomainDns(ctx, input, descriptor, source, observe)).toBeUndefined();
  observe.mockResolvedValue({ identity: 'changed-app', records, serving: false });
  expect(await verifyCloudDomainDns(ctx, input, descriptor, source, observe)).toMatch(/changed/);
  observe.mockResolvedValue({ identity: 'original-app', records: [{ ...records[0], values: ['different.example.org'] }], serving: false });
  expect(await verifyCloudDomainDns(ctx, input, descriptor, source, observe)).toMatch(/changed/);
  input.spec.environments.site!.dns!.zone.id = 'another';
  expect(await verifyCloudDomainDns(ctx, input, descriptor, source, observe)).toMatch(/changed/);
});

it('retires an owned hostname before replacing or destroying the native endpoint', async () => {
  const input = params('aws');
  vi.spyOn(dns, 'ownedCloudDnsDomains').mockReturnValue([domain]);
  const prepare = vi.spyOn(dns, 'prepareDnsEnginePlan').mockResolvedValue({ actions: [], ready: false, descriptor: {} as never });
  const persist = vi.spyOn(hosting, 'persistDnsPlanRun').mockReturnValue(saved);
  expect(await planCloudDomainRemoval(ctx, input)).toBeUndefined();
  input.spec.environments.site!.domain = 'new.example.org';
  expect(await planCloudDomainRemoval(ctx, input)).toEqual(saved);
  expect(prepare.mock.lastCall?.[0]).toMatchObject({ owner: dns.cloudDomainDnsOwner('aws', domain), domain, records: [], remove: true });
  expect(persist.mock.lastCall?.[1].source).toMatchObject({ operation: 'remove' });
  input.spec.environments.site!.domain = domain;
  expect(await planCloudDomainRemoval(ctx, input, true)).toEqual(saved);
  expect(persist.mock.lastCall?.[1].source).toMatchObject({ operation: 'teardown' });
  prepare.mockResolvedValue({ actions: [], ready: false, blocked: ['DNS ownership unknown'] });
  expect(await planCloudDomainRemoval(ctx, input, true)).toEqual({ blocked: ['DNS ownership unknown'] });
});

it('keeps a former site returning 200 from being reported as the deployed CloudFront route', async () => {
  const input = params('aws');
  vi.spyOn(dns, 'prepareDnsEnginePlan').mockResolvedValue({ actions: [], ready: true });
  const observe = vi.fn().mockResolvedValue({ identity: 'bound', records, serving: true, responseHeader: 'x-amz-cf-id' });
  const get = vi.spyOn(network, 'fetchWithRetry').mockResolvedValue(new Response('old site'));
  expect(await planCloudDomain(ctx, input, saved, observe)).toMatchObject({ customDomain: { status: 'pending' } });
  get.mockResolvedValue(new Response('app', { headers: { 'x-amz-cf-id': 'request-id' } }));
  expect(await planCloudDomain(ctx, input, saved, observe)).toMatchObject({ customDomain: { status: 'serving' } });
});

it('uses each native observation once per plan and checks the health path of the selected service', async () => {
  const input = params('aws');
  const env = input.spec.environments.site!;
  Object.assign(env, { domain: 'example.org', domainService: 'web', domains: [
    { domain: 'www.example.org', dns: env.dns }, { domain: 'api.example.org', service: 'backend', dns: env.dns },
  ], services: { web: { workloadKind: 'web', healthCheckPath: '/web' }, backend: { workloadKind: 'web', healthCheckPath: '/api' } } });
  const names = ['example.org', 'www.example.org', 'api.example.org'];
  const observations = Object.fromEntries(names.map(name => [name, { identity: name, serving: true, records: [{ ...records[0], name }] }]));
  const fresh = vi.fn();
  const get = vi.spyOn(network, 'fetchWithRetry').mockImplementation(async url =>
    new Response('site', { status: String(url).includes('www.') ? 503 : 200 }));
  vi.spyOn(dns, 'prepareDnsEnginePlan').mockResolvedValue({ ready: true, actions: [] });
  expect(await planCloudDomain(ctx, input, { ...saved, domainObservations: observations }, fresh)).toMatchObject({
    customDomains: names.map(name => ({ name, status: name.startsWith('www') ? 'pending' : 'serving' })),
  });
  expect(fresh).not.toHaveBeenCalled();
  expect(get.mock.calls.map(([url]) => String(url))).toEqual(['https://example.org/web', 'https://www.example.org/web', 'https://api.example.org/api']);
});
