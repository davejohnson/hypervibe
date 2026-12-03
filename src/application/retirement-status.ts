import type { CommandContext } from './context.js';
import type { Project } from '../domain/entities/project.entity.js';
import { providerIdSchema, type ProjectSpec } from '../domain/spec/spec.schema.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import { parseHostingBindings } from '../domain/ports/hosting.port.js';
import { supportsWorkloadMaintenance } from '../domain/ports/maintenance.port.js';
import { handoffReviewSchema } from '../domain/plan/domain-handoff.js';
import { parseEnvironmentMaintenanceBinding } from '../domain/services/environment-maintenance.service.js';
import { publicEdgeStatus, verifyRoute } from './domain-handoff.js';
import { verifiedFinalCopy } from './migration-cutover-readiness.js';
import { configuredWebhookDestinations } from '../domain/services/webhook-readiness.service.js';
import { parseStorageBindings } from '../domain/services/storage-plan.service.js';
import { gcpDatabaseLocation } from './gcp-database-location.js';
import type { EngineBinding } from './infrastructure-engine.js';

function hostname(url: string | undefined) {
  try { return url ? new URL(url).hostname : undefined; } catch { return undefined; }
}

/** Everything else in the project that still points at the source being retired. */
export function sourceDependants(spec: ProjectSpec, from: string): string[] {
  const found: string[] = [];
  for (const [name, env] of Object.entries(spec.environments)) {
    if (name === from) continue;
    if (env.deploy?.promoteFrom === from || env.domainTarget?.environment === from) found.push(`${name} still uses ${from} for releases or traffic.`);
    if (env.dataMigration?.fromEnvironment === from) found.push(`${name} still copies its data from ${from}.`);
    if (env.ios?.release?.promoteFrom === from) found.push(`${name} still promotes its iOS build from ${from}.`);
  }
  if ([spec.github, spec.devops, spec.collaboration].some(settings => settings?.canonicalEnvironment === from)) {
    found.push(`Project-level repository settings are still planned through ${from}.`);
  }
  return found;
}

