import { migrationInboundHandoff, type MigrationInboundHandoff } from './migration-inbound-email.js';
import { isDeepStrictEqual } from 'node:util';
import { createCommandContext } from './context.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import type { PlanAction } from '../domain/plan/plan.types.js';
import { parseEnvironmentMaintenanceBinding, type EnvironmentMaintenanceBinding } from '../domain/services/environment-maintenance.service.js';
import { canonicalJsonSha256 } from '../lib/canonical-json.js';
import type { EngineBinding } from './infrastructure-engine.js';
import type { Project } from '../domain/entities/project.entity.js';
import { PlanService } from '../domain/plan/plan.service.js';
import { parseServiceVolumeBindings } from '../domain/services/service-volume.service.js';
import { commonEngineProblems, isEngineManaged } from '../domain/services/infrastructure-engine-selection.js';
import { MAINTENANCE_OPERATIONS } from '../domain/services/maintenance-plan.service.js';
import { dnsHostnameSchema } from '../domain/spec/dns.schema.js';
import { environmentSpecSchema, type EnvironmentSpec, type ProjectSpec } from '../domain/spec/spec.schema.js';
import { parseHostingBindings } from '../domain/ports/hosting.port.js';
import { verifyAdoptedHostingTraffic } from './dns-hosting.js';
import { importedTrafficClaim } from './dns-engine.js';
import { resolveCloudflareEdgeTransportThroughRegistry } from '../domain/registry/cloudflare-integration.registry.js';

interface CutoverReadiness {
  domain?: string;
  problems: string[];
  alreadyForwarding: boolean;
  pauseFingerprint?: string;
  inbound?: MigrationInboundHandoff;
}

export interface FinalCopyReceipt {
  sourceEnvironmentId: string;
  targetEnvironmentId: string;
  domain: string;
  targetService: string;
  pauseFingerprint: string;
  copyAttemptId: string;
  copiedAt: string;
  dataFingerprint: string;
  /** Receipts from earlier versions were written only after a successful release. */
  continuation?: { next: 'release' | 'route'; resources: string };
  /** Older receipts included a separate approval for backup coverage. */
  backupReviewId?: string;
}

export function finalCopyReceipt(source: Environment, target: Environment, domain: string, targetService: string,
  pauseFingerprint: string | undefined, migration = (target.platformBindings.engine as EngineBinding | undefined)?.migration): FinalCopyReceipt | undefined {
  if (!pauseFingerprint || migration?.from !== source.name || migration.copyAttempt?.status !== 'complete' || !migration.copiedAt) return undefined;
  return { sourceEnvironmentId: source.id, targetEnvironmentId: target.id, domain, targetService, pauseFingerprint,
    copyAttemptId: migration.copyAttempt.id, copiedAt: migration.copiedAt,
    dataFingerprint: canonicalJsonSha256({ database: migration.database, storage: migration.storage ?? [] }) };
}

export function currentCutoverCopy(source: Environment, target: Environment, domain: string, web: string, pauseFingerprint?: string) {
  const saved = (target.platformBindings.engine as EngineBinding | undefined)?.migration?.finalCopy;
  if (!saved) return;
  const { backupReviewId: _legacyApproval, continuation, ...copy } = saved;
  if (continuation !== undefined && (!continuation?.resources || !['release', 'route'].includes(continuation.next))) return;
  return isDeepStrictEqual(copy, finalCopyReceipt(source, target, domain, web, pauseFingerprint)) ? saved : undefined;
}

/** Routing and retirement require the release as well as the copy. */
export function verifiedFinalCopy(...args: Parameters<typeof currentCutoverCopy>) {
  const copy = currentCutoverCopy(...args);
  return copy?.continuation?.next === 'release' ? undefined : copy;
}

function recordedPauseFingerprint(source: Environment, domain: string, binding: EnvironmentMaintenanceBinding | undefined) {
  if (binding?.mode !== 'application' || binding.state !== 'active' || !binding.updatedAt
    || !binding.edge || binding.edge.hostname !== domain || binding.edge.origin || binding.pendingEdge) return undefined;
  return canonicalJsonSha256({ source: source.id, updatedAt: binding.updatedAt, edge: binding.edge, workloads: binding.workloads ?? {} });
}

