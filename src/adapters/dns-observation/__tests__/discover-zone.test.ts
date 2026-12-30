import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Route53Client } from '@aws-sdk/client-route-53';
import type { CommandContext } from '../../../application/context.js';
import {
  registerCloudflarePluginForTest,
  unregisterCloudflarePluginForTest,
} from '../../../test/cloudflare-plugin-fixture.js';
import { discoverDnsZone } from '../discover-zone.js';
import * as connections from '../connections.js';
import type { Connection } from '../../../domain/entities/connection.entity.js';
import { PublicDnsClient, type PublicDnsRead } from '../../dns/public-dns.client.js';

const name = 'web.dev.example.com';
const ns = ['anna.ns.cloudflare.com', 'jay.ns.cloudflare.com'];
const zone = { id: 'a'.repeat(32), account: { id: 'b'.repeat(32) }, name: 'dev.example.com', name_servers: ns };
const connection = (provider: string, scope: string | null = 'org/repo'): Connection => ({
  id: provider, provider, scope, status: 'verified', credentialsEncrypted: 'scope-token', lastVerifiedAt: null, updatedAt: new Date(), createdAt: new Date(),
});
const ctx = (...saved: Connection[]) => ({ repos: { connections: { onCredentialRejected: () => () => false, findAllByProvider: (provider: string) => saved.filter(item => item.provider === provider) } },
  secretStore: { decryptObject: vi.fn(() => ({ apiToken: 'private-token' })) } }) as unknown as CommandContext;
