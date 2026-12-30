import type { Environment } from '../entities/environment.entity.js';
import { environmentDomains } from './infrastructure-engine-selection.js';
import type { EnvironmentSpec, ProjectSpec } from '../spec/spec.schema.js';
import { handoffReviewSchema } from '../plan/domain-handoff.js';
import { parseEnvironmentMaintenanceBinding } from './environment-maintenance.service.js';
import { parseHostingBindings } from '../ports/hosting.port.js';

export function forwardedDirectRoute(desired: EnvironmentSpec | undefined, environment: Environment | null) {
  const review = handoffReviewSchema.safeParse(environment?.platformBindings.edgeDomain ?? environment?.platformBindings.directDomain);
  if (!environment || !desired || desired.edgeDomain || !review.success) return;
  const frontend = desired.googleHttpsLoadBalancer;
  const paid = frontend?.hostname === review.data.hostname;
  const route = paid ? { domain: frontend.hostname, service: frontend.service, dns: frontend.dns }
    : environmentDomains(desired).find(item => item.domain === review.data.hostname);
  if (!route) return;
  const { data } = review;
  if (data.projectId !== environment.projectId || data.targetId !== environment.id || data.targetEnvironment !== environment.name
    || data.edge.hostname !== data.hostname || desired.hosting.provider !== 'cloudrun' || route.service !== data.targetService
    || (paid && desired.services[frontend.service]?.public === false)
    || route.dns?.provider !== 'cloudflare' || route.dns.zone.id !== data.zone.zoneId || route.dns.zone.accountId !== data.zone.scope.accountId
    || route.dns.zone.name !== data.zone.zoneName || desired.domainProxy || route.dns.policy?.proxy === 'on'
    || route.dns.policy?.tls === 'disabled' || route.dns.policy?.exposure === 'private') {
    return { blocked: 'Direct HTTPS must use the recorded Cloudflare zone, DNS-only routing and the same public Cloud Run service.' } as const;
  }
  return { review: data, route, loadBalancer: paid } as const;
}

export interface DomainHandoffBlockerOptions {
  teardown?: boolean;
  /** Allow read-only/import-only source domain adoption when only target edgeDomain spec intent exists and no handoff bindings are recorded. */
  allowSourceAdoptionBeforeTransfer?: boolean;
  projectEnvironments?: Environment[];
}