function observedPause(source: Environment, spec: EnvironmentSpec, domain: string, actions: PlanAction[]): string | undefined {
  const binding = parseEnvironmentMaintenanceBinding(source);
  const fingerprint = recordedPauseFingerprint(source, domain, binding);
  if (!binding || !fingerprint) return undefined;
  const paused = actions.filter(action => action.verified && action.type === 'noop' && action.resource.kind === 'maintenance');
  if (!paused.some(action => action.id === `maintenance:${source.name}:edge`
    && action.metadata?.operation === MAINTENANCE_OPERATIONS.edgeEnable && action.metadata.hostname === domain)) return undefined;
  for (const [name, service] of Object.entries(spec.services)) {
    const snapshot = binding.workloads?.[name];
    if (!snapshot || snapshot.workloadKind !== service.workloadKind || !paused.some(action =>
      action.id === `maintenance:${source.name}:workload:${name}` && action.metadata?.operation === MAINTENANCE_OPERATIONS.workloadSuspend
      && action.metadata.serviceId === snapshot.serviceId && action.metadata.workloadKind === service.workloadKind)) return undefined;
  }
  return fingerprint;
}

export async function migrationCutoverReadiness(project: Project, environment: Environment, source: EnvironmentSpec,
  destination: Environment, target: EnvironmentSpec, web: string | undefined): Promise<CutoverReadiness> {
  const from = environment.name;
  const to = destination.name;
  const problems: string[] = [];
  const volumes = parseServiceVolumeBindings(environment);
  if (!volumes) {
    problems.push(`Could not verify which service volumes are mounted on ${from}.`);
  } else {
    const mountedServices = new Set(Object.keys(volumes));
    for (const [name, service] of Object.entries(source.services)) {
      if (service.volume) mountedServices.add(name);
    }
    if (mountedServices.size) {
      problems.push(`The guided copy cannot move service volumes (${[...mountedServices].join(', ')}). Move their data before switching traffic.`);
    }
  }
  const targetPromotion = target.deploy?.promoteFrom;
  if (targetPromotion && isEngineManaged(target)) {
    const defaults = environmentSpecSchema.parse({ hosting: target.hosting });
    if (commonEngineProblems({ ...defaults, deploy: target.deploy }).length) {
      problems.push(`The engine for ${to} cannot enforce its configured promotion of a verified release from ${targetPromotion}.`);
    }
  }
  const hostname = dnsHostnameSchema.safeParse(source.domain);
  if (!hostname.success) {
    problems.unshift(`${from} needs its existing public hostname declared as a complete custom domain before cutover.`);
    return { problems, alreadyForwarding: false };
  }
  const domain = hostname.data;
  if (!web) problems.push(`${to} needs one public web service to receive ${domain}.`);
  if (web && !environmentSpecSchema.safeParse({ ...source, domainTarget: { environment: to, service: web },
    maintenance: { enabled: true, mode: 'application', page: 'off' } }).success) {
    problems.push(`The existing domain ${domain} needs the Cloudflare-proxied routing configuration required by application maintenance.`);
  }
  const routingRequested = source.maintenance?.page === 'off' && source.domainTarget?.environment === to;
  // An unapplied routing request resembles a completed cutover in the spec. Even
  // when protection is missing, observe the route before giving recovery advice.
  if (problems.length && !routingRequested) return { domain, problems, alreadyForwarding: false };
  const plan = await new PlanService().plan(project, from, { scope: 'full' });
  if ('error' in plan) {
    problems.push(`The source plan could not verify traffic for ${domain}. ${plan.error}`);
    return { domain, problems, alreadyForwarding: false };
  }
  const inbound = await migrationInboundHandoff(project, environment, source, destination, target, domain, web);
  if (inbound?.state === 'blocked') problems.push(inbound.problem);
  const verified = plan.actions.filter(action => action.verified && dnsHostnameSchema.safeParse(action.resource.name).data === domain);
  const route = verified.find(action => action.id === `maintenance:${from}:traffic`
    && action.metadata?.operation === MAINTENANCE_OPERATIONS.edgeRoute
    && action.metadata.targetEnvironment === to && action.metadata.targetService === web);
  const alreadyForwarding = routingRequested && route?.type === 'noop';
  if (alreadyForwarding && !plan.actions.some(action => action.id === `maintenance:${from}:verify`
    && action.verified && action.type === 'noop' && action.metadata?.operation === MAINTENANCE_OPERATIONS.verifyEnter)) {
    problems.push(`The complete source maintenance boundary for ${from} still needs verification.`);
  }
  let domainReady = verified.some(action => action.resource.kind === 'domain'
    && action.resource.provider === source.hosting.provider && action.type === 'noop');
  let domainProblem = `The full source plan must verify the existing domain ${domain} before cutover.`;
  // A CI publication plan omits domain actions. Its full hosting observation can
  // still verify an already adopted live route before requesting a source pause.
  if (!source.maintenance?.enabled && !routingRequested) {
    try {
      const receipt = parseHostingBindings(environment).domainDns?.trafficOnlyDomainId;
      const imported = importedTrafficClaim(environment, domain);
      if (imported && imported !== receipt) {
        domainReady = false;
        domainProblem = `Finish recording the source DNS ownership for ${domain} with hv_plan scope="domain-adoption" before cutover.`;
      } else if (receipt) {
        domainReady = (domainReady || plan.scope === 'managed-ci-publication')
          && await verifyAdoptedHostingTraffic(createCommandContext(), project, environment, source, plan.observed, plan.specRevision);
      }
    } catch {
      domainReady = false;
      domainProblem = `The saved DNS ownership for ${domain} could not be verified before cutover.`;
    }
  }
  // While entering or resuming application maintenance the full planner replaces
  // its ordinary domain action with the scoped, provider-observed edge action.
  const edgeReady = source.maintenance?.enabled && source.maintenance.mode === 'application' && verified.some(action =>
    action.id === `maintenance:${from}:edge` && action.metadata?.operation === MAINTENANCE_OPERATIONS.edgeEnable
    && dnsHostnameSchema.safeParse(action.metadata.hostname).data === domain);
  if (!alreadyForwarding && !edgeReady && !domainReady) problems.push(domainProblem);
  if (!alreadyForwarding && !edgeReady && !routingRequested) {
    const cloudflare = await resolveCloudflareEdgeTransportThroughRegistry(domain);
    if ('error' in cloudflare) {
      // Missing connections are enforced by plan preflight; plugin absence, unreadable
      // credentials, or other resolver failures must block cutover directly.
      if (cloudflare.pluginMissing || !cloudflare.connectionMissing) {
        problems.push(cloudflare.error);
      }
    } else if (typeof cloudflare.transport.checkMaintenanceEdgePrerequisites !== 'function') {
      problems.push(`The active Cloudflare integration cannot verify Worker permissions, DNS proxy posture, and SSL/TLS readiness for ${domain}.`);
    } else {
      const edgeCheck = await cloudflare.transport.checkMaintenanceEdgePrerequisites(domain, cloudflare.scope ?? undefined);
      if (!edgeCheck.ready) problems.push(edgeCheck.reason);
    }
  }
  if (routingRequested && !route) problems.push(`The source plan could not verify the requested traffic route from ${domain} to ${to}.`);
  return { domain, problems, alreadyForwarding, inbound, pauseFingerprint: observedPause(environment, source, domain, plan.actions) };
}