const dns = (nameservers = ns) => vi.spyOn(PublicDnsClient.prototype, 'query').mockImplementation(async (host): Promise<PublicDnsRead> => ({
  status: 'known', authenticated: false, code: 0, answers: host === 'dev.example.com'
    ? nameservers.map(server => ({ name: 'dev.example.com.', type: 2, data: server + '.' }))
    : [{ name: 'another.example.net.', type: 2, data: 'wrong.example.net.' }],
}));
function transport(reply: (url: URL) => unknown) {
  const get = vi.fn(async (url: string | URL, init?: RequestInit) => {
    expect(init?.method).toBe('GET'); expect(init?.redirect).toBe('error');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer private-token');
    return Response.json(reply(new URL(url)));
  });
  vi.stubGlobal('fetch', get); return get;
}
const cf = (rows = [zone]) => ({ success: true, result: rows, result_info: { page: 1, total_pages: 1, per_page: 50, total_count: rows.length } });
beforeEach(async () => { await registerCloudflarePluginForTest(); });
afterEach(() => { unregisterCloudflarePluginForTest(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('public delegation and verified native zone discovery', () => {
  it('selects the delegated child zone and pins the exact repository connection', async () => {
    const query = dns();
    const get = transport(url => url.pathname.endsWith('/zones') ? cf() : url.pathname.endsWith('/dnssec') ? { success: true, result: { status: 'disabled' } } : { success: true, result: zone });
    const context = ctx(connection('cloudflare', 'unrelated/repo'), connection('cloudflare', null), connection('cloudflare'));
    expect(await discoverDnsZone(context, name, 'org/repo')).toEqual({ dns: { provider: 'cloudflare', zone: { id: zone.id, name: zone.name, accountId: zone.account.id }, connectionScope: 'org/repo' } });
    expect(query.mock.calls.map(([owner]) => owner)).toEqual([name, 'dev.example.com']);
    expect(get.mock.calls[0][0].toString()).toContain('name=dev.example.com');
  });
  it('follows Cloud DNS page tokens and verifies the exact managed zone in the saved project', async () => {
    const servers = ['ns-cloud-a1.googledomains.com', 'ns-cloud-a2.googledomains.com'];
    dns(servers);
    vi.spyOn(connections, 'dnsAuthentication').mockResolvedValue({ projectId: 'project-one', token: 'private-token', auth: { env: {}, redact: [] } });
    const detail = { kind: 'dns#managedZone', id: '12345678', name: 'dev-zone', dnsName: zone.name + '.', visibility: 'public', nameServers: servers };
    const get = transport(url => {
      expect(url.origin).toBe('https://dns.googleapis.com');
      if (!url.pathname.endsWith('/managedZones')) return detail;
      expect(url.searchParams.get('dnsName')).toBe(zone.name + '.');
      return { kind: 'dns#managedZonesListResponse', ...(url.searchParams.has('pageToken') ? { managedZones: [detail] } : { nextPageToken: 'page-2' }) };
    });
    expect(await discoverDnsZone(ctx(connection('gcp-dns')), name, 'org/repo')).toMatchObject({
      dns: { provider: 'gcp', zone: { id: 'dev-zone', name: zone.name, projectId: 'project-one' } },
    });
    expect(get).toHaveBeenCalledTimes(3);
  });
  it('verifies the documented Azure public-zone GET with its assigned nameservers and full native ARM identity', async () => {
    const servers = ['ns1-01.azure-dns.com', 'ns2-01.azure-dns.net'];
    dns(servers);
    const subscriptionId = '00000000-0000-0000-0000-000000000001';
    vi.spyOn(connections, 'dnsAuthentication').mockResolvedValue({ subscriptionId, token: 'private-token', auth: { env: {}, redact: [] } });
    const id = `/subscriptions/${subscriptionId}/resourceGroups/team-dns/providers/Microsoft.Network/dnsZones/${zone.name}`;
    // https://learn.microsoft.com/rest/api/dns/zones/get?view=rest-dns-2018-05-01
    const detail = { name: zone.name, type: 'Microsoft.Network/dnsZones', id, etag: 'etag-1', properties: { nameServers: servers } };
    const get = transport(url => {
      if (url.pathname === id) return detail;
      if (url.searchParams.has('$skipToken')) return { value: [detail] };
      url.searchParams.set('$skipToken', 'page-two'); return { value: [], nextLink: url.href };
    });
    expect(await discoverDnsZone(ctx(connection('azure-dns')), name, 'org/repo')).toMatchObject({ dns: { provider: 'azure', zone: { id, name: zone.name, resourceGroup: 'team-dns', subscriptionId } } });
    expect(get).toHaveBeenCalledTimes(3);
    get.mockClear(); get.mockImplementationOnce(async () => Response.json({ value: [], nextLink: 'https://other.example.net/read' }));
    expect(await discoverDnsZone(ctx(connection('azure-dns')), name, 'org/repo')).toHaveProperty('message');
    expect(get).toHaveBeenCalledTimes(1);
  });
  it('uses the Route 53 signed zone-list cursor and distinguishes same-name hosted zones by their actual delegation', async () => {
    const servers = ['ns-123.awsdns-01.org', 'ns-456.awsdns-02.net'];
    dns(servers);
    const paths: string[] = [];
    const client = new Route53Client({ region: 'us-east-1', credentials: { accessKeyId: 'fixture-key', secretAccessKey: 'private-token' }, maxAttempts: 1,
      requestHandler: { async handle(request: { method: string; path: string; query: Record<string, string> }) {
        expect(request.method).toBe('GET'); paths.push(request.path);
        let body: string;
        if (request.path.endsWith('/hostedzonesbyname')) {
          const next = request.query.hostedzoneid === 'ZSECOND';
          expect(request.query.dnsname).toBe(zone.name + '.');
          body = `<ListHostedZonesByNameResponse><HostedZones><HostedZone><Id>/hostedzone/${next ? 'ZSECOND' : 'ZFIRST'}</Id><Name>${zone.name}.</Name></HostedZone></HostedZones><IsTruncated>${!next}</IsTruncated>${next ? '' : `<NextDNSName>${zone.name}.</NextDNSName><NextHostedZoneId>ZSECOND</NextHostedZoneId>`}</ListHostedZonesByNameResponse>`;
        } else if (request.path.endsWith('/dnssec')) body = '<GetDNSSECResponse><Status><ServeSignature>NOT_SIGNING</ServeSignature></Status></GetDNSSECResponse>';
        else {
          const id = request.path.split('/').at(-1);
          body = `<GetHostedZoneResponse><HostedZone><Id>/hostedzone/${id}</Id><Name>${zone.name}.</Name><Config><PrivateZone>false</PrivateZone></Config></HostedZone><DelegationSet><NameServers>${(id === 'ZSECOND' ? servers : ['other.example.com']).map(ns => `<NameServer>${ns}</NameServer>`).join('')}</NameServers></DelegationSet></GetHostedZoneResponse>`;
        }
        return { response: { statusCode: 200, headers: { 'content-type': 'text/xml' }, body: Buffer.from(body) } };
      } } });
    vi.spyOn(connections, 'dnsAuthentication').mockResolvedValue({ awsAccountId: '123456789012', route53: client, auth: { env: {}, redact: [] } });
    expect(await discoverDnsZone(ctx(connection('route53')), name, 'org/repo')).toMatchObject({ dns: { provider: 'aws', zone: { id: 'ZSECOND', name: zone.name, accountId: '123456789012' } } });
    expect(paths.filter(path => path.endsWith('/hostedzonesbyname'))).toHaveLength(2);
  });
  it('requires a verified repo or global connection and stops at an unknown delegation', async () => {
    const query = dns();
    const context = ctx(connection('cloudflare', 'other/repo'), { ...connection('cloudflare'), status: 'failed' });
    expect(await discoverDnsZone(context, name, 'org/repo')).toMatchObject({ provider: 'cloudflare', message: expect.any(String) });
    expect(context.secretStore.decryptObject).not.toHaveBeenCalled();
    query.mockResolvedValue({ status: 'unknown' });
    expect(await discoverDnsZone(context, name)).toHaveProperty('message');
    expect(query.mock.calls.at(-1)?.[0]).toBe(name);
  });
  it.each(['mismatch', 'ambiguous', 'incomplete', 'truncated'] as const)('withholds a zone on %s provider evidence', async scenario => {
    dns(); const second = { ...zone, id: 'c'.repeat(32) };
    transport(url => url.pathname.endsWith('/zones') ? scenario === 'incomplete' ? { success: true, result: [zone] } : scenario === 'truncated' ? { ...cf(), result_info: { ...cf().result_info, total_count: 3 } } : cf(scenario === 'ambiguous' ? [zone, second] : [zone])
      : url.pathname.endsWith('/dnssec') ? { success: true, result: {} } : { success: true, result: { ...(url.pathname.endsWith(second.id) ? second : zone), name_servers: scenario === 'mismatch' ? [ns[0]] : ns } });
    const result = await discoverDnsZone(ctx(connection('cloudflare')), name, 'org/repo');
    expect(result).toHaveProperty('message'); expect(JSON.stringify(result)).not.toContain('private-token');
  });
});
