import { RejectedCloudCredential } from '../../domain/errors/rejected-cloud-credential.js';
import { ListHostedZonesByNameCommand } from '@aws-sdk/client-route-53';
import type { CommandContext } from '../../application/context.js';
import { missingCloudflarePluginMessage } from '../../domain/plan/cloudflare-plugin.contract.js';
import type { DnsProvider, DnsZoneIdentity } from '../../domain/ports/dns.port.js';
import {
  getActiveCloudflareIntegration,
  hasActiveCloudflareIntegration,
} from '../../domain/registry/cloudflare-integration.registry.js';
import { dnsHostnameSchema, dnsSpecSchema, type DnsSpec } from '../../domain/spec/dns.schema.js';
import { dnsZoneScopeForDomain } from '../../domain/services/domain-scope.js';
import { parseGitHubRepoFromRemote } from '../../lib/git-remote.js';
import { PublicDnsClient, normalizeDnsName } from '../dns/public-dns.client.js';
import { check, object, pages, readJson } from '../runtime-observation/read.js';
import { AwsDnsObserver } from './aws-observer.js';
import { dnsAuthentication, selectDnsConnection } from './connections.js';
import { HttpDnsObserver, textValue } from './http-observer.js';

type Material = Omit<Awaited<ReturnType<typeof dnsAuthentication>>, 'auth'>;
type Discovery = { dns: DnsSpec } | { message: string; provider?: DnsProvider };
const providers: DnsProvider[] = ['cloudflare', 'aws', 'gcp', 'azure'];
const providerNs: Record<DnsProvider, RegExp> = {
  cloudflare: /\.ns\.cloudflare\.com$/,
  aws: /^ns-\d+\.awsdns-\d+\.(?:com|net|org|co\.uk)$/,
  gcp: /^ns-cloud-[a-z]\d+\.googledomains\.com$/,
  azure: /^ns\d+-\d+\.azure-dns\.(?:com|net|org|info)$/,
};
function canonicalNameservers(values: string[]): string[] {
  return [...new Set(values.map(value => dnsHostnameSchema.parse(value)))].sort();
}

/** A child delegation takes precedence over a parent even when the parent is in a connected account. */
async function publicDelegation(hostname: string, signal: AbortSignal) {
  const client = new PublicDnsClient();
  const stop = dnsZoneScopeForDomain(hostname);
  let owner = hostname;
  for (;;) {
    const result = await client.query(owner, 2, signal);
    check(result.status === 'known' && [0, 3].includes(result.code));
    const names = canonicalNameservers(result.answers.filter(row => row.type === 2 && normalizeDnsName(row.name) === owner).map(row => row.data));
    if (names.length) {
      check(result.code === 0);
      return { name: owner, names, hint: providers.find(provider => names.every(ns => providerNs[provider].test(ns))) };
    }
    if (owner === stop || !owner.includes('.')) return undefined;
    owner = owner.slice(owner.indexOf('.') + 1);
  }
}

function rows(value: unknown): Record<string, unknown>[] {
  check(Array.isArray(value) && value.length <= 100);
  return value.map(object);
}