export const targetWriteRecovery = 'Preserve writes accepted on the target when recovering service. The retained source contains the earlier copy.';

export function forwardedCutover(observed: CutoverReadiness, destination: Environment, justMoved = false) {
  if (!observed.domain || !observed.alreadyForwarding) return undefined;
  const message = [
    `${observed.domain} ${justMoved ? 'now' : 'already'} forwards to ${destination.name}.`, ...observed.problems, observed.inbound && observed.inbound.state !== 'blocked' ? observed.inbound.verify : undefined, targetWriteRecovery,
  ].filter(Boolean).join(' ');
  if (observed.inbound?.state === 'blocked') return { status: 'blocked' as const, message };
  return { status: 'cut_over' as const, domain: observed.domain, target: destination.name, message };
}

export function reviewCutover(from: string, to: string, domain: string, web: string, inbound: MigrationInboundHandoff | undefined, copySteps?: string[]) {
  return { status: 'needs_cutover_approval' as const, domain,
    steps: [...(inbound?.state === 'target' ? [inbound.verify] : []), ...(copySteps ?? []),
      `Send ${domain} to ${to} (${web}). ${from} stays paused with its data. ${targetWriteRecovery}`, ...(inbound?.state === 'public' ? [inbound.verify] : [])],
    message: copySteps ? `${domain} is unavailable from the pause until the traffic move, including time for the final copy, verification, and any outstanding approvals.`
      : `${from} is paused. Its final copy has been verified. Review moving traffic to ${to}.` };
}

