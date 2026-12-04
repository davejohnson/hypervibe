import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { CloudflareAdapter, type CloudflareCredentials } from '../adapters/providers/cloudflare/cloudflare.adapter.js';
import { SendGridAdapter, type SendGridCredentials } from '../adapters/providers/sendgrid/sendgrid.adapter.js';
import { resolveDnsConnection, dnsZoneFingerprint } from '../adapters/dns-observation/connections.js';
import { PublicDnsClient, normalizeDnsName } from '../adapters/dns/public-dns.client.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import type { Project } from '../domain/entities/project.entity.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';
import { getProjectScopeHints } from '../domain/services/project-scope.js';
import { observeEngineDomainOrigin } from '../domain/services/domain-target.service.js';
import { testInboundReceipt, testInboundReview, TEST_INBOUND_OWNER } from '../domain/plan/test-inbound-email.js';
import { hasPublishedDomainDns, readDnsOwnedRecords } from './dns-engine.js';
import type { CommandContext } from './context.js';

export interface TestInboundParams { project: Project; spec: ProjectSpec; environmentName: string; specRevision: number }
export class InboundObservationError extends Error {}
export function stopInbound(message: string): never { throw new InboundObservationError(message); }
const publicName = normalizeDnsName;
const parentEvidence = z.object({ authorization: z.object({ mode: z.literal('domain'), domain: z.string(), externalId: z.string().regex(/^[1-9][0-9]*$/), verified: z.literal(true) }),
  dns: z.object({ zoneId: z.string().min(1) }) });
const providerRecord = z.object({ id: z.string().min(1), name: z.string().min(1), type: z.string().min(1), content: z.string(), priority: z.number().nullish(), ttl: z.number().optional(), proxied: z.boolean().optional() });

function recordedAuthority(ctx: CommandContext, previous: z.infer<typeof testInboundReview>) {
  const connection = ctx.repos.connections.findById(previous.dnsId);
  if (!connection || connection.provider !== 'cloudflare' || connection.status !== 'verified') return stopInbound('Verify the original DNS connection for this receiver.');
  return { parent: previous.parent, authorizationId: previous.authorizationId, sendgrid: ctx.repos.connections.findById(previous.sendgridId),
    dns: { provider: 'cloudflare' as const, zone: { id: previous.zone.zoneId, name: previous.zone.zoneName, accountId: previous.zone.scope.accountId },
      connectionScope: connection.scope ?? undefined } };
}

function selectEmailOwner(ctx: CommandContext, p: TestInboundParams, target: Environment, hostname: string, sourceName: string) {
  const raw = target.platformBindings.testInboundEmail;
  const receipt = raw === undefined ? undefined : testInboundReceipt.parse(raw);
  const published = hasPublishedDomainDns(target, TEST_INBOUND_OWNER, hostname);
  if (receipt && (published || !p.spec.environments[sourceName]?.domain)) {
    if (sourceName !== receipt.review.source) return stopInbound('The recorded mail owner changed.');
    return { receipt, published, sourceName, sourceId: receipt.review.sourceId, ...recordedAuthority(ctx, receipt.review) };
  }
  const owner = ctx.repos.environments.findByProjectAndName(p.project.id, sourceName);
  const source = p.spec.environments[sourceName];
  const dns = source?.dns;
  const parent = source?.domain ? normalizeDnsName(source.domain) : undefined;
  const binding = parentEvidence.safeParse(owner?.platformBindings.email);
  if (!owner || !parent || !dns || dns.provider !== 'cloudflare' || !binding.success
    || normalizeDnsName(binding.data.authorization.domain) !== parent || binding.data.dns.zoneId !== dns.zone.id
    || !hostname.endsWith('.' + parent)) return stopInbound('Initial setup needs the donor’s verified SendGrid parent and recorded Cloudflare zone. Keep the donor until the target has its confirmed route and MX.');
  return { receipt, published, parent, authorizationId: binding.data.authorization.externalId, sourceName, sourceId: owner.id, dns,
    sendgrid: ctx.repos.connections.findBestVerifiedMatchFromHints('sendgrid', [parent, ...getProjectScopeHints(p.project)]) };
}

