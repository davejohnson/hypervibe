import { isDeepStrictEqual } from 'node:util';
import { DomainHandoffBlocked, type HandoffReview } from '../domain/plan/domain-handoff.js';
import { forwardedDirectRoute } from '../domain/services/domain-handoff-guard.js';
import { observeEngineDomainIdentity, observeEngineTargetHealth } from '../domain/services/domain-target.service.js';
import { domainHttpsReady, observeDomainMapping } from './infrastructure-engine-domain.js';
import { verifyGcpDomainEngineOwnership } from './gcp-domain-ownership.js';
import { directAddresses, googleDirectTarget, verifyDirectHttpRedirect, verifyDirectHttps } from './google-direct-origin.js';
import { gcpDomainDnsOwner, observeEdgeDomainDns } from './dns-engine.js';
import { PublicDnsClient, normalizeDnsName } from '../adapters/dns/public-dns.client.js';
import type { CommandContext } from './context.js';
import type { EnginePlanParams } from './cloud-engines.js';

import type { EngineContext } from './infrastructure-engine.js';
import type { EnvironmentSpec } from '../domain/spec/spec.schema.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import { openTofuEngine } from './engine-shared.js';
import { loadBalancerOrigin, observeGoogleHttps } from './google-https-route.js';

const stop = (message: string): never => { throw new DomainHandoffBlocked(message); };

async function resolveDirectTarget(context: EngineContext, env: EnvironmentSpec, target: Environment, review: HandoffReview, path: string, allowPendingCertificate: boolean) {
  const selected = env.googleHttpsLoadBalancer;
  if (selected?.hostname === review.hostname) {
    if (allowPendingCertificate) return stop('The load balancer must serve verified HTTPS before switching the hostname.');
    const host = loadBalancerOrigin(env, target);
    if (!host) return stop('The load balancer must have the reviewed forwarding identity.');
    const engine = await openTofuEngine();
    if ('blocked' in engine) return stop(engine.blocked);
    const result = await observeGoogleHttps(context, selected, path, engine, undefined, host);
    const traffic = result.records.find(record => record.purpose === 'traffic' && record.name === host);
    if (!traffic) return stop('The Google load balancer is waiting for its certificate and HTTPS listener. Keep the Worker serving.');
    if (selected.redirectHttp && !result.httpReady) return stop('Wait for the Google HTTP listener to redirect the public hostname to HTTPS.');
    if (selected.redirectHttp && !await verifyDirectHttpRedirect(selected.hostname, path, traffic.values[0]!)) return stop('Wait for the Google address to return the HTTP-to-HTTPS redirect for this hostname.');
    return { direct: { host, records: [traffic] }, mapping: { ready: true, sourceFingerprint: result.fingerprint }, awaitingCertificate: false };
  }
  const { serviceResourceName } = await import('./infrastructure-engine.js');
  const serviceName = serviceResourceName(context, target.name, review.targetService);
  const mapping = await observeDomainMapping({ ...context, serviceName }, review.hostname);
  if (mapping.state === 'unknown') return stop(mapping.reason);
  if (mapping.state === 'absent') return stop('Run hv_plan scope="infrastructure" to prepare the Cloud Run mapping and its ownership proof. The Worker keeps serving.');
  const owner = gcpDomainDnsOwner(target, review.hostname, env.domain);
  const ownership = await verifyGcpDomainEngineOwnership(context, review.hostname, mapping, owner !== 'gcp-domain');
  if (!ownership.ready) return stop(ownership.reason ?? 'The Cloud Run mapping identity is unknown.');
  const direct = googleDirectTarget(mapping, review.zone.zoneName);
  if (!direct) return stop('Google has not returned a complete supported DNS target for the hostname. Keep the existing route.');
  const awaitingCertificate = !mapping.ready && mapping.waitingForCertificate === true;
  if (!mapping.ready && !(allowPendingCertificate && awaitingCertificate && env.production === false)) {
    return stop('Cloud Run has not issued the certificate for this hostname. A non-production hostname waiting on DNS can use scope="domain-handoff" with allowPendingCertificate=true to review moving DNS first and interrupting HTTPS.');
  }
  return { direct, mapping, awaitingCertificate };
}

