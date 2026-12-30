import type {
  DnsObservation,
  DnsObservedRecord,
  DnsRecordType,
  DnsZoneIdentity,
  DnsZoneObservation,
} from '@hypervibe/hypervibe/plugin';

type Json = Record<string, unknown>;
const PAGE_CAP = 100;

function object(value: unknown): Json {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('The provider returned an invalid object.');
  }
  return value as Json;
}

function check(condition: unknown, message = 'The provider returned incomplete or inconsistent evidence.'): asserts condition {
  if (!condition) throw new Error(message);
}

function dnsName(name: string): string {
  return name.toLowerCase().replace(/\.$/, '');
}

function unknown(reason = 'DNS provider observation failed.'): DnsObservation<never> {
  return { status: 'unknown', reason };
}

function strings(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error('Invalid provider values.');
  }
  return value as string[];
}

function ttl(value: unknown): number {
  if (!Number.isInteger(value) || Number(value) < 1) throw new Error('Invalid DNS TTL.');
  return Number(value);
}

function textValue(value: unknown): string {
  if (typeof value !== 'string' || !value) throw new Error('Invalid provider identity.');
  return value;
}

function validateRecordOwner(zone: DnsZoneIdentity, name: string): boolean {
  const normalized = dnsName(name);
  const suffix = dnsName(zone.zoneName);
  return normalized === suffix || normalized.endsWith(`.${suffix}`);
}

function rows(value: unknown): Json[] {
  check(Array.isArray(value) && value.length <= 100);
  return value.map(object);
}

async function readBoundedJson(
  url: string,
  token: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
  maxBytes = 8 * 1024 * 1024
): Promise<{ status: number; data: Json }> {
  const response = await fetchImpl(url, {
    method: 'GET',
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(15_000),
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });
  if (!response.ok) return { status: response.status, data: {} };
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing DNS provider body.');
  let bytes = 0;
  const chunks: Uint8Array[] = [];
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    bytes += next.value.length;
    if (bytes > maxBytes) {
      await reader.cancel();
      throw new Error('DNS provider body exceeded limit.');
    }
    chunks.push(next.value);
  }
  return { status: response.status, data: object(JSON.parse(Buffer.concat(chunks).toString('utf8'))) };
}

export async function discoverCloudflareZones(params: {
  name: string;
  token: string;
  accountId?: string;
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<Array<DnsZoneIdentity & { listedNativeId?: string }>> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const candidates: Array<DnsZoneIdentity & { listedNativeId?: string }> = [];
  const add = (zoneId: string, scope: DnsZoneIdentity['scope']) => {
    check(candidates.length < 20 && !candidates.some((zone) => zone.zoneId === zoneId));
    candidates.push({ provider: 'cloudflare', zoneId, zoneName: params.name, scope });
  };

  let totalCloudflareZones: number | undefined;
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let step = 0; step < 20; step++) {
    params.signal.throwIfAborted();
    const page = Number(cursor ?? '1');
    const url = new URL('https://api.cloudflare.com/client/v4/zones');
    url.search = new URLSearchParams({ name: params.name, per_page: '50', page: String(page) }).toString();
    if (params.accountId) url.searchParams.set('account.id', textValue(params.accountId));
    const { status, data } = await readBoundedJson(url.href, params.token, fetchImpl, params.signal);
    check(status >= 200 && status < 300, `Provider read returned HTTP ${status}.`);
    check(data.success === true);
    const info = object(data.result_info);
    const zones = rows(data.result);
    const total = info.total_count;
    check(
      info.page === page
      && info.per_page === 50
      && typeof total === 'number'
      && Number.isSafeInteger(total)
      && total >= 0
      && (totalCloudflareZones === undefined || total === totalCloudflareZones)
      && (info.total_pages === Math.ceil(total / 50) || (total === 0 && info.total_pages === 1))
      && zones.length === Math.min(50, total - (page - 1) * 50)
    );
    totalCloudflareZones = total;
    for (const zone of zones) {
      check(dnsName(textValue(zone.name)) === params.name);
      const id = textValue(zone.id);
      const zoneAccountId = textValue(object(zone.account).id);
      check(
        /^[a-f0-9]{32}$/.test(id)
        && /^[a-f0-9]{32}$/.test(zoneAccountId)
        && (!params.accountId || zoneAccountId === params.accountId)
      );
      add(id, { accountId: zoneAccountId });
    }
    const next = page < Number(info.total_pages) ? String(page + 1) : undefined;
    if (!next) return candidates;
    check(!seen.has(next), 'The provider repeated a continuation token.');
    seen.add(next);
    cursor = next;
  }
  throw new Error('The provider history exceeded the page limit.');
}

class HttpFailure extends Error {
  constructor(readonly status: number) {
    super('DNS provider request failed.');
  }
}

