import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { get, type RequestOptions } from 'node:https';
import { get as httpGet, type IncomingMessage } from 'node:http';
import { PublicDnsClient, normalizeDnsName } from '../adapters/dns/public-dns.client.js';
import { dnsHostnameSchema } from '../domain/spec/dns.schema.js';
import type { DesiredDnsRecord } from './dns-engine.js';
import type { DomainMappingObservation } from './infrastructure-engine-domain.js';

type Mapping = Extract<DomainMappingObservation, { state: 'present' }>;

/** A Cloudflare apex or same-zone CNAME resolves to the addresses on its target. Stage those in the same zone first
 * so switching the exact serving CNAME never needs a delete/create gap. */
export function googleDirectTarget(mapping: Mapping, zone: string): { host: string; records: DesiredDnsRecord[] } | undefined {
  const domain = mapping.domain;
  const records = mapping.dnsRecords;
  if (!records?.length || records.some(record => record.name !== domain || !record.values.length || record.proxied)) return;
  if (domain !== zone && records.some(record => record.type === 'CNAME')) {
    const host = records.length === 1 && records[0]!.type === 'CNAME' && records[0]!.values.length === 1 && records[0]!.values[0];
    // Cloud Run documents ghs.googlehosted.com for custom subdomains.
    return host === 'ghs.googlehosted.com' ? { host, records: [] } : undefined;
  }
  if (!records.some(r => r.type === 'A') || records.some(r => !['A', 'AAAA'].includes(r.type)
    || r.values.some(v => isIP(v) !== (r.type === 'A' ? 4 : 6)))) return;
  const host = 'hv-origin-' + createHash('sha256').update(domain).digest('hex').slice(0, 12) + '.' + zone;
  if (!dnsHostnameSchema.safeParse(host).success) return;
  return { host, records: records.map(record => ({ ...record, name: host })) };
}

const addressKey = (value: string) => isIP(value) === 6 ? new URL('https://[' + value + ']').hostname : value;
const sorted = (list: string[]) => [...new Set(list.map(addressKey))].sort().join(',');
/** Require the entire public RRset for each address family; an unrelated answer could still receive visitors. */
export async function directAddresses(host: string, requirements: DesiredDnsRecord[], expectedAlias?: string): Promise<string[]> {
  const dns = new PublicDnsClient();
  const addresses: string[] = [];
  for (const [type, number] of [['A', 1], ['AAAA', 28]] as const) {
    const lookup = await dns.queryRecords(host, number, AbortSignal.timeout(10_000));
    if (lookup.status !== 'known' || lookup.code !== 0) return [];
    const aliases = lookup.answers.filter(row => row.type === 5);
    const alias = aliases[0];
    if (alias && (!expectedAlias || aliases.length !== 1 || normalizeDnsName(alias.name) !== host || normalizeDnsName(alias.data) !== expectedAlias)) return [];
    const addressOwner = alias ? expectedAlias : host;
    const answers = lookup.answers.filter(row => row !== alias);
    if (answers.some(row => row.type !== number || normalizeDnsName(row.name) !== addressOwner)) return [];
    const values = answers.map(row => row.data);
    if (values.some(value => isIP(value) !== (type === 'A' ? 4 : 6))) return [];
    if (requirements.length && sorted(values) !== sorted(requirements.filter(r => r.type === type).flatMap(r => r.values))) return [];
    addresses.push(...values);
  }
  return addresses;
}

/** Connect to Google's observed endpoint with the customer's SNI and HTTP Host. Public HTTPS could still be the Worker. */
export async function verifyDirectHttps(hostname: string, path: string, address: string,
  connect: (options: RequestOptions, onResponse: (response: IncomingMessage) => void) => ReturnType<typeof get> = get): Promise<boolean | 'unreachable'> {
  if (!isIP(address) || !dnsHostnameSchema.safeParse(hostname).success || !/^\/(?!\/)/.test(path)) return false;
  const url = new URL(path, 'https://' + hostname);
  if (url.hostname !== hostname || url.hash || url.username || url.password) return false;
  return new Promise(resolve => {
    const request = connect({ hostname: address, servername: hostname, port: 443, path: url.pathname + url.search, agent: false,
      headers: { Host: hostname, 'Cache-Control': 'no-cache' }, rejectUnauthorized: true, signal: AbortSignal.timeout(10_000) }, response => {
      resolve(response.statusCode !== undefined && response.statusCode >= 200 && response.statusCode < 300);
      response.destroy();
    });
    request.on('error', (error: NodeJS.ErrnoException) => {
      // An IPv4-only runner cannot test IPv6. Distinguish a missing network route from TLS or service failure.
      resolve(error.code === 'ENETUNREACH' || error.code === 'EHOSTUNREACH' ? 'unreachable' : false);
    });
  });
}

/** Check the one hop on port 80 directly at the reviewed frontend address. */
export async function verifyDirectHttpRedirect(hostname: string, path: string, address: string): Promise<boolean> {
  if (isIP(address) !== 4 || !dnsHostnameSchema.safeParse(hostname).success || !/^\/(?!\/)/.test(path)) return false;
  const destination = new URL(path, 'https://' + hostname);
  if (destination.hostname !== hostname || destination.hash || destination.username || destination.password) return false;
  return new Promise(resolve => {
    const request = httpGet({ hostname: address, port: 80, path: destination.pathname + destination.search, agent: false,
      headers: { Host: hostname }, signal: AbortSignal.timeout(10_000) }, response => {
      resolve(response.statusCode === 308 && response.headers.location === destination.href);
      response.destroy();
    });
    request.on('error', () => resolve(false));
  });
}
