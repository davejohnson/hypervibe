import { inspectDirectHandoff, verifyPublicDirectRoute } from './direct-domain-handoff.js';
import { isDeepStrictEqual } from 'node:util';
import { getDb } from '../adapters/db/sqlite.adapter.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import type { Project } from '../domain/entities/project.entity.js';
import { ConvergeExecutor, type PlanRunDocument } from '../domain/plan/converge.executor.js';
import { DomainHandoffBlocked, handoffReviewSchema, ownedEdgeEndpoint, handoffDnsTarget, type HandoffDnsStage, type HandoffReview, type HandoffStep } from '../domain/plan/domain-handoff.js';
import { requiresActionConfirmation, type PlanAction } from '../domain/plan/plan.types.js';
import { parseHostingBindings } from '../domain/ports/hosting.port.js';
import { engineSegmentOf } from '../domain/ports/infrastructure-engine.port.js';
import { supportsEdgeMaintenance, supportsEdgeTraffic, supportsWorkloadMaintenance } from '../domain/ports/maintenance.port.js';
import { resolveCloudflareEdgeTransportThroughRegistry } from '../domain/registry/cloudflare-integration.registry.js';
import { observedDomainService, supportsCustomDomainDetach, supportsScopedCustomDomainRead } from '../domain/services/domain-attach-policy.js';
import { normalizeProviderDnsRecord, normalizeProviderDnsRecordForDomain } from '../domain/services/domain-dns-records.js';
import { observeEngineDomainIdentity, observeEngineTargetHealth, type EngineDomainIdentity } from '../domain/services/domain-target.service.js';
import { parseEnvironmentMaintenanceBinding } from '../domain/services/environment-maintenance.service.js';
import { forwardedDirectRoute } from '../domain/services/domain-handoff-guard.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';
import type { CommandContext } from './context.js';
import { edgeDomainDnsHoldings, hasAdoptedEdgeDomainDns, observeEdgeDomainDns, prepareDnsEnginePlan, verifyHandoffDnsPayload, type DnsPlanDescriptor } from './dns-engine.js';
import { persistDnsPlanRun, type SavedDnsPlan } from './dns-hosting.js';

interface Params { project: Project; spec: ProjectSpec; environmentName: string; specRevision: number }
type Route = NonNullable<ProjectSpec['environments'][string]['edgeDomain']>;
type Dns = Awaited<ReturnType<typeof observeEdgeDomainDns>>;
const stop = (message: string): never => { throw new DomainHandoffBlocked(message); };
const blocked = (error: unknown) => ({ blocked: [error instanceof DomainHandoffBlocked || typeof error === 'string' ? String(error instanceof Error ? error.message : error)
  : 'The hostname transfer could not verify its saved identities or provider observations. Preserve the live route.'] });

async function verifyWorker(edge: HandoffReview['edge']) {
  const connection = await resolveCloudflareEdgeTransportThroughRegistry(edge.hostname);
  if ('error' in connection || !supportsEdgeTraffic(connection.transport)) {
    return stop('error' in connection && connection.pluginMissing
      ? connection.error
      : 'The owned Cloudflare Worker route cannot be observed.');
  }
  const live = await connection.transport.observeTrafficEdge(edge.hostname, edge, edge);
  if (live.state !== 'active' || !live.markerVerified) stop('The public hostname does not return the verified marker for this exact Worker and destination.');
}

async function verifyRouteOwner(params: Params, target: Environment, edge: HandoffReview['edge'], route: Route) {
  const spec = params.spec.environments[target.name]!;
  if (edge.hostname !== route.hostname) return stop('The recorded Worker must match the target hostname.');
  const identity = await observeEngineDomainIdentity(params.project, target, spec, route.hostname, route.service);
  if ('unknown' in identity || identity.target.targetFingerprint !== edge.targetFingerprint || identity.target.origin !== edge.origin) {
    return stop('The exact target web service or its provider HTTPS endpoint has changed or is unavailable.');
  }
  await verifyWorker(edge);
  return identity;
}