/** Read-only Cloudflare DNS observer. Unknown/malformed/incomplete reads never mean absence. */
export class CloudflareHttpDnsObserver {
  constructor(
    readonly zone: DnsZoneIdentity,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  private base(): string {
    return `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(this.zone.zoneId)}`;
  }

  private async get(url: string): Promise<Json> {
    const { status, data } = await readBoundedJson(url, this.token, this.fetchImpl, undefined, 4 * 1024 * 1024);
    if (status < 200 || status >= 300) throw new HttpFailure(status);
    if (data.success !== true) throw new Error('Cloudflare did not confirm the read.');
    return data;
  }

  async observeZone(): Promise<DnsObservation<DnsZoneObservation>> {
    try {
      const zone = this.zone;
      const base = this.base();
      const data = await this.get(base);
      const result = object(data.result);
      if (
        result.id !== zone.zoneId
        || dnsName(textValue(result.name)) !== dnsName(zone.zoneName)
        || object(result.account).id !== zone.scope.accountId
      ) {
        return unknown('DNS zone identity or account differs from the selected zone.');
      }
      const providerNativeId = textValue(result.id);
      const nameservers = strings(result.name_servers ?? []);
      let dnssec: DnsZoneObservation['dnssec'] = 'unknown';
      try {
        const status = object((await this.get(`${base}/dnssec`)).result).status;
        dnssec = status === 'active' ? 'enabled' : status === 'disabled' ? 'disabled' : 'unknown';
      } catch {
        // DNSSEC may require additional read permission.
      }
      return {
        status: 'present',
        value: {
          identity: zone,
          providerNativeId,
          visibility: 'public',
          dnssec,
          nameservers,
          ...(typeof data.etag === 'string' ? { etag: data.etag } : {}),
        },
      };
    } catch (error) {
      return error instanceof HttpFailure && error.status === 404 ? { status: 'absent' } : unknown();
    }
  }

  async observeRecordSets(name: string, type: DnsRecordType): Promise<DnsObservation<DnsObservedRecord[]>> {
    if (!validateRecordOwner(this.zone, name)) return unknown('DNS record is outside the selected zone.');
    const zoneObservation = await this.observeZone();
    if (zoneObservation.status !== 'present') return unknown('DNS zone could not be confirmed before reading records.');
    try {
      const records: DnsObservedRecord[] = [];
      const seen = new Set<string>();
      const zone = this.zone;
      const base = this.base();
      const fqdn = `${dnsName(name)}.`;
      let page = 1;
      let expectedCount: number | undefined;
      let url = `${base}/dns_records?name=${encodeURIComponent(dnsName(name))}&type=${type}&per_page=100&page=1`;
      for (;;) {
        if (seen.has(url) || page > PAGE_CAP) throw new Error('Incomplete DNS pagination.');
        seen.add(url);
        const data = await this.get(url);
        const items = data.result;
        if (!Array.isArray(items)) throw new Error('Invalid DNS record list.');
        for (const item of items) {
          const row = object(item);
          if (dnsName(textValue(row.name)) !== dnsName(name) || row.type !== type) {
            throw new Error('DNS filter identity mismatch.');
          }
          const value = type === 'MX'
            ? (() => {
              if (!Number.isInteger(row.priority) || Number(row.priority) < 0 || Number(row.priority) > 65535) {
                throw new Error('Invalid MX preference.');
              }
              return `${row.priority} ${textValue(row.content)}`;
            })()
            : type === 'CAA'
              ? (() => {
                const caa = object(row.data);
                if (!Number.isInteger(caa.flags) || Number(caa.flags) < 0 || Number(caa.flags) > 255) {
                  throw new Error('Invalid CAA flags.');
                }
                return `${caa.flags} ${textValue(caa.tag)} ${JSON.stringify(textValue(caa.value))}`;
              })()
              : textValue(row.content);
          records.push({
            nativeId: `${zone.zoneId}/${textValue(row.id)}`,
            name: fqdn,
            type,
            values: [value],
            ttl: ttl(row.ttl),
            ...(typeof row.modified_on === 'string' && { modifiedAt: row.modified_on }),
            ...(typeof row.proxied === 'boolean' ? { proxied: row.proxied } : {}),
          });
        }
        const info = object(data.result_info);
        if (
          info.page !== page
          || !Number.isInteger(info.total_pages)
          || Number(info.total_pages) < 0
          || (Number(info.total_pages) < page && !(page === 1 && info.total_pages === 0 && items.length === 0))
          || !Number.isInteger(info.total_count)
          || Number(info.total_count) < 0
          || !Number.isInteger(info.per_page)
          || Number(info.per_page) < 1
        ) {
          throw new Error('Incomplete Cloudflare pagination.');
        }
        if (expectedCount !== undefined && expectedCount !== info.total_count) {
          throw new Error('Cloudflare collection changed while paging.');
        }
        expectedCount = Number(info.total_count);
        if (Number(info.total_pages) <= page) break;
        const nextUrl = new URL(url);
        nextUrl.searchParams.set('page', String(page + 1));
        url = nextUrl.toString();
        page += 1;
      }
      if (expectedCount !== undefined && expectedCount !== records.length) {
        throw new Error('Incomplete Cloudflare collection.');
      }
      if (new Set(records.map((record) => record.nativeId)).size !== records.length) {
        throw new Error('Duplicate DNS identities.');
      }
      return records.length ? { status: 'present', value: records } : { status: 'absent' };
    } catch {
      return unknown();
    }
  }
}