/** These list APIs supply native IDs. Observe each exact candidate below to verify public authority. */
async function listZones(provider: DnsProvider, name: string, material: Material, credentials: Record<string, unknown>, signal: AbortSignal) {
  const candidates: (DnsZoneIdentity & { listedNativeId?: string })[] = [];
  const add = (zoneId: string, scope: DnsZoneIdentity['scope'], listedNativeId?: string) => {
    check(candidates.length < 20 && !candidates.some(zone => zone.zoneId === zoneId));
    candidates.push({ provider, zoneId, zoneName: name, scope, ...(listedNativeId && { listedNativeId }) });
  };
  if (provider === 'cloudflare') {
    check(material.token);
    const active = getActiveCloudflareIntegration();
    check(active?.dnsObservation);
    const expectedAccountId = credentials.accountId ? textValue(credentials.accountId) : undefined;
    const listed = await active.dnsObservation.discoverZones({
      name,
      token: material.token,
      ...(expectedAccountId ? { accountId: expectedAccountId } : {}),
      signal,
    });
    check(Array.isArray(listed) && listed.length <= 20);
    for (const candidate of listed) {
      check(candidate && typeof candidate === 'object' && candidate.provider === 'cloudflare');
      check(normalizeDnsName(textValue(candidate.zoneName)) === name);
      const id = textValue(candidate.zoneId);
      const accountId = textValue(candidate.scope?.accountId);
      check(/^[a-f0-9]{32}$/.test(id) && /^[a-f0-9]{32}$/.test(accountId) && (!expectedAccountId || accountId === expectedAccountId));
      add(id, { accountId });
    }
    return candidates;
  }
  await pages(async cursor => {
    signal.throwIfAborted();
    if (provider === 'aws') {
      check(material.route53 && material.awsAccountId);
      const page = await material.route53.send(new ListHostedZonesByNameCommand({ DNSName: name + '.', HostedZoneId: cursor, MaxItems: 100 }), { abortSignal: signal });
      check(typeof page.IsTruncated === 'boolean');
      for (const zone of rows(page.HostedZones)) {
        if (normalizeDnsName(textValue(zone.Name)) !== name) continue;
        const id = /^\/hostedzone\/(Z[A-Z0-9]+)$/.exec(textValue(zone.Id));
        check(id); add(id[1], { accountId: material.awsAccountId });
      }
      if (page.IsTruncated && normalizeDnsName(textValue(page.NextDNSName)) === name) return textValue(page.NextHostedZoneId);
      return;
    }
    check(material.token);
    if (provider === 'gcp') {
      const projectId = material.projectId;
      check(typeof projectId === 'string' && /^[a-z][a-z0-9-]{4,61}[a-z0-9]$/.test(projectId));
      const url = new URL(`https://dns.googleapis.com/dns/v1/projects/${projectId}/managedZones`);
      url.searchParams.set('dnsName', name + '.'); url.searchParams.set('maxResults', '100');
      if (cursor) url.searchParams.set('pageToken', cursor);
      const data = await readJson(url.href, material.token, undefined, signal);
      check(data.kind === 'dns#managedZonesListResponse' && !('error' in data));
      for (const zone of rows(data.managedZones === undefined ? [] : data.managedZones)) {
        check(normalizeDnsName(textValue(zone.dnsName)) === name);
        const id = textValue(zone.name); check(/^[a-z][a-z0-9-]{0,61}[a-z0-9]$/.test(id));
        const nativeId = textValue(zone.id);
        check(/^[1-9]\d{0,19}$/.test(nativeId) && !('error' in zone));
        add(id, { projectId }, nativeId);
      }
      return data.nextPageToken;
    }
    const subscriptionId = material.subscriptionId;
    check(subscriptionId && /^[a-f0-9-]{36}$/i.test(subscriptionId));
    const base = new URL(`https://management.azure.com/subscriptions/${subscriptionId}/providers/Microsoft.Network/dnsZones`);
    base.searchParams.set('api-version', '2018-05-01'); base.searchParams.set('$top', '100');
    const url = cursor ? new URL(cursor) : base;
    check(url.origin === base.origin && !url.username && !url.password && url.pathname.toLowerCase() === base.pathname.toLowerCase()
      && url.searchParams.get('api-version') === '2018-05-01');
    const data = await readJson(url.href, material.token, undefined, signal);
    for (const zone of rows(data.value)) {
      if (normalizeDnsName(textValue(zone.name)) !== name) continue;
      const id = textValue(zone.id);
      const match = /^\/subscriptions\/([^/]+)\/resourceGroups\/([\w().-]{1,90})\/providers\/Microsoft\.Network\/dnsZones\/([^/]+)$/i.exec(id);
      check(match && match[1].toLowerCase() === subscriptionId.toLowerCase() && normalizeDnsName(match[3]) === name);
      add(id, { subscriptionId, resourceGroup: match[2] });
    }
    return data.nextLink;
  });
  return candidates;
}

/** A pre-delegated Google domain could start serving an empty zone on creation. */
export async function outsideGoogleDns(name: string) {
  const signal = AbortSignal.timeout(12_000);
  const result = await publicDelegation(name, signal);
  check(result?.name === name && result.names.length && !result.names.some(ns => ns.endsWith('.googledomains.com')));
  const parent = name.slice(name.indexOf('.') + 1);
  const client = new PublicDnsClient();
  const response = await client.queryRecords(parent, 2, signal);
  check(response.status === 'known' && response.code === 0);
  const hosts = canonicalNameservers(response.answers.filter(row => row.type === 2 && normalizeDnsName(row.name) === parent).map(row => row.data));
  check(hosts.length >= 2);
  const answers = await Promise.all(hosts.slice(0, 2).map(host => client.referral(name, host, signal)));
  check(answers.every(list => canonicalNameservers(list).join(',') === result.names.join(',')));
  return result.names;
}