/** First prove the hostname directly at Google. The existing Worker can still answer public health checks. */
export async function inspectDirectHandoff(ctx: CommandContext, params: EnginePlanParams, review: HandoffReview, allowPendingCertificate = false) {
  const env = params.spec.environments[params.environmentName]!;
  const target = ctx.repos.environments.findByProjectAndName(params.project.id, params.environmentName);
  const intent = forwardedDirectRoute(env, target);
  if (!target || !intent || !('review' in intent) || !isDeepStrictEqual(intent.review, review)) return stop('The target, hostname or DNS owner changed. Preserve the serving route.');
  const { resolveEngineContext } = await import('./infrastructure-engine.js');
  const context = await resolveEngineContext(ctx, params.project, params.spec, params.environmentName);
  if ('blocked' in context) return stop(context.blocked);
  const identity = await observeEngineDomainIdentity(params.project, target, env, review.hostname, review.targetService);
  if ('unknown' in identity || !identity.latestRevisionReady || identity.target.origin !== review.edge.origin || identity.target.targetFingerprint !== review.edge.targetFingerprint) {
    return stop('Google could not verify the original public service identity and its ready revision. The serving route is kept.');
  }
  const path = env.services[review.targetService]!.healthCheckPath ?? '/';
  const { direct, mapping, awaitingCertificate } = await resolveDirectTarget(context, env, target, review, path, allowPendingCertificate);
  const addresses = await directAddresses(direct.host, direct.records);
  if (!addresses.length) return stop('The Google DNS target does not resolve to the expected addresses.');
  if (awaitingCertificate) {
    if ((await observeEngineTargetHealth(identity, path)).state !== 'ready') return stop('The native Google application must be healthy before moving its DNS for certificate issuance.');
  } else {
    const probes = await Promise.all(addresses.map(ip => verifyDirectHttps(review.hostname, path, ip)));
    if (!probes.includes(true) || probes.includes(false)) {
      return stop('The Google endpoint must present a valid certificate for this hostname and answer its health check directly. Check the infrastructure plan for the staged DNS records. The existing route is kept.');
    }
  }
  const dns = await observeEdgeDomainDns(ctx, params.project, target, review.hostname, true, undefined, 'direct');
  if (!isDeepStrictEqual(dns.zone, review.zone) || dns.connectionId !== review.dnsConnectionId || dns.traffic.id !== review.recordId
    || dns.traffic.address !== review.recordAddress || dns.verification.length) return stop('The adopted traffic record changed. Preserve its current owner.');
  const forward = dns.traffic.proxied === true && dns.traffic.value === new URL(review.edge.origin).hostname;
  const switched = dns.traffic.proxied === false && dns.traffic.value === direct.host;
  if (!forward && !switched) return stop('The current CNAME differs from both the original Worker and the reviewed Google route.');
  const declaration = intent.loadBalancer ? 'remove googleHttpsLoadBalancer and the native domain declaration for this hostname if present' : env.domain === review.hostname ? 'remove the primary domain and its DNS settings'
    : `remove the ${review.hostname} entry from domains`;
  const edgeDomain = { hostname: review.hostname, service: review.targetService, fromEnvironment: review.sourceEnvironment };
  const rollback = `To restore the Worker before its route is withdrawn, make one hv_spec edit to ${declaration} and set edgeDomain to ${JSON.stringify(edgeDomain)}. Then review scope="domain-handoff".`;
  return { target, hostname: review.hostname, direct, mapping, dns, switched, addresses, path, awaitingCertificate, rollback };
}

export async function verifyPublicDirectRoute(observed: Awaited<ReturnType<typeof inspectDirectHandoff>>) {
  if (!observed.mapping.ready) return stop(`DNS points to Google. The certificate is pending. Keep the Worker until public HTTPS is healthy. ${observed.rollback}`);
  if (!observed.switched || observed.dns.pending) return stop('Finish and verify the reviewed DNS-only CNAME change before withdrawing the Worker route.');
  const updatedAt = Date.parse(observed.dns.traffic.modifiedAt ?? '');
  if (!Number.isFinite(updatedAt) || Date.now() - updatedAt < 300_000) return stop('Keep the Worker route until the DNS-only record has been confirmed for at least the previous five-minute Cloudflare TTL.');
  if (observed.direct.records.length) {
    if (!(await directAddresses(observed.hostname, observed.direct.records, observed.direct.host)).length) return stop('Public DNS has not finished serving Google’s complete address set. Keep the Worker route for cached visitors.');
  } else {
    const response = await new PublicDnsClient().queryRecords(observed.hostname, 5, AbortSignal.timeout(10_000));
    if (response.status !== 'known' || response.code !== 0 || response.answers.length !== 1 || response.answers[0]!.type !== 5
      || normalizeDnsName(response.answers[0]!.name) !== observed.hostname || normalizeDnsName(response.answers[0]!.data) !== observed.direct.host) {
      return stop('The public hostname has not yet switched to the Google CNAME. Preserve the forwarding route.');
    }
  }
  if (!await domainHttpsReady(observed.hostname, observed.path)) return stop('Public HTTPS did not return a healthy application response. Preserve the forwarding route.');
}