async function observeMailAuthority(ctx: CommandContext, p: TestInboundParams,
  { parent, authorizationId, dns, sendgrid }: Pick<ReturnType<typeof selectEmailOwner>, 'parent' | 'authorizationId' | 'dns' | 'sendgrid'>) {
  const hints = [parent, ...getProjectScopeHints(p.project)];
  if (!sendgrid || sendgrid.status !== 'verified' || sendgrid.provider !== 'sendgrid') return stopInbound('The authenticated parent needs its verified SendGrid connection.');
  const adapter = new SendGridAdapter();
  adapter.connect(ctx.secretStore.decryptObject<SendGridCredentials>(sendgrid.credentialsEncrypted));
  const authId = authorizationId;
  const domain = await adapter.getDomainAuthentication(Number(authId));
  if (String(domain?.id) !== authId || domain?.valid !== true || normalizeDnsName(domain.domain) !== parent) return stopInbound('SendGrid could not verify the recorded parent domain on this account.');
  const zone = { provider: dns.provider, zoneId: dns.zone.id, zoneName: dns.zone.name, scope: { accountId: dns.zone.accountId } };
  const connection = await resolveDnsConnection({ context: ctx, zone, connectionScope: dns.connectionScope, scopeHints: [dns.zone.name, ...hints] });
  if ('blocked' in connection) return stopInbound(connection.blocked);
  const nativeZone = await connection.observer.observeZone();
  if (nativeZone.status !== 'present' || !isDeepStrictEqual(nativeZone.value.identity, zone) || nativeZone.value.visibility !== 'public'
    || nativeZone.value.providerNativeId !== zone.zoneId || !nativeZone.value.nameservers.length) return stopInbound('The Cloudflare zone, public authority or account could not be established.');
  const resolver = new PublicDnsClient();
  const query = (name: string, type: 2 | 15) => resolver.query(name, type, AbortSignal.timeout(15_000));
  const ns = await query(zone.zoneName, 2);
  if (ns.status !== 'known' || ns.code !== 0 || ns.answers.some(a => ![2, 46].includes(a.type) || publicName(a.name) !== zone.zoneName)
    || !isDeepStrictEqual(ns.answers.filter(a => a.type === 2).map(a => publicName(a.data)).sort(), nativeZone.value.nameservers.map(publicName).sort())) {
    return stopInbound('Public DNS does not confirm the selected Cloudflare nameservers.');
  }
  const cf = ctx.repos.connections.findById(connection.connectionId);
  if (!cf || cf.provider !== 'cloudflare' || cf.status !== 'verified') return stopInbound('The DNS connection changed.');
  const cloudflare = new CloudflareAdapter();
  cloudflare.connect(ctx.secretStore.decryptObject<CloudflareCredentials>(cf.credentialsEncrypted));
  // One complete provider inventory also catches delegated child zones and wildcard/implicit mail destinations.
  const records = z.array(providerRecord).parse(await cloudflare.listDnsRecords(zone.zoneId));
  const recordsAt = (hostname: string) => {
    const ancestors = new Set<string>();
    for (let name = hostname; name !== zone.zoneName; name = name.slice(name.indexOf('.') + 1)) {
      if (!name.endsWith('.' + zone.zoneName)) return stopInbound('The proposed mailbox lies outside the selected zone.');
      ancestors.add(name);
    }
    const enclosingNames = [...ancestors].slice(1).concat(zone.zoneName);
    const closest = enclosingNames.find(name => name === zone.zoneName || records.some(r => publicName(r.name) === name || publicName(r.name).endsWith('.' + name)));
    if (records.some(r => publicName(r.name) === '*.' + closest || r.type === 'NS' && ancestors.has(publicName(r.name)))) {
      return stopInbound('A DNS wildcard or delegated namespace overlaps the proposed host. Select a dedicated unused test hostname.');
    }
    return records.filter(r => publicName(r.name) === hostname);
  };
  return { dns, adapter, sendgridId: sendgrid.id, zone, connectionId: connection.connectionId, zoneFingerprint: dnsZoneFingerprint(nativeZone.value),
    recordsAt, query, hasDependentDnsRecords: (hostname: string) => records.some(record => publicName(record.name).endsWith('.' + hostname)
      || record.type === 'CNAME' && publicName(record.content) === hostname) };
}

export async function observeRetiredInboxAuthority(ctx: CommandContext, p: TestInboundParams, old: z.infer<typeof testInboundReview>) {
  const authority = await observeMailAuthority(ctx, p, recordedAuthority(ctx, old));
  if (authority.connectionId !== old.dnsId || authority.zoneFingerprint !== old.zoneFingerprint || !isDeepStrictEqual(authority.zone, old.zone)) {
    return stopInbound('The recorded Cloudflare account, zone or connection changed.');
  }
  return authority;
}