export function domainHandoffBlocker(
  spec: ProjectSpec,
  name: string,
  environment: Environment | null,
  teardownOrOptions: boolean | DomainHandoffBlockerOptions = false
): string | undefined {
  const teardown = typeof teardownOrOptions === 'boolean' ? teardownOrOptions : Boolean(teardownOrOptions.teardown);
  const allowSourceAdoptionBeforeTransfer = typeof teardownOrOptions === 'object'
    && teardownOrOptions.allowSourceAdoptionBeforeTransfer === true
    && Boolean(environment)
    && !(teardownOrOptions.projectEnvironments ?? []).some((candidate) => [
      candidate.platformBindings.domainHandoffIncoming,
      candidate.platformBindings.edgeDomain,
      candidate.platformBindings.directDomain,
    ].some((saved) => {
      if (saved === undefined) return false;
      const parsed = handoffReviewSchema.safeParse(saved);
      return !parsed.success || parsed.data.sourceId === environment!.id;
    }));
  const desired = spec.environments[name];
  const bindings = environment?.platformBindings;
  if (bindings?.directDomain) {
    const direct = forwardedDirectRoute(desired, environment);
    if (!direct || 'blocked' in direct) return 'A DNS record still serves the transferred hostname directly from Google. Review hv_plan scope="domain-handoff" before releasing it or changing its target.';
    if (teardown) return 'Remove the transferred Google hostname from the spec and review hv_plan scope="domain-handoff" before teardown.';
  }
  if (bindings?.edgeDomain) {
    const owned = handoffReviewSchema.safeParse(bindings.edgeDomain);
    const readable = owned.success && owned.data.targetId === environment?.id && owned.data.projectId === environment.projectId;
    const stop = 'review and apply hv_plan scope="domain-handoff" for this environment, repeating it until forwarding has stopped';
    // Removing edgeDomain from the spec is how the owner asks to stop forwarding. Only that plan may run until it is done.
    const direct = forwardedDirectRoute(desired, environment);
    if (bindings.directDomainSwitch && desired?.edgeDomain) return 'Restore the recorded Worker with hv_plan scope="domain-handoff" before retiring its previous Google route.';
    if (direct) {
      if ('blocked' in direct) return direct.blocked;
      if (teardown) return 'This environment owns a public hostname being moved to Cloud Run. Keep its working route during the transfer.';
      return;
    }
    if (readable && !desired?.edgeDomain) {
      return `This environment still forwards ${owned.data.hostname} through a Cloudflare Worker, and edgeDomain is no longer in its spec. To stop forwarding, ${stop}. Other changes wait until then. To keep forwarding, put edgeDomain back.`;
    }
    if (!readable) return 'This environment owns a live Cloudflare hostname, but its saved record cannot be read. Keep the environment and its DNS as they are.';
    if (desired?.edgeDomain?.hostname !== owned.data.hostname || desired.edgeDomain.service !== owned.data.targetService
      || desired.edgeDomain.fromEnvironment !== owned.data.sourceEnvironment) {
      return `This environment owns a live Cloudflare hostname. Keep its exact target and DNS ownership while it serves traffic. To stop forwarding instead, remove edgeDomain from this environment with hv_spec, then ${stop}.`;
    }
    if (teardown) {
      return `This environment forwards ${owned.data.hostname} through a Cloudflare Worker it owns. Before tearing it down, remove edgeDomain from this environment with hv_spec, then ${stop}.`;
    }
  } else if (desired?.edgeDomain || bindings?.domainHandoffIncoming) {
    return 'Review the hostname transfer on this target with hv_plan scope="domain-handoff". To cancel before requesting source release, remove the target edgeDomain and review the cancellation there.';
  }
  if (teardown && desired?.hosting.provider === 'cloudrun'
    && Object.values(spec.environments).some(source => source.domainTarget?.environment === name)) {
    return 'A source environment still names this target for public traffic. Move traffic and verify the change before tearing down the target.';
  }
  if (bindings?.edgeDomainReleased) {
    if (desired?.domain === (bindings.edgeDomainReleased as { hostname?: string }).hostname || desired?.domainTarget || desired?.maintenance?.enabled) {
      return 'The target now owns this hostname. Remove the old source domain, DNS, domainTarget and application maintenance intent before planning source retirement.';
    }
  } else if (
    bindings?.domainHandoff
    || bindings?.domainHandoffRoute
    || (!allowSourceAdoptionBeforeTransfer && Object.values(spec.environments).some(candidate => candidate.edgeDomain?.fromEnvironment === name))
  ) {
    return 'A hostname transfer is in progress. Keep the source paused and run hv_plan scope="domain-handoff" on the target before changing or retiring either environment.';
  }
}

/** hv_destroy deletes local records for the whole project, one environment, or one logical service across environments. */
export function domainHandoffDeletionOwners(environments: Environment[], spec: ProjectSpec | undefined, selected: { environment?: string; service?: string }): string[] {
  const owners = new Set<string>();
  const add = (name: string, service?: string) => {
    if ((!selected.environment || selected.environment === name) && (!selected.service || !service || selected.service === service)) owners.add(name);
  };
  for (const environment of environments) {
    const bindings = environment.platformBindings;
    if (bindings.edgeDomainReleased) continue;
    for (const [saved, target] of [[bindings.directDomain, true], [bindings.edgeDomain, true], [bindings.domainHandoffIncoming, true],
      [bindings.domainHandoffRoute, false], [bindings.domainHandoff, false]] as const) {
      if (saved === undefined) continue;
      const review = handoffReviewSchema.safeParse(saved);
      add(environment.name, review.success ? (target ? review.data.targetService : review.data.sourceService) : undefined);
    }
    const maintenance = parseEnvironmentMaintenanceBinding(environment);
    if (maintenance?.edge?.origin || maintenance?.pendingEdge?.origin) {
      add(environment.name, parseHostingBindings(environment).domainDns?.serviceName);
      const target = spec?.environments[environment.name]?.domainTarget;
      if (target && environments.some(other => other.name === target.environment)) add(target.environment, target.service);
    }
  }
  return [...owners].sort();
}