/** Observe a possible live route before offering a refresh, preparing the
 * target, or interpreting a missing, interrupted, or pre-cutover copy receipt. */
export function protectForwardingTarget(project: Project, spec: ProjectSpec, source: Environment, destination: Environment | null,
  to: string, options: { cutover?: boolean }) {
  const blocked = (message: string) => ({ status: 'blocked' as const, message: message + ' ' + targetWriteRecovery });
  const from = source.name;
  const targetBindings = destination?.platformBindings;
  if (spec.environments[to]?.edgeDomain || targetBindings?.edgeDomain || targetBindings?.domainHandoffIncoming
    || targetBindings?.['dnsEngine_edge-domain']) {
    const message = `${to} has a live hostname or a hostname transfer in progress. Review its domain-handoff plan to verify the public route.`;
    const origin = spec.environments[from]!;
    const target = spec.environments[to];
    const domain = origin.domain ?? target?.edgeDomain?.hostname;
    if (options.cutover && destination && target && domain) {
      return migrationInboundHandoff(project, source, origin, destination, target, domain, target.edgeDomain?.service)
        .then(mail => blocked([message, mail?.state === 'blocked' ? mail.problem : mail?.verify].filter(Boolean).join(' ')));
    }
    return blocked(message);
  }
  const other = Object.entries(spec.environments).find(([name, environment]) => name !== from && environment.domainTarget?.environment === to);
  if (other) return blocked(`${other[0]} has a traffic route configured to ${to}. Verify that live route before operating on the target.`);
  const origin = spec.environments[from]!;
  const declared = origin.domainTarget?.environment === to;
  const migration = (destination?.platformBindings.engine as EngineBinding | undefined)?.migration;
  const edge = parseEnvironmentMaintenanceBinding(source);
  // A removed desired route can still be active or need reconciliation on
  // the provider. A genuinely new environment can still be rehearsed.
  const unresolvedRoute = destination && (!origin.domainTarget || migration?.from === from) && (edge?.edge?.origin || edge?.pendingEdge?.origin);
  if (!declared && !unresolvedRoute) return undefined;
  const target = spec.environments[to];
  if (!declared || !destination || !target || !options.cutover) {
    return blocked(`Traffic from ${from} may already reach ${to}. Inspect the current route before using this target for another copy.`);
  }
  const web = origin.domainTarget!.service;
  return migrationCutoverReadiness(project, source, origin, destination, target, web).then(inspected => {
    const forwarded = forwardedCutover(inspected, destination);
    if (forwarded) return forwarded;
    if (inspected.problems.length) return blocked(inspected.problems.join(' '));
    if (!inspected.domain || !verifiedFinalCopy(source, destination, inspected.domain, web, inspected.pauseFingerprint)) {
      if (!inspected.pauseFingerprint && inspected.domain && migration?.finalCopy
        && verifiedFinalCopy(source, destination, inspected.domain, web, recordedPauseFingerprint(source, inspected.domain, edge))) {
        return blocked(`Hypervibe recorded the final copy. It could not verify that ${from} is still paused. Keep ${from} paused. When the source provider can report its current state, retry hv_migrate with cutover=true.`);
      }
      return blocked(`Traffic to ${to} needs a verified final copy made during the current source pause. Keep the source paused and reconcile the current route.`);
    }
  });
}