/** An HTTPS callback is meaningful only on its verified native web service. Prior authorization and zone bindings belong to the declared donor. */
export async function observeTestInbound(ctx: CommandContext, p: TestInboundParams) {
  const targetSpec = p.spec.environments[p.environmentName];
  const intent = targetSpec?.inboundTestEmail;
  const target = ctx.repos.environments.findByProjectAndName(p.project.id, p.environmentName);
  if (!intent || !target || targetSpec!.production !== false || targetSpec!.hosting.provider !== 'cloudrun') return stopInbound('Select a declared nonproduction Google Cloud test mailbox.');
  const { receipt, published, parent, authorizationId, sourceName, sourceId, dns, sendgrid } =
    selectEmailOwner(ctx, p, target, intent.hostname, intent.fromEnvironment);
  const google = await observeEngineDomainOrigin(p.project, target, targetSpec!, intent.hostname, intent.service, true);
  if (google.state !== 'ready' || !google.target) return stopInbound('The selected Google service or its native HTTPS origin is not ready.');
  const callback = new URL(intent.path, google.target.origin).href;
  const authority = await observeMailAuthority(ctx, p, { parent, authorizationId, dns, sendgrid });
  const { adapter, zone, connectionId, zoneFingerprint, recordsAt, query } = authority;
  const review = testInboundReview.parse({ hostname: intent.hostname, parent, source: sourceName, environment: target.name,
    targetId: target.id, sourceId, projectId: p.project.id, service: intent.service, targetFingerprint: google.target.targetFingerprint,
    callback, sendgridId: authority.sendgridId, authorizationId, dnsId: connectionId, zoneFingerprint, zone });
  if (receipt && !isDeepStrictEqual(receipt.review, review)) return stopInbound('An existing test-inbox receipt belongs to a different hostname, service or provider identity. Preserve it.');
  const listed = z.array(z.looseObject({ hostname: z.string().min(1) })).parse(await adapter.listInboundParseWebhooks())
    .filter(item => publicName(item.hostname) === review.hostname);
  const route = await adapter.readInboundParseForCreation(review.hostname);
  if (listed.length !== (route ? 1 : 0)) return stopInbound('The SendGrid account list and exact-hostname read disagree. Preserve the route.');
  const matches = route?.url === callback && route.spam_check === true && route.send_raw === false;
  if (receipt?.state === 'submitted') {
    if (!route) return stopInbound('SendGrid does not currently list a route for this hostname. Its original creation remains unconfirmed. Check the original account before planning again.');
    const accountRoute = listed[0]!;
    if (!matches || accountRoute.url !== callback || accountRoute.spam_check !== true || accountRoute.send_raw !== false) {
      return stopInbound('SendGrid reports a different callback or mail settings in the account list or exact route. Check the original route before planning again.');
    }
    // The submitted create requested no security-policy attachment. Omission is not proof of unsigned delivery.
    if (route.security_policy !== undefined || Object.hasOwn(accountRoute, 'security_policy')) {
      return stopInbound('SendGrid reports a security policy outside the original test inbox request. Check its policy before using this route.');
    }
  }
  if (!receipt && route) return stopInbound('A SendGrid route already exists at this hostname. Choose an unused test hostname.');
  if (receipt && !matches) return stopInbound('The acknowledged SendGrid route is missing or differs from the reviewed callback. Preserve the current settings.');
  const exact = recordsAt(intent.hostname);
  const ownedMx = exact.length === 1 && exact[0]!.type === 'MX' && publicName(exact[0]!.content) === 'mx.sendgrid.net' && exact[0]!.priority === 10;
  if (exact.length && (!receipt || !ownedMx)) return stopInbound('The hostname already has DNS records. Preserve them and select a different test hostname.');
  const publicMx = await query(intent.hostname, 15);
  const publicAbsent = publicMx.status === 'known' && publicMx.code === 3 && !publicMx.answers.length;
  const publicReady = publicMx.status === 'known' && publicMx.code === 0 && publicMx.answers.filter(a => a.type !== 46).length === 1
    && publicMx.answers.some(a => a.type === 15 && publicName(a.name) === intent.hostname && /^10 mx\.sendgrid\.net\.?$/i.test(a.data));
  if ((!exact.length && !publicAbsent) || exact.length && !publicReady && !publicAbsent) return stopInbound('Public DNS has an existing or unknown destination. Recheck the exact hostname and zone.');
  const mxId = ownedMx ? zone.zoneId + '/' + exact[0]!.id : undefined;
  if (published) {
    const owned = readDnsOwnedRecords(ctx, target, TEST_INBOUND_OWNER);
    if (!mxId || owned.length !== 1 || owned[0]!.name !== intent.hostname || owned[0]!.type !== 'MX' || owned[0]!.nativeId !== mxId) {
      return stopInbound('The owned MX has disappeared or its native identity changed. No replacement is authorized.');
    }
  }
  return { intent, dns, targetSpec: targetSpec!, target, review, adapter, receipt, published, publicReady, ownedMx, mxId, recordsAt, query,
    hasDependentDnsRecords: authority.hasDependentDnsRecords };
}