/** This assessment never creates a migration target, plan, lock or receipt. */
export async function retirementStatus(ctx: CommandContext, project: Project, from: string, to: string) {
  const saved = new SpecStore().getForInspection(project);
  const old = saved?.spec.environments[from];
  const next = saved?.spec.environments[to];
  const source = ctx.repos.environments.findByProjectAndName(project.id, from);
  const target = ctx.repos.environments.findByProjectAndName(project.id, to);
  if (!saved || !old || !next || !source || !target || from === to
    || old.hosting.provider !== 'railway' || next.hosting.provider !== 'cloudrun') {
    throw new Error('Select an existing Railway source and Google Cloud destination in this project.');
  }

  const bindings = parseHostingBindings(source);
  const handoff = handoffReviewSchema.safeParse(target.platformBindings.edgeDomain);
  const released = source.platformBindings.edgeDomainReleased as { hostname?: string; targetId?: string } | undefined;
  const scope = { project, spec: saved.spec, specRevision: saved.revision, environmentName: to };
  const edge = await publicEdgeStatus(ctx, scope);
  const targetOwns = handoff.success && handoff.data.sourceId === source.id && handoff.data.sourceEnvironment === from
    && released?.targetId === target.id && released.hostname === handoff.data.hostname && (edge?.state === 'serving' || edge?.state === 'unverified' && edge.owner === 'target');
  const sourceOwns = !targetOwns && Boolean(bindings.domainDns?.providerDomainId && bindings.domainDns.name);
  const domain = targetOwns ? handoff.data.hostname : bindings.domainDns?.name ?? old.domain;
  const recorded = parseEnvironmentMaintenanceBinding(source)?.edge;
  let serving = targetOwns && edge?.state === 'serving' ? to : undefined;
  if (sourceOwns && old.domainTarget?.environment === to && domain && recorded?.hostname === domain && recorded.origin && recorded.targetFingerprint) {
    serving = await verifyRoute(scope, target, { ...recorded, origin: recorded.origin, targetFingerprint: recorded.targetFingerprint },
      { hostname: domain, service: old.domainTarget.service, fromEnvironment: from }).then(() => to, () => undefined);
  }
  const routing = { hostname: domain, owner: targetOwns ? 'target' : sourceOwns ? 'source' : 'unknown',
    serving, declaredForwardTo: old.domainTarget?.environment };

  const blockers: string[] = [];
  const unknown: string[] = [];
  if (sourceOwns) blockers.push('The source still owns the hostname. Complete the domain handoff.');
  else if (targetOwns && !serving) unknown.push('The target owns this hostname. Verify application health before retiring the source.');
  else if (!targetOwns) unknown.push('Verify the exact source release, target route, DNS and public response.');
  const connection = await ctx.adapterFactory.getProviderAdapter('railway', project, undefined, { environment: source, hosting: old.hosting });
  const adapter = connection.success && connection.adapter?.name === 'railway' ? connection.adapter : undefined;
  const inventory = await adapter?.observe?.(source).catch(() => undefined);
  const scoped = bindings.projectId && bindings.environmentId && inventory?.projectExists && inventory.provider === 'railway'
    && inventory.projectId === bindings.projectId && inventory.environmentId === bindings.environmentId
    && inventory.completeness?.project === 'complete' && inventory.completeness.environment === 'complete' ? inventory : undefined;
  if (scoped?.completeness?.services !== 'complete' || scoped.partial) unknown.push('Refresh the complete Railway workload inventory.');

  const workloads = await Promise.all(Object.entries(old.services).map(async ([name, service]) => {
    const id = bindings.services?.[name]?.serviceId;
    const matched = id && scoped?.services.find(item => item.externalId === id);
    const live = matched && adapter && supportsWorkloadMaintenance(adapter)
      ? await adapter.observeMaintenanceWorkload(source, id, service.workloadKind).catch(() => undefined) : undefined;
    const exact = live && live.serviceId === id && live.environmentId === bindings.environmentId && live.workloadKind === service.workloadKind ? live : undefined;
    let state: string = exact?.state ?? 'unknown';
    if (exact?.cronSchedule) state = 'scheduled';
    else if (exact?.activeDeploymentCount) state = 'running';
    return { name, kind: service.workloadKind, state };
  }));
  for (const workload of workloads) {
    if (workload.state === 'unknown') unknown.push(`Verify the source workload ${workload.name}.`);
    else if (workload.state !== 'suspended') blockers.push(`The source workload ${workload.name} is ${workload.state}.`);
  }
  for (const service of scoped?.services ?? []) {
    if (!Object.keys(old.services).some(name => bindings.services?.[name]?.serviceId === service.externalId)) {
      unknown.push(`Identify the consumers of the additional source service ${service.name}.`);
    }
    if (service.customDomains?.length) blockers.push(`The source service ${service.name} still has a custom hostname attached.`);
  }

  const sourceHosts = new Set((scoped?.services ?? []).flatMap(s => [hostname(s.url), ...(s.customDomains ?? [])]).filter(Boolean));
  const callbacks = [source, target].flatMap(env => {
    const spec = saved.spec.environments[env.name]!;
    const hooks = configuredWebhookDestinations({ environmentSpec: spec, environment: env, observed: env.id === source.id ? scoped ?? null : null });
    return hooks.map(hook => {
      const host = hook.hostname;
      const route = host && targetOwns && (host === domain || host === hostname(edge.nativeOrigin)) ? 'target'
        : host && sourceHosts.has(host) ? 'source' : 'unverified';
      return { environment: env.name, name: hook.name, provider: hook.provider, configuredRoute: route };
    });
  });
  for (const callback of callbacks) {
    if (callback.configuredRoute === 'source') blockers.push(`The ${callback.environment} callback ${callback.name} still points to the source.`);
    else if (callback.configuredRoute === 'unverified') unknown.push(`Verify the destination of the ${callback.environment} callback ${callback.name} with its sender.`);
  }
  const engine = target.platformBindings.engine as EngineBinding | undefined;
  const migration = engine?.migration;
  const copy = domain && migration?.finalCopy && handoff.success && migration.finalCopy.targetService === handoff.data.targetService
    ? verifiedFinalCopy(source, target, domain, handoff.data.targetService, migration.finalCopy.pauseFingerprint) : undefined;
  const buckets = Object.keys(old.storage ?? {}).filter(name => old.storage?.[name]?.purpose !== 'backup');
  const storedBuckets = parseStorageBindings(source);
  const archiveBuckets = [...new Set([...Object.keys(old.storage ?? {}), ...Object.keys(storedBuckets)])].flatMap(name => {
    const declared = old.storage?.[name];
    const recorded = storedBuckets[name];
    if (declared?.purpose !== 'backup' && recorded?.purpose !== 'backup') return [];
    return [{ name, ...(declared?.purpose === 'backup' && { declaredProvider: declared.provider }),
      ...(recorded?.purpose === 'backup' && { recordedProvider: providerIdSchema.safeParse(recorded.provider).data ?? 'unknown' }) }];
  });
  if (old.database && (!copy || !migration?.database?.match) || buckets.some(name => !copy || !migration?.storage?.some(item => item.name === name && item.match))) {
    unknown.push('Verify the final copy of each source database and application bucket.');
  }
  blockers.push(...sourceDependants(saved.spec, from));
  const declaredTargets = Object.entries(next.services).map(([service, settings]) => ({ service,
    databaseAliases: Object.keys(settings.databaseEnvAliases ?? {}),
    buckets: Object.entries(next.storage ?? {}).filter(([, bucket]) => bucket.injectInto.includes(service)).map(([name]) => name) }));
  const retained = [...Object.keys(old.storage ?? {}), ...(old.database ? ['PostgreSQL'] : []), ...(old.cache ? ['cache'] : [])];
  return { from, to, decision: blockers.length ? 'keep_source' : unknown.length ? 'unverified' : 'review_external_dependencies',
    routing, workloads, callbacks, blockers, unknown, data: { declaredTargets, finalCopyAt: copy?.copiedAt ?? null,
      ...(archiveBuckets.length > 0 && { sourceBackupArchives: { environment: from, buckets: archiveBuckets,
        retention: 'The guided copy skips backup history. Disabling the source backup schedule stops future scheduled copies and keeps existing archives.',
        verification: 'This report does not verify whether these buckets exist, what they contain or whether a backup can be restored. Confirm how you will access any history you need after retiring the source.' } }),
      targetDatabase: gcpDatabaseLocation(typeof target.platformBindings.projectId === 'string' ? target.platformBindings.projectId : '', engine), targetBuckets: engine?.storage ?? [], currentWriters: 'unverified' },
    remainingCosts: { amount: null, declaredSourceResources: retained, sourceServices: scoped?.services.map(s => s.name),
      guidance: 'Check Railway billing for retained services, volumes, buckets and shared resources before shutdown.' },
    ownerChecks: ['Confirm current writes and uploads use the target, including clients outside this project.',
      'Confirm queues and in-flight jobs have drained and known callback senders use the destination.',
      'Check for shared consumers and retained charges before separately approving removal.'] };
}