/** Inventory only. A matching zone is not a delegation or a DNS connection. */
export async function inspectGoogleDnsZone(projectId: string, name: string, token: string) {
  const signal = AbortSignal.timeout(30_000);
  const zones = await listZones('gcp', name, { projectId, token }, {}, signal);
  if (!zones.length) return { status: 'absent', message: 'Google returned no zone for this exact domain in this project.' } as const;
  if (zones.length > 1) return { status: 'blocked', reason: 'multiple_zones',
    message: 'Several Google zones have this name. Check which zone to use before changing DNS.' } as const;
  const zone = zones[0];
  const observed = await new HttpDnsObserver(zone, token).observeZone();
  check(observed.status === 'present' && observed.value.providerNativeId && observed.value.providerNativeId === zone.listedNativeId);
  const { visibility, providerNativeId, dnssec } = observed.value;
  if (visibility === 'private') return { status: 'blocked', reason: 'private_zone',
    message: 'This zone is private and cannot serve public DNS.' } as const;
  const nameservers = canonicalNameservers(observed.value.nameservers);
  check(visibility === 'public' && nameservers.length > 0);
  const answer = await new PublicDnsClient().queryRecords(name, 2, signal);
  const publicNameservers = answer.status === 'known' && answer.code === 0 && answer.answers.every(row =>
    row.type === 2 && normalizeDnsName(row.name) === name && dnsHostnameSchema.safeParse(row.data).success)
    ? canonicalNameservers(answer.answers.map(row => row.data)) : [];
  const delegation = !publicNameservers.length ? 'unknown' : publicNameservers.join(',') === nameservers.join(',') ? 'matches' : 'different';
  return { status: 'found', zoneId: zone.zoneId, providerNativeId, dnssec, nameservers, publicNameservers, delegation } as const;
}

export async function discoverDnsZone(ctx: CommandContext, hostname: string, repository?: string): Promise<Discovery> {
  const parsed = dnsHostnameSchema.safeParse(hostname);
  if (!parsed.success) return { message: 'Enter a complete public hostname to find its DNS zone.' };
  const signal = AbortSignal.timeout(30_000);
  const delegated = await publicDelegation(parsed.data, signal).catch(() => undefined);
  if (!delegated) return { message: `Could not verify the public nameservers for ${parsed.data}. Check its delegation or supply its exact DNS zone.` };
  const { name, names, hint } = delegated;
  if (hint === 'cloudflare' && !hasActiveCloudflareIntegration()) {
    return { provider: 'cloudflare', message: missingCloudflarePluginMessage('Cloudflare DNS zone discovery') };
  }
  const repoScope = parseGitHubRepoFromRemote(repository) ?? repository;
  const hints = [name, parsed.data, ...(repoScope ? [repoScope] : [])];
  const matches: DnsSpec[] = [];
  const candidateProviders = hint
    ? [hint]
    : providers.filter((provider) => provider !== 'cloudflare' || hasActiveCloudflareIntegration());
  try {
    for (const provider of candidateProviders) {
      const selected = selectDnsConnection(ctx, provider, hints);
      if (!selected) continue;
      if ('blocked' in selected) return { provider, message: selected.blocked };
      const connection = selected.connection;
      const credentials = ctx.secretStore.decryptObject<Record<string, unknown>>(connection.credentialsEncrypted);
      const material = await dnsAuthentication(provider, credentials, { discoverGoogleProject: true }, ctx.repos.connections.onCredentialRejected(connection));
      for (const zone of await listZones(provider, name, material, credentials, signal)) {
        const observed = provider === 'cloudflare'
          ? await (() => {
            const active = getActiveCloudflareIntegration();
            check(active?.dnsObservation && material.token);
            return active.dnsObservation.observeZone(zone, material.token);
          })()
          : provider === 'aws'
            ? await new AwsDnsObserver(zone, material.route53!, material.awsAccountId!).observeZone()
            : await new HttpDnsObserver(zone, material.token!).observeZone();
        check(
          observed.status === 'present'
          && observed.value.providerNativeId
          && observed.value.visibility !== 'unknown'
          && observed.value.identity.provider === provider
          && observed.value.identity.zoneId === zone.zoneId
          && normalizeDnsName(observed.value.identity.zoneName) === name
          && (!zone.listedNativeId || zone.listedNativeId === observed.value.providerNativeId)
          && (
            provider !== 'cloudflare'
            || (
              observed.value.providerNativeId === zone.zoneId
              && observed.value.identity.scope.accountId === zone.scope.accountId
              && (!credentials.accountId || observed.value.identity.scope.accountId === textValue(credentials.accountId))
            )
          )
        );
        if (observed.value.visibility !== 'public') continue;
        const nativeNs = canonicalNameservers(observed.value.nameservers);
        check(nativeNs.length);
        if (nativeNs.join(',') === names.join(',')) matches.push(dnsSpecSchema.parse({ provider, connectionScope: connection.scope ?? 'global',
          zone: { id: zone.zoneId, name, ...zone.scope } }));
      }
    }
  } catch (error) {
    return { provider: hint, message: RejectedCloudCredential.reason(error, `Could not complete the authorized zone lookup for ${name}. Check DNS connection access or select the exact DNS zone.`) };
  }
  if (matches.length === 1) return { dns: matches[0] };
  return { provider: hint, message: matches.length ? `Several connected zones match the public delegation for ${name}. Select the exact zone and connection scope.`
    : `No connected zone matches the public delegation for ${name}. Connect its DNS provider for this repository or supply the exact zone.` };
}
