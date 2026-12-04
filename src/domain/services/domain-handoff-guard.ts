import type { Environment } from '../entities/environment.entity.js';
import type { ProjectSpec } from '../spec/spec.schema.js';
import { handoffReviewSchema } from '../plan/domain-handoff.js';
import { parseEnvironmentMaintenanceBinding } from './environment-maintenance.service.js';
import { parseHostingBindings } from '../ports/hosting.port.js';

const releasedSource = handoffReviewSchema.pick({ hostname: true, targetId: true, sourceService: true });

export function domainHandoffBlocker(spec: ProjectSpec, name: string, environment: Environment | null,
  { teardown, backupProgram }: { teardown?: boolean; backupProgram?: boolean } = {}): string | undefined {
  const desired = spec.environments[name];
  const bindings = environment?.platformBindings;
  if (bindings?.edgeDomain) {
    const owned = handoffReviewSchema.safeParse(bindings.edgeDomain);
    const readable = owned.success && owned.data.targetId === environment?.id && owned.data.projectId === environment.projectId;
    const stop = 'review and apply hv_plan scope="domain-handoff" for this environment, repeating it until forwarding has stopped';
    // Removing edgeDomain from the spec is how the owner asks to stop forwarding. Only that plan may run until it is done.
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
    // After release, removing a disabled source backup program changes only its reviewed GitHub files.
    if (backupProgram && !teardown && desired?.backups?.mode === 'disabled') {
      const release = releasedSource.safeParse(bindings.edgeDomainReleased);
      if (!release.success || release.data.targetId === environment?.id || desired.domain && desired.domain !== release.data.hostname
        || bindings.domainHandoff !== undefined || bindings.domainHandoffRoute !== undefined) {
        return 'The source hostname release is incomplete or conflicts with the recorded transfer. Review the target hostname handoff before retiring its backup schedule.';
      }
      return;
    }
    if (desired?.domain === (bindings.edgeDomainReleased as { hostname?: string }).hostname || desired?.domainTarget || desired?.maintenance?.enabled) {
      return 'The target now owns this hostname. Remove the old source domain, DNS, domainTarget and application maintenance intent before planning source retirement.';
    }
  } else if (bindings?.domainHandoff || bindings?.domainHandoffRoute || Object.values(spec.environments).some(candidate => candidate.edgeDomain?.fromEnvironment === name)) {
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
    for (const [saved, target] of [[bindings.edgeDomain, true], [bindings.domainHandoffIncoming, true],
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