async function verifyApplication(params: Params, target: Environment, route: Route, identity: EngineDomainIdentity) {
  const path = params.spec.environments[target.name]!.services[route.service]!.healthCheckPath ?? '/';
  const native = await observeEngineTargetHealth(identity, path);
  if (native.state !== 'ready') return stop(native.reason ?? 'The target web service is unhealthy.');
  const url = new URL(path, `https://${route.hostname}`);
  if (url.origin !== `https://${route.hostname}` || url.hash) stop('The public health check must stay on the reviewed HTTPS hostname.');
  const response = await fetch(url, { redirect: 'manual', headers: { 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout(10_000) });
  await response.body?.cancel();
  if (response.status < 200 || response.status >= 400) stop('The public hostname must return a healthy application response or redirect through the verified Worker.');
}

export async function verifyRoute(params: Params, target: Environment, edge: HandoffReview['edge'],
  route = params.spec.environments[target.name]?.edgeDomain) {
  if (!route) return stop('The target route is unknown.');
  await verifyApplication(params, target, route, await verifyRouteOwner(params, target, edge, route));
}

async function inspect(ctx: CommandContext, params: Params, observation: 'ownership' | 'serving' = 'ownership') {
  const target = ctx.repos.environments.findByProjectAndName(params.project.id, params.environmentName);
  const desired = params.spec.environments[params.environmentName]?.edgeDomain;
  if (!target || !params.spec.environments[target.name] || target.projectId !== params.project.id) return stop('Select the declared target environment for the hostname transfer.');
  const incoming = target.platformBindings.domainHandoffIncoming ? handoffReviewSchema.parse(target.platformBindings.domainHandoffIncoming) : undefined;
  const completed = target.platformBindings.edgeDomain;
  if (completed && !desired) return stop('edgeDomain was removed from this environment while it still forwards the hostname. Run hv_plan scope="domain-handoff" again to review stopping the forwarding, or put edgeDomain back.');
  const cancelling = !desired && Boolean(incoming);
  const routeIntent = desired ?? (incoming && { hostname: incoming.hostname, service: incoming.targetService, fromEnvironment: incoming.sourceEnvironment });
  if (!routeIntent) {
    const forwardingSources = Object.entries(params.spec.environments)
      .filter(([sourceName, sourceSpec]) => sourceName !== target.name
        && Boolean(sourceSpec.domain)
        && sourceSpec.domainTarget?.environment === target.name);
    if (forwardingSources.length === 1) {
      const [sourceName, sourceSpec] = forwardingSources[0]!;
      const source = ctx.repos.environments.findByProjectAndName(params.project.id, sourceName);
      if (source && !hasAdoptedEdgeDomainDns(source, sourceSpec.domain!)) {
        const maintenance = parseEnvironmentMaintenanceBinding(source);
        const activelyForwarding = sourceSpec.maintenance?.enabled === true
          && sourceSpec.maintenance.mode === 'application'
          && sourceSpec.maintenance.page === 'off'
          && maintenance?.state === 'active'
          && !maintenance.pendingEdge
          && Boolean(maintenance.edge?.origin && maintenance.edge.targetFingerprint && maintenance.edge.hostname === sourceSpec.domain);
        return stop(activelyForwarding
          ? `Adopt the exact Cloudflare DNS records on "${sourceName}" with hv_plan env="${sourceName}" scope="domain-adoption" first, then set edgeDomain on "${target.name}".`
          : `Adopt the exact Cloudflare DNS records on "${sourceName}" with hv_plan env="${sourceName}" scope="domain-adoption" first, finish forwarding "${sourceSpec.domain}" to "${target.name}", then set edgeDomain on "${target.name}".`);
      }
    }
    return stop('Set edgeDomain on the destination environment after the source hostname is forwarding there.');
  }
  const { hostname, service, fromEnvironment } = routeIntent;
  if (completed) {
    const review = handoffReviewSchema.parse(completed);
    if (review.projectId !== params.project.id || review.targetId !== target.id || review.targetEnvironment !== target.name
      || review.sourceEnvironment !== fromEnvironment || review.hostname !== hostname || review.targetService !== service) return stop('The target intent differs from its durable hostname ownership.');
    const identity = await verifyRouteOwner(params, target, review.edge, routeIntent);
    const dns = await observeEdgeDomainDns(ctx, params.project, target, hostname, true, undefined, observation);
    if (dns.connectionId !== review.dnsConnectionId || !isDeepStrictEqual(dns.zone, review.zone) || dns.traffic.id !== review.recordId
      || dns.traffic.address !== review.recordAddress || dns.traffic.value !== new URL(review.edge.origin).hostname || dns.verification.length || dns.pending) {
      return stop('The transferred DNS record or its saved ownership no longer matches the target.');
    }
    return { status: 'owned' as const, review, target, identity };
  }
  const source = ctx.repos.environments.findByProjectAndName(params.project.id, fromEnvironment);
  const sourceSpec = params.spec.environments[fromEnvironment];
  if (!source || source.id === target.id || source.projectId !== target.projectId || !sourceSpec || sourceSpec.domain !== hostname
    || sourceSpec.domainTarget?.environment !== target.name || sourceSpec.domainTarget.service !== service
    || sourceSpec.maintenance?.enabled !== true || sourceSpec.maintenance.mode !== 'application' || sourceSpec.maintenance.page !== 'off') {
    return stop('Keep the source in application maintenance with its verified hostname forwarding to this destination until ownership transfers.');
  }
  if (target.platformBindings['dnsEngine_edge-domain'] !== undefined) return stop('The target already has DNS state for a different or incomplete hostname transfer.');
  if (cancelling && (source.platformBindings.domainHandoff || source.platformBindings.edgeDomainReleased)) {
    return stop('The source release has already been requested. Restore the original target edgeDomain and continue the handoff from its current provider state.');
  }
  if (cancelling && !isDeepStrictEqual(source.platformBindings.domainHandoffRoute, incoming)) {
    return stop('Both environments must record the same pending transfer before it can be cancelled.');
  }
  const maintenance = parseEnvironmentMaintenanceBinding(source);
  const edge = maintenance?.edge;
  if (maintenance?.state !== 'active' || maintenance.pendingEdge || !edge?.origin || !edge.targetFingerprint || edge.hostname !== hostname) {
    return stop('The source must have a completed, verified forwarding route before ownership can move.');
  }
  const route = { ...edge, origin: edge.origin, targetFingerprint: edge.targetFingerprint };
  const bindings = parseHostingBindings(source);
  const attachment = bindings.domainDns;
  if (!bindings.provider || bindings.provider !== sourceSpec.hosting.provider || !bindings.projectId || !bindings.environmentId
    || attachment?.name !== hostname || !attachment.providerDomainId || !attachment.serviceName || !attachment.serviceId
    || attachment.environmentId !== bindings.environmentId || bindings.services?.[attachment.serviceName]?.serviceId !== attachment.serviceId) {
    return stop('The source needs the exact adopted hosting project, environment, service and custom-domain identities.');
  }
  for (const project of ctx.repos.projects.findAll()) for (const other of ctx.repos.environments.findByProjectId(project.id)) {
    if (other.id === source.id) continue;
    const owner = parseHostingBindings(other);
    const otherEdge = parseEnvironmentMaintenanceBinding(other)?.edge;
    if (owner.provider === bindings.provider && owner.projectId === bindings.projectId && owner.environmentId === bindings.environmentId
      || otherEdge?.zoneId === edge.zoneId && otherEdge.routeId === edge.routeId) return stop('Another environment claims the same hosting environment or Worker route. Resolve the competing identity first.');
  }
  const active = await ctx.adapterFactory.getProviderAdapter(bindings.provider, params.project, undefined, { environment: source, hosting: sourceSpec.hosting });
  if (!active.success || active.adapter?.name !== bindings.provider || !active.adapter?.observe || !supportsCustomDomainDetach(active.adapter)
    || !supportsWorkloadMaintenance(active.adapter) || !supportsScopedCustomDomainRead(active.adapter)) return stop('The source hosting connection cannot verify and release this exact attachment.');
  for (const [name, workload] of Object.entries(sourceSpec.services)) {
    const snapshot = maintenance.workloads?.[name];
    if (!snapshot || snapshot.serviceId !== bindings.services?.[name]?.serviceId || snapshot.workloadKind !== workload.workloadKind) {
      return stop('The paused source no longer has an exact snapshot for every declared workload.');
    }
    const current = await active.adapter.observeMaintenanceWorkload(source, snapshot.serviceId, snapshot.workloadKind);
    if (current.state !== 'suspended' || current.serviceId !== snapshot.serviceId || current.workloadKind !== snapshot.workloadKind
      || snapshot.environmentId && current.environmentId !== snapshot.environmentId) return stop('Every source workload must remain paused on its exact serving environment.');
  }
  const live = await active.adapter.observe(source);
  const owner = observedDomainService(live, { ...bindings, serviceId: attachment.serviceId, serviceName: attachment.serviceName });
  if (!owner || !live.projectExists || live.partial || live.provider !== bindings.provider || live.completeness?.project !== 'complete'
    || live.completeness.environment !== 'complete' || live.completeness.services !== 'complete') return stop('The source hosting inventory is incomplete or the serving service changed.');
  const owners = live.services.filter(item => item.customDomains.includes(hostname));
  const status = owner.customDomainStatus?.[hostname];
  const scoped = await active.adapter.getCustomDomainStatus({ projectId: bindings.projectId, environmentId: bindings.environmentId,
    serviceId: attachment.serviceId, domain: hostname }).catch(() => stop('The exact source service domain inventory is incomplete. Preserve the route and verification records.'));
  if (scoped === null ? owners.length !== 0 : !scoped || scoped.id !== attachment.providerDomainId
    || scoped.domain.toLowerCase().replace(/\.$/, '') !== hostname || owners.length !== 1) return stop('The exact source attachment changed or the scoped domain reads disagree.');
  if (owners.length && (owners.length !== 1 || owners[0] !== owner || status?.providerDomainId !== attachment.providerDomainId)) {
    return stop('A different source service or attachment now owns the hostname.');
  }
  const pending = source.platformBindings.domainHandoff ? handoffReviewSchema.parse(source.platformBindings.domainHandoff) : undefined;
  const started = source.platformBindings.domainHandoffRoute ? handoffReviewSchema.parse(source.platformBindings.domainHandoffRoute) : undefined;
  if (!owners.length && !pending) return stop('Source absence alone does not prove an authorized release. Preserve the DNS and verify the exact original attachment.');
  const dns = await observeEdgeDomainDns(ctx, params.project, source, hostname, false);
  if (dns.zone.zoneId !== edge.zoneId || dns.zone.scope.accountId !== edge.accountId) return stop('The Worker and the adopted DNS record belong to different Cloudflare zones or accounts.');
  const directHost = new URL(route.origin).hostname;
  let sourceHost: string | undefined;
  if (owners.length) {
    const requirements = status?.dnsRecords?.map(record => bindings.provider === 'railway' && record.type === 'TXT' && record.purpose === 'verification'
      ? normalizeProviderDnsRecordForDomain(record, hostname, dns.zone.zoneName) : normalizeProviderDnsRecord(record));
    const traffic = requirements?.filter(row => row?.name === hostname && row.type === 'CNAME');
    if (traffic?.length !== 1 || !traffic[0] || ![traffic[0].value, directHost].includes(dns.traffic.value)
      || dns.verification.some(record => !requirements?.some(row => row?.type === 'TXT' && row.name === record.name && row.value === record.value))) {
      return stop('The source provider’s domain requirements do not identify the adopted traffic and verification records.');
    }
    sourceHost = traffic[0].value;
  } else if (dns.traffic.value !== directHost) return stop('The source hosting attachment is gone but its public DNS does not point to the replacement.');
  const verification = dns.verification.map(({ name, id, address }) => ({ name, id, address })).sort((a,b) => a.id.localeCompare(b.id));
  if (pending && (verification.some(record => !pending.verification.some(old => isDeepStrictEqual(old, record)))
    || owners.length && !isDeepStrictEqual(verification, pending.verification))) return stop('The saved verification records changed during hostname release.');
  const review = handoffReviewSchema.parse({ hostname, projectId: params.project.id, sourceEnvironment: source.name, sourceId: source.id,
    targetEnvironment: target.name, targetId: target.id, targetService: service, sourceProvider: bindings.provider, providerProjectId: bindings.projectId,
    providerEnvironmentId: bindings.environmentId, sourceService: attachment.serviceName, sourceServiceId: attachment.serviceId,
    attachmentId: attachment.providerDomainId, zone: dns.zone, dnsConnectionId: dns.connectionId, recordId: dns.traffic.id,
    recordAddress: dns.traffic.address, verification: pending?.verification ?? verification, edge: route });
  if (pending && !isDeepStrictEqual(pending, review) || started && !isDeepStrictEqual(started, review) || incoming && !isDeepStrictEqual(incoming, review)) {
    return stop('The source or destination changed during the reviewed handoff. Preserve both ownership receipts.');
  }
  if (cancelling) {
    await verifyWorker(route);
    if (!sourceHost || sourceHost === directHost || sourceHost === hostname) return stop('The source attachment must identify its own distinct CNAME before cancelling the transfer.');
    return { status: 'cancelling' as const, review, target, source, sourceSpec, dns, sourceHost };
  }
  if (owners.length) await verifyRoute(params, target, route, routeIntent);
  else {
    if (!started || !incoming) return stop('Both environments must still record the reviewed transfer after the source release.');
    // Only DNS proof cleanup and local ownership transfer remain. Neither redirects traffic or releases a hosting attachment.
    await verifyRouteOwner(params, target, route, routeIntent);
  }
  return { status: owners.length ? 'attached' as const : 'released' as const, review, target, source, sourceSpec, dns, adapter: active.adapter };
}

/** `worker` is the script's name in Cloudflare. `note` says in plain words what it does, so an owner who finds it there leaves it alone. */
export type PublicEdgeStatus =
  | { state: 'awaiting_handoff'; hostname: string; service: string }
  | { state: 'unverified'; owner?: 'target'; reason: string; publicUrl?: string; nativeOrigin?: string; service?: string; worker?: string; note?: string }
  | { state: 'serving'; publicUrl: string; nativeOrigin: string; service: string; worker?: string; note?: string };

function recordedEdge(target: Environment, confirmed: boolean) {
  const endpoint = ownedEdgeEndpoint(target);
  if (!endpoint) return undefined;
  const { edge, hostname, targetEnvironment } = handoffReviewSchema.parse(target.platformBindings.edgeDomain);
  const keep = 'Do not delete it in Cloudflare. To stop forwarding, remove edgeDomain from this environment and review hv_plan scope="domain-handoff".';
  return { ...endpoint, worker: edge.scriptName, note: confirmed
    ? `The Cloudflare Worker named ${edge.scriptName} forwards ${hostname} to ${targetEnvironment} and is in use. ${keep}`
    : `Hypervibe recorded the Cloudflare Worker named ${edge.scriptName} as forwarding ${hostname} to ${targetEnvironment}. That could not be confirmed just now. ${keep}` };
}

/** Only live provider, DNS and HTTP reads for a recorded transfer. A desired route alone is reported as pending. */
export async function publicEdgeStatus(ctx: CommandContext, params: Params): Promise<PublicEdgeStatus | undefined> {
  const desired = params.spec.environments[params.environmentName]?.edgeDomain;
  const target = ctx.repos.environments.findByProjectAndName(params.project.id, params.environmentName);
  const direct = forwardedDirectRoute(params.spec.environments[params.environmentName], target);
  if (direct && 'review' in direct && direct.review) {
    const review = direct.review;
    try {
      const current = await inspectDirectHandoff(ctx, params, review);
      await verifyPublicDirectRoute(current);
      return { state: 'serving', publicUrl: 'https://' + review.hostname, nativeOrigin: review.edge.origin, service: review.targetService,
        note: target?.platformBindings.directDomain ? 'Google serves this hostname directly.' : 'Google serves this hostname. Review domain-handoff to withdraw the old Worker route.' };
    } catch (error) { return { state: 'unverified', publicUrl: 'https://' + review.hostname, nativeOrigin: review.edge.origin, service: review.targetService,
      reason: blocked(error).blocked[0]! }; }
  }
  if (!desired && target?.platformBindings.domainHandoffIncoming) return {
    state: 'unverified', reason: 'A hostname transfer is still pending. Review the target domain-handoff plan.',
  };
  if (!target?.platformBindings.edgeDomain) return desired ? { state: 'awaiting_handoff', hostname: desired.hostname, service: desired.service } : undefined;
  const endpoint = recordedEdge(target, false);
  if (endpoint && !desired) return { state: 'unverified', ...endpoint,
    reason: 'edgeDomain was removed from this environment, but forwarding has not been stopped yet. Review hv_plan scope="domain-handoff" to stop it, or put edgeDomain back to keep it.' };
  if (!endpoint || !desired) return { state: 'unverified', reason: 'The recorded public route differs from current intent.' };
  try {
    const observed = await inspect(ctx, params, 'serving');
    if (observed.status === 'owned') {
      try { await verifyApplication(params, target, desired, observed.identity); }
      catch (error) {
        return { state: 'unverified', owner: 'target', ...endpoint, reason: error instanceof DomainHandoffBlocked
          ? error.message : 'The application health check did not complete.' };
      }
      return { state: 'serving', ...recordedEdge(target, true)! };
    }
  } catch (error) { return { state: 'unverified', ...endpoint, reason: blocked(error).blocked[0]! }; }
  return { state: 'unverified', ...endpoint, reason: 'The target has no fully verified public route.' };
}

function actionFor(review: HandoffReview, step: HandoffStep): PlanAction {
  const type = step === 'retire-forwarder' || step === 'forget-direct' || step === 'withdraw' || step === 'detach' || step === 'release' ? 'destroy' : step === 'verify' || step === 'verify-direct' ? 'noop' : 'update';
  return { id: `domain-handoff:${step}:${review.hostname}`, type, verified: true,
    resource: { kind: 'domain', provider: step === 'detach' ? review.sourceProvider : 'cloudflare', name: review.hostname },
    ...(type !== 'noop' && { requiresConfirm: true }), metadata: { operation: 'domainHandoff', step },
    reason: step === 'verify-direct' ? `Google serves ${review.hostname} directly through its verified domain mapping and DNS-only record.`
      : step === 'retire-forwarder' ? `Delete the unused forwarding Worker ${review.edge.scriptName} after verifying direct HTTPS for ${review.hostname} and checking the script and its Cloudflare attachments.`
      : step === 'resume-worker' ? `Confirm that the original Worker serves ${review.hostname} again and finish the rollback.`
      : step === 'forget-direct' ? `Finish retiring the transferred DNS record for ${review.hostname}. Review the remaining Google domain mapping and its origin records with the infrastructure plan.`
      : step === 'withdraw' ? `Withdraw the Cloudflare Worker route for ${review.hostname} after checking the public DNS, the Google certificate and the application directly. Its DNS record stays in service.`
      : step === 'release' ? `Stop forwarding ${review.hostname}, step 2 of 2. Removes the Cloudflare Worker ${review.edge.scriptName} and the route that send its visitors to ${review.targetEnvironment}, then forgets the address here. Its DNS record is already gone, so visitors see no further change.`
      : step === 'detach' ? `Release the exact ${review.sourceProvider} attachment ${review.attachmentId} for ${review.hostname}. The verified Worker and proxied DNS continue serving ${review.targetEnvironment}.`
      : step === 'cancel' ? `Cancel the ownership transfer for ${review.hostname}. ${review.sourceEnvironment} keeps the attachment, Worker and DNS. The Worker continues forwarding to ${review.targetEnvironment}.`
      : step === 'claim' ? `Transfer the existing Worker route and DNS ownership for ${review.hostname} to ${review.targetEnvironment}. The source workloads stay paused.`
      : `${review.targetEnvironment} owns and serves ${review.hostname} through its verified Worker and proxied CNAME.` };
}

function dnsStepFits(review: HandoffReview, dns: Dns, step: HandoffDnsStage['stage'], actions: PlanAction[]) {
  return actions.every(action => {
    if (action.type === 'noop') return true;
    if (action.metadata?.operation === 'dnsOwnershipReconcile') return dns.pending && action.type === 'update' && actions.length === 1;
    const addresses = engineSegmentOf(action)?.addresses;
    if (!addresses?.length || action.requiresConfirm !== true) return false;
    return step !== 'cleanup' ? action.type === 'update' && addresses.every(address => address === review.recordAddress)
      : action.type === 'destroy' && addresses.every(address => review.verification.some(old => old.address === address));
  });
}

function dnsStageFor(observed: Awaited<ReturnType<typeof inspect>>): HandoffDnsStage | undefined {
  if (observed.status === 'owned') return;
  if (observed.status === 'cancelling') {
    if (observed.dns.pending || observed.dns.traffic.value !== observed.sourceHost) return { stage: 'restore', sourceHost: observed.sourceHost };
  } else if (observed.dns.pending || observed.dns.traffic.value !== new URL(observed.review.edge.origin).hostname
    || observed.status === 'released' && observed.dns.verification.length) {
    return { stage: observed.status === 'attached' ? 'route' : 'cleanup' };
  }
}

/*
 * Stopping the forwarding of a moved hostname.
 *
 * Asked for by removing edgeDomain from the target's spec while the target still records the hostname. Putting it back
 * before the first apply returns to `forwarding`. States, read from the saved records and Cloudflare on every plan and apply:
 *
 *   forwarding  record kept, DNS record held   -> apply the DNS plan: the engine removes the one CNAME    -> dns-removed
 *   dns-removed record kept, DNS state empty   -> apply `release`: remove route and Worker, verify, save -> released
 *   released    no record on either environment; teardown and other plans are no longer held back
 *
 * DNS goes first. Once it is gone the address stops resolving, which is the outcome the owner approved. Removing the
 * Worker first would leave a proxied record sending visitors to the app under a hostname it does not answer to.
 * Every step is safe to repeat. An interrupted DNS apply still counts as held and is recovered by the next DNS plan.
 * A route or Worker that is already gone is provider-confirmed absence, so `release` finishes. Anything unread or
 * changed is unknown, not absent: the step stops and the record stays. The record is cleared last, in one transaction,
 * so no failure can leave a Worker, route or DNS record that Hypervibe no longer remembers.
 */
async function observeReleaseEdge(edge: HandoffReview['edge']) {
  const unknown = `Hypervibe cannot confirm that the Cloudflare Worker ${edge.scriptName} and its route for ${edge.hostname} are still the ones it recorded. Nothing was removed and the record is kept. Check that the Cloudflare connection can read and edit Workers and that the route was not changed, then plan again.`;
  const connection = await resolveCloudflareEdgeTransportThroughRegistry(edge.hostname);
  if ('error' in connection || !supportsEdgeTraffic(connection.transport) || !supportsEdgeMaintenance(connection.transport)) {
    return stop('error' in connection && connection.pluginMissing ? connection.error : unknown);
  }
  const adapter = connection.transport;
  // Reads only: the exact recorded route for this hostname, pointing at the recorded Worker, with nothing shadowing it.
  if (await adapter.prepareTrafficEdge(edge.hostname, edge, edge).then(() => true, () => false)) return { adapter, state: 'present' as const };
  const routes = await adapter.observeMaintenanceEdge(edge.hostname).catch(() => undefined);
  return routes?.state === 'inactive' ? { adapter, state: 'gone' as const } : stop(unknown);
}

async function inspectRelease(ctx: CommandContext, params: Params) {
  const target = ctx.repos.environments.findByProjectAndName(params.project.id, params.environmentName);
  const paidRoute = params.spec.environments[params.environmentName]?.googleHttpsLoadBalancer;
  if (paidRoute && handoffReviewSchema.safeParse(target?.platformBindings.edgeDomain).data?.hostname === paidRoute.hostname) {
    return stop('The Google HTTPS frontend requests the hostname that the recorded Worker is still serving. Keep the DNS record and review the dedicated handoff.');
  }
  const saved = handoffReviewSchema.safeParse(target?.platformBindings.edgeDomain ?? target?.platformBindings.directDomain);
  if (!target || !saved.success || saved.data.projectId !== params.project.id || saved.data.targetId !== target.id
    || saved.data.targetEnvironment !== target.name || saved.data.edge.hostname !== saved.data.hostname) {
    return stop('The saved record of this forwarded address cannot be read or belongs to another environment. Nothing was removed.');
  }
  const review = saved.data;
  const environmentSpec = params.spec.environments[target.name];
  if (!environmentSpec) return stop(`Keep ${target.name} in the project spec until ${review.hostname} is no longer forwarded.`);
  if (forwardedDirectRoute(environmentSpec, target)) return stop('This hostname is being moved to direct Cloud Run HTTPS. Its serving DNS record must be kept.');
  if (environmentSpec.edgeDomain) return stop('edgeDomain is declared on this environment again, so forwarding stays. Run hv_plan again.');
  let dns: ReturnType<typeof edgeDomainDnsHoldings> = 'missing';
  try { dns = edgeDomainDnsHoldings(target); } catch { /* an unreadable DNS record is treated like a missing one */ }
  if (dns === 'missing') return stop(`The saved record of the DNS entry for ${review.hostname} is missing or unreadable, so Hypervibe cannot tell whether that entry still exists. Nothing was removed.`);
  return { review, target, environmentSpec, dns, ...(target.platformBindings.directDomain ? {} : await observeReleaseEdge(review.edge)) };
}

const releaseDnsFits = (review: HandoffReview, actions: PlanAction[]) => actions.every(action => {
  if (action.type === 'noop') return true;
  if (action.metadata?.operation === 'dnsOwnershipReconcile') return action.type === 'update' && actions.length === 1;
  const addresses = engineSegmentOf(action)?.addresses;
  return action.type === 'destroy' && action.requiresConfirm === true && Boolean(addresses?.length)
    && addresses!.every(address => address === review.recordAddress || review.verification.some(old => old.address === address));
});

function saveStep(ctx: CommandContext, params: Params, target: Environment, review: HandoffReview, action: PlanAction, lock: boolean): SavedDnsPlan {
  const document: PlanRunDocument = { kind: 'hv_plan', scope: 'domain-handoff', environmentName: target.name,
    specRevision: params.specRevision, observedFingerprint: null, actions: [action], handoff: review,
    ...(lock && { lockEnvironmentIds: [review.sourceId] }) };
  const run = ctx.repos.runs.create({ projectId: params.project.id, environmentId: target.id, type: 'plan', plan: document });
  ctx.repos.runs.updateStatus(run.id, 'succeeded');
  return { planRunId: run.id, environmentName: target.name, specRevision: params.specRevision, actions: [action],
    confirmActions: requiresActionConfirmation(action) ? [action.id] : [], warnings: [] };
}

async function planRelease(ctx: CommandContext, params: Params): Promise<SavedDnsPlan | { blocked: string[] }> {
  const { review, target, environmentSpec, dns } = await inspectRelease(ctx, params);
  if (dns === 'empty') return saveStep(ctx, params, target, review, actionFor(review, target.platformBindings.directDomain ? 'forget-direct' : 'release'), false);
  const prepared = await prepareDnsEnginePlan({ ctx, project: params.project, environment: target, environmentSpec,
    owner: 'edge-domain', domain: review.hostname, records: [], remove: true });
  if (prepared.blocked?.length) return { blocked: prepared.blocked };
  if (prepared.ready || !releaseDnsFits(review, prepared.actions)) return blocked(`The DNS plan does not remove exactly the one record Hypervibe manages for ${review.hostname}. Nothing was removed.`);
  for (const action of prepared.actions) {
    if (action.type === 'destroy' && target.platformBindings.directDomain) action.reason = `Remove the transferred DNS record for ${review.hostname}. The hostname will stop resolving to Google. The mapping and origin records can be retired separately.`;
    else if (action.type === 'destroy') action.reason = `Stop forwarding ${review.hostname}, step 1 of 2. Removes the DNS record Hypervibe manages for it. The address stops working for visitors until you point it somewhere else. The Cloudflare Worker and route that forward it to ${review.targetEnvironment} are removed in the next step.`;
  }
  return persistDnsPlanRun(ctx, { project: params.project, environment: target, environmentName: target.name,
    specRevision: params.specRevision, prepared, source: { kind: 'domain-handoff', stage: 'release', review } });
}

async function runRelease(ctx: CommandContext, params: Params, review: HandoffReview, direct = false) {
  const observed = await inspectRelease(ctx, params);
  if (!isDeepStrictEqual(review, observed.review)) return stop('The record of this forwarded address changed since review. Run hv_plan again.');
  if (observed.dns !== 'empty') return stop(`The DNS record for ${review.hostname} must be removed first. Run hv_plan again.`);
  const unconfirmed = `Cloudflare did not confirm that the Worker and route for ${review.hostname} are gone. The record is kept. Run hv_plan again to finish.`;
  // Also runs when the route is already gone, so a Worker left behind by an interrupted earlier try is removed.
  if (direct !== Boolean(observed.target.platformBindings.directDomain)) return stop('The serving route changed since review.');
  if (!direct) {
    if (!('adapter' in observed)) return stop(unconfirmed);
    const receipt = await observed.adapter.removeMaintenanceEdge(review.edge);
    if (!receipt.success) return stop(unconfirmed);
    const after = await observed.adapter.observeMaintenanceEdge(review.hostname).catch(() => undefined);
    if (after?.state !== 'inactive') return stop(unconfirmed);
  }
  const { target } = observed;
  const source = ctx.repos.environments.findById(review.sourceId);
  const marker = source?.platformBindings.edgeDomainReleased as { hostname?: string; targetId?: string } | undefined;
  // The marker also keeps DNS records the old environment started after the move in their own state. Leave it if there are any.
  const donor = source && source.projectId === target.projectId && marker?.targetId === target.id && marker.hostname === review.hostname
    && source.platformBindings.dnsEngine === undefined ? source : undefined;
  getDb().transaction(() => {
    if (!ctx.repos.environments.replacePlatformBindingsIfUnchanged(target, { ...target.platformBindings, edgeDomain: undefined, directDomain: undefined, 'dnsEngine_edge-domain': undefined })
      || donor && !ctx.repos.environments.replacePlatformBindingsIfUnchanged(donor, { ...donor.platformBindings, edgeDomainReleased: undefined })) {
      stop('An environment changed while saving. The record is kept. Run hv_plan again to finish.');
    }
  })();
  ctx.repos.environments.syncRepoBindingsForId(target.id);
  if (donor) ctx.repos.environments.syncRepoBindingsForId(donor.id);
  if (direct) return { success: true, message: 'The transferred DNS record is gone. Review the infrastructure plan to retire the Google mapping and origin records.' };
  return { success: true, message: `${review.hostname} is no longer forwarded to ${target.name}. Its Worker, route and DNS record are gone. Point the address somewhere else when you are ready.` };
}

function releasing(ctx: CommandContext, params: Params) {
  const target = ctx.repos.environments.findByProjectAndName(params.project.id, params.environmentName);
  return Boolean(target?.platformBindings.edgeDomain ?? target?.platformBindings.directDomain) && !params.spec.environments[params.environmentName]?.edgeDomain;
}

export async function planDomainHandoff(ctx: CommandContext, params: Params, allowPendingCertificate = false, retireForwarder = false): Promise<SavedDnsPlan | { blocked: string[] }> {
  try {
    const owner = ctx.repos.environments.findByProjectAndName(params.project.id, params.environmentName);
    const direct = forwardedDirectRoute(params.spec.environments[params.environmentName], owner);
    if (retireForwarder && (!owner?.platformBindings.directDomain || !direct || 'blocked' in direct)) return stop('The forwarding route must first be withdrawn and the direct hostname recorded.');
    if (allowPendingCertificate && (params.spec.environments[params.environmentName]?.production !== false || !direct || 'blocked' in direct)) {
      return stop('DNS-first certificate issuance is available only for an explicitly non-production environment moving its existing Worker hostname to Google.');
    }
    if (owner?.platformBindings.directDomainSwitch && params.spec.environments[params.environmentName]?.edgeDomain) {
      const restored = await inspectWorkerRestore(ctx, params, owner);
      if (restored.forwarding && !restored.dns.pending) {
        await confirmWorkerRestore(params, owner, restored.review, restored.dns.traffic.modifiedAt);
        return saveStep(ctx, params, owner, restored.review, actionFor(restored.review, 'resume-worker'), false);
      }
      const handoff = { stage: 'restore-worker' as const, review: restored.review, googleHost: restored.googleHost };
      const { zone } = restored.review;
      const prepared = await prepareDnsEnginePlan({ ctx, project: params.project, environment: owner, owner: 'edge-domain', domain: restored.review.hostname,
        handoff, environmentSpec: { ...params.spec.environments[params.environmentName]!, domain: restored.review.hostname, domainProxy: true, dns: {
          provider: 'cloudflare', zone: { id: zone.zoneId, name: zone.zoneName, accountId: zone.scope.accountId }, policy: { proxy: 'on' } } },
        records: [{ key: restored.dns.traffic.key, name: restored.review.hostname, type: 'CNAME', values: [new URL(restored.review.edge.origin).hostname], ttl: 1, proxied: true }] });
      if (prepared.blocked) return { blocked: prepared.blocked };
      if (prepared.ready || !dnsStepFits(restored.review, restored.dns, 'restore-worker', prepared.actions)) return stop('Restoring the Worker must update only its original DNS record.');
      for (const action of prepared.actions) if (action.type === 'update') action.reason = 'Restore the original proxied CNAME and forward this hostname through the verified Worker again.';
      return persistDnsPlanRun(ctx, { ...params, environment: owner, prepared, source: { kind: 'domain-handoff', ...handoff } });
    }
    if (direct) {
      if ('blocked' in direct) return blocked(direct.blocked);
      const review = direct.review;
      const observed = await inspectDirectHandoff(ctx, params, review, allowPendingCertificate);
      if (retireForwarder && (!observed.switched || observed.dns.pending)) return stop('Verify that public DNS points directly to Google before retiring the forwarding script.');
      if (observed.switched && !observed.dns.pending) {
        await verifyPublicDirectRoute(observed);
        if (owner?.platformBindings.directDomain) {
          let remove = false;
          if (retireForwarder) {
            const connection = await resolveCloudflareEdgeTransportThroughRegistry(review.hostname);
            if ('error' in connection) return stop(connection.error);
            if (typeof connection.transport.inspectRetiredForwarder !== 'function') {
              return stop('The connected Cloudflare integration cannot inspect the retired forwarding script. Confirm its removal before continuing.');
            }
            const inspected = await connection.transport.inspectRetiredForwarder(review.edge);
            if (inspected !== 'owned' && inspected !== 'absent') {
              return stop('Cloudflare did not confirm whether the retired forwarding script is still present.');
            }
            remove = inspected === 'owned';
          }
          return saveStep(ctx, params, observed.target, review, actionFor(review, remove ? 'retire-forwarder' : 'verify-direct'), false);
        }
        await observeReleaseEdge(review.edge);
        return saveStep(ctx, params, observed.target, review, actionFor(review, 'withdraw'), false);
      }
      if (!observed.switched) await verifyWorker(review.edge);
      const dnsStep = { stage: 'direct' as const, googleHost: observed.direct.host };
      const prepared = await prepareDnsEnginePlan({ ctx, project: params.project, environment: observed.target,
        environmentSpec: { ...params.spec.environments[params.environmentName]!, dns: { ...direct.route.dns!, ttl: undefined, policy: { ...direct.route.dns!.policy, proxy: 'off' } } },
        owner: 'edge-domain', domain: review.hostname, handoff: { review, ...dnsStep },
        records: [{ key: observed.dns.traffic.key, name: review.hostname, type: 'CNAME', values: [dnsStep.googleHost], ttl: 1, proxied: false }] });
      if (prepared.blocked) return { blocked: prepared.blocked };
      if (prepared.ready || !dnsStepFits(review, observed.dns, 'direct', prepared.actions)) return stop('The DNS plan did not update the one recorded CNAME in place. The current route is kept.');
      for (const action of prepared.actions) if (action.type === 'update') action.reason = observed.awaitingCertificate
        ? `Point ${review.hostname} to ${dnsStep.googleHost} and disable the Cloudflare proxy so Google can issue the certificate. HTTPS can be unavailable until Google finishes. ${observed.rollback}`
        : `Point the same DNS record for ${review.hostname} to ${dnsStep.googleHost} and turn off the Cloudflare proxy. Google’s certificate and direct health check passed. Keep the Worker route until public DNS and HTTPS verify. ${observed.rollback}`;
      return persistDnsPlanRun(ctx, { ...params, environment: observed.target, prepared, source: { kind: 'domain-handoff', stage: 'direct', review,
        googleHost: dnsStep.googleHost, mapping: observed.mapping.sourceFingerprint, ...(observed.awaitingCertificate && { allowPendingCertificate: true }) } });
    }
    if (releasing(ctx, params)) return await planRelease(ctx, params);
    const observed = await inspect(ctx, params);
    const { review, target } = observed;
    if (observed.status === 'owned') await verifyApplication(params, target, params.spec.environments[target.name]!.edgeDomain!, observed.identity);
    const dnsStage = dnsStageFor(observed);
    if (observed.status !== 'owned' && dnsStage) {
      const { stage } = dnsStage;
      const targetHost = handoffDnsTarget(review, dnsStage);
      const prepared = await prepareDnsEnginePlan({ ctx, project: params.project, environment: observed.source,
        environmentSpec: observed.sourceSpec, owner: 'hosting-domain', domain: review.hostname, handoff: { review, ...dnsStage },
        records: [{ name: review.hostname, key: observed.dns.traffic.key, values: [targetHost], type: 'CNAME', ttl: 1, proxied: true }],
        ...(stage !== 'cleanup' && { retainExistingTypes: ['TXT'] }) });
      if (prepared.blocked?.length) return { blocked: prepared.blocked };
      if (prepared.ready || !dnsStepFits(review, observed.dns, stage, prepared.actions)) return blocked('The DNS plan does not isolate the in-place traffic update or the exact obsolete source verification records.');
      for (const action of prepared.actions.filter(item => item.type !== 'noop')) {
        if (action.metadata?.operation === 'dnsOwnershipReconcile') continue;
        action.reason = stage === 'restore'
          ? `Restore the same proxied CNAME for ${review.hostname} to ${targetHost}. The Worker continues forwarding to ${review.targetEnvironment}.`
          : stage === 'route'
          ? `Keep Cloudflare proxying on and update the same CNAME for ${review.hostname} to ${targetHost}. The existing Worker continues forwarding traffic.`
          : `Remove only source verification records previously owned for ${review.hostname}. Its verified destination CNAME stays in place.`;
      }
      return persistDnsPlanRun(ctx, { project: params.project, environment: observed.source, environmentName: observed.source.name,
        specRevision: params.specRevision, prepared, source: { kind: 'domain-handoff', stage, review } });
    }
    const nextStep = { cancelling: 'cancel', owned: 'verify', attached: 'detach', released: 'claim' } as const;
    return saveStep(ctx, params, target, review, actionFor(review, nextStep[observed.status]), observed.status !== 'owned');
  } catch (error) { return blocked(error); }
}

function saveBoth(ctx: CommandContext, source: Environment, target: Environment, donor: Record<string, unknown>, recipient: Record<string, unknown>) {
  getDb().transaction(() => {
    if (!ctx.repos.environments.replacePlatformBindingsIfUnchanged(source, donor)
      || !ctx.repos.environments.replacePlatformBindingsIfUnchanged(target, recipient)) stop('A hostname owner changed while saving the transfer. Neither binding was changed.');
  })();
  ctx.repos.environments.syncRepoBindingsForId(target.id);
  ctx.repos.environments.syncRepoBindingsForId(source.id);
}

function rememberTransfer(ctx: CommandContext, source: Environment, target: Environment, review: HandoffReview, detach = false) {
  if (source.platformBindings.domainHandoffRoute && target.platformBindings.domainHandoffIncoming && (!detach || source.platformBindings.domainHandoff)) return;
  saveBoth(ctx, source, target, { ...source.platformBindings, domainHandoffRoute: review, ...(detach && { domainHandoff: review }) },
    { ...target.platformBindings, domainHandoffIncoming: review });
}

export async function verifyHandoffDnsSource(ctx: CommandContext, params: Omit<Params, 'environmentName'>,
  source: Record<string, unknown>, actions: PlanAction[], descriptor: DnsPlanDescriptor) {
  const reviewed = handoffReviewSchema.parse(source.review);
  if (reviewed.sourceId !== descriptor.state.environmentId) return stop('The saved DNS plan has a different handoff source.');
  if (source.stage === 'direct') {
    const observed = await inspectDirectHandoff(ctx, { ...params, environmentName: reviewed.targetEnvironment }, reviewed, source.allowPendingCertificate === true);
    if (observed.mapping.sourceFingerprint !== source.mapping || source.googleHost !== observed.direct.host || !dnsStepFits(reviewed, observed.dns, 'direct', actions)
      || !verifyHandoffDnsPayload(ctx, descriptor, reviewed, { stage: 'direct', googleHost: observed.direct.host })) return stop('The Google endpoint or saved CNAME plan changed after review.');
    if (!observed.switched) await verifyWorker(reviewed.edge);
    const receipt = { hostname: reviewed.hostname, googleHost: observed.direct.host };
    const old = observed.target.platformBindings.directDomainSwitch;
    if (old && !isDeepStrictEqual(old, receipt)) return stop('The saved rollback endpoint changed. Preserve the original Worker.');
    if (!old && !ctx.repos.environments.replacePlatformBindingsIfUnchanged(observed.target, { ...observed.target.platformBindings, directDomainSwitch: receipt })) return stop('The forwarding owner changed since review.');
    return;
  }
  if (source.stage === 'restore-worker') {
    const target = ctx.repos.environments.findById(reviewed.targetId);
    if (!target) return stop('The retained forwarding owner is missing.');
    const observed = await inspectWorkerRestore(ctx, { ...params, environmentName: reviewed.targetEnvironment }, target);
    if (!isDeepStrictEqual(reviewed, observed.review) || source.googleHost !== observed.googleHost || !dnsStepFits(reviewed, observed.dns, 'restore-worker', actions)
      || !verifyHandoffDnsPayload(ctx, descriptor, reviewed, { stage: 'restore-worker', googleHost: observed.googleHost })) return stop('The saved Worker rollback changed after review.');
    return;
  }
  if (source.stage === 'release') {
    const current = await inspectRelease(ctx, { ...params, environmentName: reviewed.targetEnvironment });
    if (!isDeepStrictEqual(current.review, reviewed) || current.dns !== 'records' || !releaseDnsFits(reviewed, actions)) {
      return stop('The record of this forwarded address or its DNS entry changed since review. Run hv_plan again.');
    }
    return;
  }
  const observed = await inspect(ctx, { ...params, environmentName: reviewed.targetEnvironment });
  const dnsStage = dnsStageFor(observed);
  if (observed.status === 'owned' || !dnsStage || dnsStage.stage !== source.stage || !isDeepStrictEqual(observed.review, reviewed)
    || !dnsStepFits(reviewed, observed.dns, dnsStage.stage, actions)) return stop('The verified route, source attachment or DNS record identity changed since review.');
  if (!verifyHandoffDnsPayload(ctx, descriptor, reviewed, dnsStage)) return stop('The saved DNS artifact does not target the exact reviewed CNAME or verification records.');
  // The executor holds both environments and the zone. Preserve this destination before the first DNS change even if its reply is lost.
  rememberTransfer(ctx, observed.source, observed.target, reviewed);
}

async function inspectWorkerRestore(ctx: CommandContext, params: Params, target: Environment) {
  const review = handoffReviewSchema.parse(target.platformBindings.edgeDomain);
  const desired = params.spec.environments[target.name]?.edgeDomain;
  const saved = target.platformBindings.directDomainSwitch as { hostname?: string; googleHost?: string };
  if (!desired || target.id !== review.targetId || target.projectId !== params.project.id || saved?.hostname !== review.hostname
    || !saved.googleHost || desired.hostname !== review.hostname || desired.service !== review.targetService || desired.fromEnvironment !== review.sourceEnvironment) return stop('Restore the exact original Worker, service and hostname.');
  const identity = await observeEngineDomainIdentity(params.project, target, params.spec.environments[target.name]!, review.hostname, review.targetService);
  if ('unknown' in identity || !identity.latestRevisionReady || identity.target.origin !== review.edge.origin || identity.target.targetFingerprint !== review.edge.targetFingerprint
    || (await observeEngineTargetHealth(identity, params.spec.environments[target.name]!.services[review.targetService]!.healthCheckPath ?? '/')).state !== 'ready') return stop('The original Worker destination is unhealthy or has changed.');
  const { adapter } = await observeReleaseEdge(review.edge);
  if (!await adapter.verifyTrafficScript?.(review.edge)) return stop('The original forwarding script and route could not be verified. Keep the current DNS.');
  const dns = await observeEdgeDomainDns(ctx, params.project, target, review.hostname, true, undefined, 'direct');
  const forwarding = dns.traffic.proxied === true && dns.traffic.value === new URL(review.edge.origin).hostname;
  if (!isDeepStrictEqual(dns.zone, review.zone) || dns.connectionId !== review.dnsConnectionId || dns.traffic.id !== review.recordId
    || dns.traffic.address !== review.recordAddress || dns.verification.length || !forwarding && (dns.traffic.proxied !== false || dns.traffic.value !== saved.googleHost)) return stop('The retained traffic record differs from both reviewed destinations.');
  return { review, dns, forwarding, googleHost: saved.googleHost };
}

async function confirmWorkerRestore(params: Params, target: Environment, review: HandoffReview, modifiedAt?: string) {
  await verifyRoute(params, target, review.edge);
  const changed = Date.parse(modifiedAt ?? '');
  if (!Number.isFinite(changed) || Date.now() - changed < 300_000) return stop('Keep the Google mapping until the restored Worker has served for one DNS TTL (five minutes).');
}

async function runStep(ctx: CommandContext, params: Params, step: HandoffStep, review: HandoffReview) {
  if (step === 'resume-worker') {
    const target = ctx.repos.environments.findById(review.targetId);
    if (!target) return stop('The retained forwarding owner is missing.');
    const observed = await inspectWorkerRestore(ctx, params, target);
    if (!observed.forwarding || observed.dns.pending || !isDeepStrictEqual(review, observed.review)) return stop('The original proxied CNAME must be restored first.');
    await confirmWorkerRestore(params, target, review, observed.dns.traffic.modifiedAt);
    if (!ctx.repos.environments.replacePlatformBindingsIfUnchanged(target, { ...target.platformBindings, directDomainSwitch: undefined })) return stop('The forwarding owner changed since review.');
    return { success: true, message: 'The verified Worker is serving again. Its previous Google mapping can now be retired.' };
  }
  if (step === 'retire-forwarder') {
    const observed = await inspectDirectHandoff(ctx, params, review);
    if (!isDeepStrictEqual(observed.target.platformBindings.directDomain, review)) return stop('The recorded direct hostname changed.');
    await verifyPublicDirectRoute(observed);
    const connection = await resolveCloudflareEdgeTransportThroughRegistry(review.hostname);
    if ('error' in connection) return stop(connection.error);
    if (typeof connection.transport.deleteRetiredForwarder !== 'function') {
      return stop('The connected Cloudflare integration cannot delete the retired forwarding script.');
    }
    await connection.transport.deleteRetiredForwarder(review.edge);
    return { success: true, message: `Cloudflare confirmed removal of ${review.edge.scriptName}. Google serves ${review.hostname} directly.` };
  }
  if (step === 'withdraw') {
    const observed = await inspectDirectHandoff(ctx, params, review);
    await verifyPublicDirectRoute(observed);
    const { adapter } = await observeReleaseEdge(review.edge);
    if (!adapter.withdrawTrafficRoute) return stop('The current Cloudflare connection cannot withdraw the exact recorded route.');
    const receipt = await adapter.withdrawTrafficRoute(review.edge);
    if (!receipt.success || (await adapter.observeMaintenanceEdge(review.hostname)).state !== 'inactive') return stop('Cloudflare has not confirmed removal of the reviewed Worker route. Keep the receipt and plan again.');
    const { target } = observed;
    if (!ctx.repos.environments.replacePlatformBindingsIfUnchanged(target, { ...target.platformBindings, edgeDomain: undefined, directDomainSwitch: undefined, directDomain: review })) return stop('The hostname owner changed. Preserve the recorded route and plan again.');
    ctx.repos.environments.syncRepoBindingsForId(target.id);
    return { success: true, message: `${review.hostname} serves HTTPS directly from Google. Its DNS record remains managed.` };
  }
  if (step === 'release' || step === 'forget-direct') return runRelease(ctx, params, review, step === 'forget-direct');
  const observed = await inspect(ctx, params);
  if (!isDeepStrictEqual(review, observed.review)) return stop('The reviewed hostname, route or native ownership changed. Run hv_plan again.');
  if (observed.status === 'cancelling') {
    if (step !== 'cancel' || dnsStageFor(observed)) return stop('Finish restoring the original proxied CNAME before cancelling the transfer.');
    saveBoth(ctx, observed.source, observed.target, { ...observed.source.platformBindings, domainHandoffRoute: undefined },
      { ...observed.target.platformBindings, domainHandoffIncoming: undefined });
    return { success: true, message: `The transfer was cancelled. The Worker still forwards to ${review.targetEnvironment}. Plan the target infrastructure repair.` };
  }
  if (observed.status === 'owned' || observed.dns.pending || observed.dns.traffic.value !== new URL(review.edge.origin).hostname) {
    return stop('The verified in-place DNS update must finish before releasing or transferring ownership.');
  }
  const { source, target } = observed;
  if (step === 'detach' && observed.status === 'attached') {
    // Persist the exact approved target before the request. A lost response can then be recovered by fresh scoped absence.
    rememberTransfer(ctx, source, target, review, true);
    const receipt = await observed.adapter.detachCustomDomain({ projectId: review.providerProjectId, environmentId: review.providerEnvironmentId,
      serviceId: review.sourceServiceId, customDomainId: review.attachmentId, domain: review.hostname });
    if (!receipt.success || (await inspect(ctx, params)).status !== 'released') return stop('The source has not confirmed release of the exact attachment. The forwarding route and recovery receipt remain in place.');
    return { success: true, message: 'The exact source attachment is gone. The Worker points to the reviewed target. Plan again for DNS verification cleanup and ownership transfer.' };
  }
  if (step !== 'claim' || observed.status !== 'released' || observed.dns.verification.length) return stop('Confirm source absence and finish the reviewed verification-record cleanup before transferring ownership.');
  const sourceBindings = parseHostingBindings(source);
  const serviceBinding = sourceBindings.services![review.sourceService]!;
  const sourceNext = { ...source.platformBindings, domainDns: undefined, maintenance: undefined, dnsEngine: undefined, domainHandoff: undefined, domainHandoffRoute: undefined,
    services: { ...sourceBindings.services, [review.sourceService]: { ...serviceBinding, customDomains: serviceBinding.customDomains?.filter(name => name !== review.hostname) } },
    edgeDomainReleased: { hostname: review.hostname, targetId: target.id, sourceService: review.sourceService } };
  const targetNext = { ...target.platformBindings, domainHandoffIncoming: undefined, edgeDomain: review, 'dnsEngine_edge-domain': source.platformBindings.dnsEngine };
  saveBoth(ctx, source, target, sourceNext, targetNext);
  if ((await inspect(ctx, params)).status !== 'owned') return stop('The saved ownership needs DNS and route verification. Re-run the target handoff plan.');
  return { success: true, message: `${target.name} owns ${review.hostname}. Check target health with hv_status and repair the app as needed before reviewing source retirement.` };
}

export async function applyDomainHandoff(ctx: CommandContext, params: Params & { planId: string; confirmActions: string[] }) {
  const executor = new ConvergeExecutor();
  const loaded = executor.loadPlan(params.planId);
  if ('error' in loaded) return { success: false, error: loaded.error, receipts: [] };
  const review = handoffReviewSchema.parse(loaded.document.handoff);
  const action = loaded.document.actions[0]!;
  const step = action.metadata!.step as HandoffStep;
  if (loaded.run.projectId !== params.project.id || loaded.run.environmentId !== review.targetId || review.projectId !== params.project.id
    || !isDeepStrictEqual(action, actionFor(review, step))) return { success: false, error: 'The saved handoff action does not match its exact project, destination or reviewed effect.', receipts: [] };
  return executor.execute({ planRunId: params.planId, currentSpecRevision: params.specRevision, confirmActions: params.confirmActions,
    handler: async () => {
      try { return await runStep(ctx, params, step, review); }
      catch (error) { return { success: false, status: 'blocked', message: blocked(error).blocked[0]! }; }
    } });
}
