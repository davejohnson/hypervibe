import { domainHandoffBlocker } from '../domain/services/domain-handoff-guard.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { CommandContext } from './context.js';
import type { Project } from '../domain/entities/project.entity.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import type { ProjectSpec, EnvironmentSpec } from '../domain/spec/spec.schema.js';
import type { ObservedState } from '../domain/ports/observe.port.js';
import type { DnsRecordType } from '../domain/ports/dns.port.js';
import { requiresActionConfirmation, type PlanAction } from '../domain/plan/plan.types.js';
import { ConvergeExecutor, dnsPlanEntries, verifiedHostingDns, type DnsPlanEntry, type PlanRunDocument, type ConvergeResult } from '../domain/plan/converge.executor.js';
import { parseHostingBindings } from '../domain/ports/hosting.port.js';
import { normalizeProviderDnsRecord, normalizeProviderDnsRecordForDomain, providerDnsRecordShouldBeProxied } from '../domain/services/domain-dns-records.js';
import { dnsEngineState, executeDnsEngineSegment, executeDnsOwnershipReconciliation, getDnsBindingIdentity, hasOwnedDnsRecords, importedTrafficClaim, prepareDnsEnginePlan } from './dns-engine.js';
import { verifyDnsTrafficAbsent } from './dns-absence.js';
import { dnsZoneIdentity } from '../domain/services/dns-policy.service.js';
import { completeHostingDomainInventory, desiredDomainServiceName, DOMAIN_ADOPT_OPERATION, DOMAIN_RETARGET_OPERATION, observedDomainService } from '../domain/services/domain-attach-policy.js';
import { isMaintenanceAction } from '../domain/services/maintenance-plan.service.js';
import { providerRegistry } from '../domain/registry/provider.registry.js';
import { DomainHandoffBlocked, handoffReviewSchema } from '../domain/plan/domain-handoff.js';
import { diffEnvironment } from '../domain/plan/diff.engine.js';

const HOSTING_DNS_OWNER = 'hosting-domain';
type PreparedDns = Awaited<ReturnType<typeof prepareDnsEnginePlan>>;
export interface SavedDnsPlan {
  planRunId: string; environmentName: string; specRevision: number; actions: PlanAction[];
  confirmActions: string[]; warnings: string[];
}

export interface PreparedDnsEntry {
  prepared: PreparedDns;
  source?: Record<string, unknown>;
}

/** Persist one or more already-prepared DNS artifacts in a single reviewed plan. */
export function persistDnsPlanBatch(ctx: CommandContext, params: {
  project: Project; environment: Environment; environmentName: string; specRevision: number;
  entries: PreparedDnsEntry[];
}): SavedDnsPlan | { blocked: string[] } {
  if (!params.entries.length) return { blocked: ['DNS planning did not produce a reviewed artifact.'] };
  if (params.entries.length === 1) {
    return persistDnsPlanRun(ctx, { ...params, prepared: params.entries[0]!.prepared, source: params.entries[0]!.source });
  }
  const descriptors: DnsPlanEntry[] = [];
  const actions: PlanAction[] = [];
  for (const entry of params.entries) {
    if (entry.prepared.blocked?.length || !entry.prepared.descriptor) {
      return { blocked: entry.prepared.blocked ?? ['DNS planning did not produce a reviewed artifact.'] };
    }
    descriptors.push({ descriptor: entry.prepared.descriptor, ...(entry.source ? { source: entry.source } : {}) });
    actions.push(...entry.prepared.actions);
  }
  const document: PlanRunDocument = {
    kind: 'hv_plan', scope: 'dns-engine', environmentName: params.environmentName, specRevision: params.specRevision,
    observedFingerprint: null, actions, dns: { entries: descriptors },
  };
  const run = ctx.repos.runs.create({ projectId: params.project.id, environmentId: params.environment.id,
    type: 'plan', plan: document as unknown as Record<string, unknown> });
  ctx.repos.runs.updateStatus(run.id, 'succeeded');
  return { planRunId: run.id, environmentName: params.environmentName, specRevision: params.specRevision,
    actions: document.actions,
    confirmActions: document.actions.filter(requiresActionConfirmation).map(action => action.id),
    warnings: ['DNS changes use the saved OpenTofu plans. Run hv_plan again after apply to continue hosting readiness.'] };
}

/** Persist the already prepared artifact; applying it never prepares another plan. */
export function persistDnsPlanRun(ctx: CommandContext, params: {
  project: Project; environment: Environment; environmentName: string; specRevision: number;
  prepared: PreparedDns; source?: Record<string, unknown>;
}): SavedDnsPlan | { blocked: string[] } {
  if (params.prepared.blocked?.length || !params.prepared.descriptor) {
    return { blocked: params.prepared.blocked ?? ['DNS planning did not produce a reviewed artifact.'] };
  }
  const document: PlanRunDocument = {
    kind: 'hv_plan', scope: 'dns-engine', environmentName: params.environmentName, specRevision: params.specRevision,
    ...(params.source?.kind === 'domain-handoff' && !['release','direct','restore-worker'].includes(String(params.source.stage)) && { lockEnvironmentIds: [handoffReviewSchema.parse(params.source.review).targetId] }),
    observedFingerprint: null, actions: params.prepared.actions,
    dns: { descriptor: params.prepared.descriptor, ...(params.source ? { source: params.source } : {}) },
  };
  const run = ctx.repos.runs.create({ projectId: params.project.id, environmentId: params.environment.id,
    type: 'plan', plan: document as unknown as Record<string, unknown> });
  ctx.repos.runs.updateStatus(run.id, 'succeeded');
  return { planRunId: run.id, environmentName: params.environmentName, specRevision: params.specRevision,
    actions: document.actions,
    confirmActions: document.actions.filter(requiresActionConfirmation).map(action => action.id),
    warnings: ['DNS changes use the saved OpenTofu plan. Run hv_plan again after apply to continue hosting readiness.'] };
}

function hostingSource(environment: Environment, spec: EnvironmentSpec, observed: ObservedState, domain: string, requireVerified = false): Record<string, unknown> | string {
  const bindings = parseHostingBindings(environment);
  const binding = bindings.domainDns;
  if (!binding || binding.name !== domain || !binding.providerDomainId || !binding.serviceName || !binding.serviceId || !binding.environmentId
    || bindings.provider !== spec.hosting.provider || !bindings.projectId || !bindings.environmentId) return 'The hosting attachment needs exact bound provider, service, environment and domain identities before DNS can change.';
  if (!completeHostingDomainInventory(observed, bindings)) {
    return 'The hosting provider could not verify its exact project, environment and service inventory.';
  }
  const matches = observed.services.filter(service => service.customDomains.includes(domain));
  if (matches.length !== 1 || matches[0]!.externalId !== binding.serviceId || matches[0]!.name !== binding.serviceName
    || matches[0]!.customDomainStatus?.[domain]?.providerDomainId !== binding.providerDomainId
    || binding.environmentId !== observed.environmentId) return 'The exact hosting attachment changed or was not observed. DNS records remain untouched.';
  if (requireVerified) {
    const serviceName = desiredDomainServiceName(spec);
    if (spec.domain !== domain || !serviceName || serviceName !== binding.serviceName
      || bindings.services?.[serviceName]?.serviceId !== binding.serviceId
      || !observedDomainService(observed, { ...binding, projectId: bindings.projectId })) {
      return 'The hosting service binding changed. Review a new DNS plan.';
    }
    if (matches[0]!.customDomainStatus?.[domain]?.providerVerified !== true) {
      return 'The source domain is no longer verified. Review its existing route again.';
    }
  }
  const requirements = (matches[0]!.customDomainStatus?.[domain]?.dnsRecords ?? []).map(normalizeProviderDnsRecord)
    .map(record => record ? { name: record.name, type: record.type, value: record.value, purpose: record.purpose } : null)
    .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  return { kind: 'hosting-domain', provider: bindings.provider, projectId: bindings.projectId, environmentId: bindings.environmentId,
    serviceName: binding.serviceName, serviceId: binding.serviceId, providerDomainId: binding.providerDomainId, domain,
    dnsRequirementsFingerprint: createHash('sha256').update(JSON.stringify(requirements)).digest('hex') };
}

/** A DNS removal for retargeting is authorized by both the old claim and its reviewed destination. */
function retargetDestination(environment: Environment, spec: EnvironmentSpec, observed: ObservedState, domain: string) {
  const bindings = parseHostingBindings(environment);
  const serviceName = desiredDomainServiceName(spec);
  const serviceId = serviceName ? bindings.services?.[serviceName]?.serviceId : undefined;
  const target = { projectId: bindings.projectId, environmentId: bindings.environmentId, serviceName, serviceId };
  const owner = bindings.domainDns;
  const owners = observed.services.filter(service => service.customDomains.includes(domain));
  if (spec.domain !== domain || providerRegistry.getMetadata(spec.hosting.provider)?.lifecycle?.hosting?.customDomainRetarget !== 'managed'
    || !owner || owner.serviceId === serviceId || !observedDomainService(observed, target)
    || owners.length > 1 || owners.length === 0 && owner.dnsEngineRemoved !== true) return undefined;
  return target;
}

const bindingFingerprint = (environment: Environment) => createHash('sha256')
  .update(JSON.stringify(parseHostingBindings(environment).domainDns)).digest('hex');

/** Called after the ordinary planner's fresh hosting observation, before exposing its plan. */
export async function planHostedDns(ctx: CommandContext, params: {
  project: Project; spec: Pick<ProjectSpec, 'environments'>; environmentName: string; specRevision: number; observed: ObservedState | null;
  actions?: PlanAction[]; adoptTrafficOnly?: boolean; verifyOnly?: boolean; requireVerified?: boolean;
}): Promise<SavedDnsPlan | { blocked: string[] } | null> {
  const spec = params.spec.environments[params.environmentName];
  const environment = ctx.repos.environments.findByProjectAndName(params.project.id, params.environmentName);
  // Forwarding changes the Worker origin and maintenance stages suppress unrelated reconciliation.
  // Only an explicit import or its verification may examine source DNS here.
  if (
    !spec
    || !environment
    || (spec.domainTarget && !params.adoptTrafficOnly)
    || (!params.adoptTrafficOnly && !params.verifyOnly && params.actions?.some(isMaintenanceAction))
  ) return null;
  const binding = parseHostingBindings(environment).domainDns;
  const domain = spec.domain ?? binding?.name;
  if (!domain || !binding?.providerDomainId) return null;
  const domainAction = params.actions?.find(action => action.resource.kind === 'domain'
    && action.resource.provider === spec.hosting.provider && action.resource.name === domain);
  // A blocked hosting decision cannot authorize DNS work, even when the old claim is healthy.
  if (spec.domain && domainAction?.metadata?.blockedReason) return null;
  const retarget = domainAction?.metadata?.operation === DOMAIN_RETARGET_OPERATION;
  let owned: boolean;
  let managed: boolean;
  try {
    owned = hasOwnedDnsRecords(environment, HOSTING_DNS_OWNER);
    managed = Boolean(getDnsBindingIdentity(environment));
  } catch { return { blocked: ['The saved DNS ownership is unreadable. Preserve the hosting claim and repair its ownership evidence.'] }; }
  let remove = !spec.domain;
  // Preserve already-verified legacy hosting domains when the environment has
  // neither opted into environment.dns nor recorded engine-managed DNS ownership.
  if (
    !remove
    && !retarget
    && !params.adoptTrafficOnly
    && !params.verifyOnly
    && !binding.dnsStagePending
    && domainAction?.type === 'noop'
    && !spec.dns
    && !owned
    && !managed
  ) {
    return null;
  }
  let retargetSource: Record<string, unknown> | undefined;
  if (retarget) {
    const target = params.observed && retargetDestination(environment, spec, params.observed, domain);
    if (!target || domainAction.type !== 'replace' || domainAction.requiresConfirm !== true
      || !isDeepStrictEqual(domainAction.metadata?.previousDomain, binding)
      || Object.entries(target).some(([key, value]) => domainAction.metadata?.[key] !== value)) {
      return { blocked: ['The reviewed domain retarget no longer identifies the exact old attachment and public destination. Run hv_plan again.'] };
    }
    if (!owned && managed && binding.dnsEngineRemoved === true) return null;
    // Legacy receipts are not engine ownership. Only an explicit adoption stage can establish it.
    if (!owned && !spec.dns?.adoptRecords?.length) {
      return { blocked: ['The old attachment has no verified engine-owned DNS. Review exact native record IDs and values in dns.adoptRecords before retargeting.'] };
    }
    remove = owned;
    retargetSource = { target, previousBindingFingerprint: bindingFingerprint(environment), stage: remove ? 'remove' : 'adopt' };
  }
  const cancellation = !retarget && remove && !owned;
  if (cancellation && !(binding.dnsStagePending === true && binding.dnsSelection && !binding.zoneId
    && Array.isArray(binding.records) && binding.records.length === 0)) return null;
  if (!params.observed) return { blocked: ['The current hosting attachment could not be observed. DNS remains unchanged.'] };
  const source = hostingSource(environment, spec, params.observed, domain, params.requireVerified);
  if (typeof source === 'string') return { blocked: [source] };
  const importedClaim = importedTrafficClaim(environment, domain);
  if (!remove && !retarget && importedClaim && importedClaim !== binding.providerDomainId) {
    return { blocked: ['The traffic DNS was imported for a different hosting attachment. Verify its recorded ownership before continuing.'] };
  }
  // The DNS import can finish before its separate hosting receipt. Ordinary
  // plans and retries must retain the traffic scope throughout that interval.
  const adoptTrafficOnly = params.adoptTrafficOnly || Boolean(!remove && !retarget && importedClaim && binding.trafficOnlyDomainId !== importedClaim);
  if (cancellation) {
    const selection = binding.dnsSelection!;
    const evidence = await verifyDnsTrafficAbsent({ ctx, project: params.project, domain,
      zone: dnsZoneIdentity(selection), connectionScope: selection.connectionScope });
    if (!evidence.ready) return { blocked: [evidence.reason] };
    const action = params.actions?.find(action => action.type === 'destroy' && action.resource.kind === 'domain'
      && action.resource.provider === spec.hosting.provider && action.resource.name === domain);
    if (action?.metadata?.dnsCancellationRequired === true && action.metadata.blockedReason === 'domain_dns_cancellation_unverified') {
      action.metadata = { ...action.metadata, dnsCancellationVerified: true,
        dnsCancellationProof: { zoneFingerprint: evidence.zoneFingerprint, connectionId: evidence.connectionId } };
      delete action.metadata.blockedReason;
      action.reason = 'Cancel the pending hosting attachment after confirming native and public traffic DNS are absent.';
    }
    return null;
  }
  const service = params.observed.services.find(service => service.externalId === source.serviceId)!;
  const status = service.customDomainStatus?.[domain];
  if (adoptTrafficOnly && status?.providerVerified !== true) return { blocked: ['Domain adoption needs a currently verified hosting attachment.'] };
  // A verified attachment can have separate, still-active ownership TXT records.
  // Only the records carrying the existing route are part of this adoption.
  const requirements = adoptTrafficOnly || binding.trafficOnlyDomainId === binding.providerDomainId
    ? status?.dnsRecords?.filter(record => normalizeProviderDnsRecord(record)?.purpose?.toUpperCase().includes('TRAFFIC'))
    : status?.dnsRecords;
  if (!remove && !requirements?.length) return { blocked: ['The exact hosting attachment has not supplied its DNS requirements yet. Run hv_plan again when the provider has made them available.'] };
  const groups = new Map<string, { key: string; name: string; type: DnsRecordType; values: string[]; ttl: number; proxied?: boolean }>();
  for (const input of remove ? [] : requirements ?? []) {
    const record = normalizeProviderDnsRecordForDomain(input, domain, spec.dns?.zone.name);
    if (!record || !['A', 'AAAA', 'CNAME', 'TXT', 'CAA', 'MX'].includes(record.type)) return { blocked: ['The hosting provider returned an unsupported or incomplete DNS requirement.'] };
    const key = `${record.name}\0${record.type}`;
    const existing = groups.get(key);
    const defaultTrafficProxied = spec.dns?.provider === 'cloudflare'
      ? (spec.dns.policy?.proxy !== 'off' && spec.domainProxy !== false)
      : (spec.dns?.policy?.proxy === 'on' || spec.domainProxy === true);
    const proxied = providerDnsRecordShouldBeProxied(record, defaultTrafficProxied);
    const purpose = record.purpose?.trim().toUpperCase() ?? '';
    const isVerification = purpose.includes('VERIFICATION') || (purpose !== '' && !purpose.includes('TRAFFIC'));
    if (existing && existing.proxied !== proxied) return { blocked: ['The hosting provider returned conflicting proxy requirements for one DNS record.'] };
    if (existing) existing.values = [...new Set([...existing.values, record.value])];
    else groups.set(key, { key: `hosting_${createHash('sha256').update(key).digest('hex').slice(0, 20)}`,
      name: record.name, type: record.type as DnsRecordType, values: [record.value], ttl: spec.dns?.ttl ?? 300, proxied,
      ...(isVerification ? { purpose: 'verification' as const } : {}) });
  }
  const prepared = await prepareDnsEnginePlan({ ctx, project: params.project, environment, environmentSpec: spec,
    owner: HOSTING_DNS_OWNER, domain, records: [...groups.values()], remove,
    ...(adoptTrafficOnly ? { adoptOnly: { mode: params.verifyOnly || binding.trafficOnlyDomainId === binding.providerDomainId ? 'verify' : 'plan',
      providerDomainId: binding.providerDomainId } } : {}) });
  if (prepared.blocked?.length) return { blocked: prepared.blocked };
  if (params.verifyOnly) return owned && prepared.ready ? null
    : { blocked: ['The adopted source DNS still needs reconciliation. Review its existing record and native identity.'] };
  if (retargetSource?.stage === 'adopt' && prepared.actions.some(action => !['noop', 'update'].includes(action.type))) {
    return { blocked: ['The legacy retarget stage may only import exact existing DNS records. It cannot create, replace or destroy records before ownership is established.'] };
  }
  if (prepared.ready) {
    if (retarget) return { blocked: ['DNS ownership has not recorded the retarget stage. Preserve the hosting claim and re-plan after reconciling its exact DNS ownership.'] };
    const action = domainAction;
    if (action && !remove && action.type !== 'replace'
      && (!action.metadata?.operation || action.metadata.operation === 'domainDnsReady')) {
      action.metadata = { ...action.metadata, dnsEngineReady: true, operation: 'domainDnsReady' };
      action.type = service.customDomainStatus?.[domain]?.providerVerified === true ? 'noop' : 'update';
      action.reason = action.type === 'noop' ? 'The hosting attachment and engine-managed DNS are verified.' : 'DNS is configured; hosting certificate verification remains pending.';
      action.verified = true;
    }
    return null;
  }
  return persistDnsPlanRun(ctx, { ...params, environment, prepared, source: { ...source, remove,
    ...(params.requireVerified && { requireVerified: true }),
    ...(adoptTrafficOnly ? { adoptTrafficOnly: true } : {}), ...(retargetSource ? { retarget: retargetSource } : {}) } });
}

async function observeAdoptionSource(ctx: CommandContext, project: Project, spec: EnvironmentSpec, environment: Environment): Promise<{ observed: ObservedState } | { blocked: string[] }> {
  if (!spec.domain) return { blocked: ['Declare the existing source hostname before verifying its attachment.'] };
  const hostname = spec.domain;
  const bindings = parseHostingBindings(environment);
  const { provider, projectId, environmentId, services } = bindings;
  const adapter = await ctx.adapterFactory.getProviderAdapter(spec.hosting.provider, project, undefined, { environment, hosting: spec.hosting });
  if (provider !== spec.hosting.provider || !projectId || !environmentId || !adapter.success || !adapter.adapter?.observe) {
    return { blocked: ['The verified hosting connection and exact bound source project and environment are required.'] };
  }
  let observed: ObservedState;
  try {
    await adapter.adapter.configureTarget?.({ region: spec.hosting.region });
    observed = await adapter.adapter.observe(environment);
  } catch { return { blocked: ['The hosting provider could not observe the existing attachment.'] }; }
  if (!completeHostingDomainInventory(observed, bindings)) {
    return { blocked: ['The hosting provider could not verify this exact project, environment and complete service inventory.'] };
  }
  const owners = observed.services.filter(service => service.customDomains.includes(hostname));
  const serviceName = desiredDomainServiceName(spec);
  if (owners.length !== 1 || !serviceName || owners[0]!.name !== serviceName || owners[0]!.externalId !== services?.[serviceName]?.serviceId
    || owners[0]!.customDomainStatus?.[hostname]?.providerVerified !== true || !owners[0]!.customDomainStatus?.[hostname]?.providerDomainId) {
    return { blocked: ['The existing hostname must be verified on the one bound public web service in this environment.'] };
  }
  return { observed };
}

/** Report whether the source has an import receipt and whether its original attachment and DNS record still match. */
export async function hostedDomainAdoptionStatus(ctx: CommandContext, project: Project, spec: EnvironmentSpec, environment: Environment, specRevision: number) {
  const hostname = spec.domain;
  if (!hostname) return { status: 'unknown', reason: 'This environment has no declared source hostname.' };
  try {
    const binding = parseHostingBindings(environment).domainDns;
    const saved = getDnsBindingIdentity(environment, HOSTING_DNS_OWNER);
    if (!saved && !binding?.trafficOnlyDomainId) return { hostname, status: 'missing', reason: 'This environment has no saved DNS adoption receipt.' };
    if (!saved || !binding?.providerDomainId || binding.trafficOnlyDomainId !== binding.providerDomainId
      || importedTrafficClaim(environment, hostname) !== binding.providerDomainId) {
      return { hostname, status: 'unknown', reason: 'The hosting and DNS adoption receipts are incomplete or differ. Review source domain adoption.' };
    }
    const source = await observeAdoptionSource(ctx, project, spec, environment);
    if ('blocked' in source) return { hostname, status: 'unknown', reason: source.blocked.join(' ') };
    if (await verifyAdoptedHostingTraffic(ctx, project, environment, spec, source.observed, specRevision)) {
      return { hostname, status: 'verified', reason: 'The source attachment and imported DNS record match their provider identities.' };
    }
  } catch { /* Incomplete or unreadable evidence cannot prove ownership. */ }
  return { hostname, status: 'unknown', reason: 'The source attachment and DNS record could not both be verified against the saved adoption receipts.' };
}

/** Review just an existing verified attachment and the exact DNS records already serving it. */
export async function planHostedDomainAdoption(ctx: CommandContext, params: {
  project: Project; spec: ProjectSpec; environmentName: string; specRevision: number;
}): Promise<(SavedDnsPlan & { scope: 'domain-adoption' | 'dns-engine' }) | { blocked: string[] }> {
  const { project, environmentName, specRevision } = params;
  const spec = params.spec.environments[environmentName];
  const environment = ctx.repos.environments.findByProjectAndName(project.id, environmentName);
  if (!spec?.domain || !spec.dns || !environment) return { blocked: [
    'Declare the currently served hostname, DNS provider and exact zone on the existing source environment before adopting its route.'] };
  const handoff = domainHandoffBlocker(params.spec, environmentName, environment, {
    allowSourceAdoptionBeforeTransfer: true,
    projectEnvironments: ctx.repos.environments.findByProjectId(project.id),
  });
  if (handoff) return { blocked: [handoff] };
  const hosting = providerRegistry.getMetadata(spec.hosting.provider)?.lifecycle?.hosting;
  if (hosting?.customDomains !== 'managed') return { blocked: ['This hosting provider does not support adopting an existing service domain.'] };
  const bindings = parseHostingBindings(environment);
  const { provider, projectId, environmentId, services, domainDns } = bindings;
  const source = await observeAdoptionSource(ctx, project, spec, environment);
  if ('blocked' in source) return source;
  const { observed } = source;
  const { actions } = diffEnvironment({ spec, envName: environmentName, observed,
    local: { projectExists: true, environmentExists: true, services: [], components: [],
      bindings: { provider, projectId, environmentId, services, domainDns } },
    customDomainManagement: hosting.customDomains, customDomainRetarget: hosting.customDomainRetarget,
    customDomainTrafficProxy: hosting.domainTrafficProxy });
  const action = actions.find(action => action.id === `domain:${spec.domain}`);
  if (!action?.verified || action.type === 'replace' || action.metadata?.blockedReason
    || action.metadata?.operation && action.metadata.operation !== DOMAIN_ADOPT_OPERATION) {
    return { blocked: ['The existing domain cannot be adopted with its current target or retained identity.'] };
  }
  if (action.metadata?.operation !== DOMAIN_ADOPT_OPERATION) {
    const dns = await planHostedDns(ctx, { ...params, observed, actions: [action], adoptTrafficOnly: true });
    if (dns) return 'blocked' in dns ? dns : { ...dns, scope: 'dns-engine' };
    if (!action.metadata?.dnsEngineReady || action.type !== 'noop' || !hasOwnedDnsRecords(environment, HOSTING_DNS_OWNER)) {
      return { blocked: ['The exact traffic records still need a verified DNS ownership receipt.'] };
    }
  }
  // The hosting action only records native identifiers. Verification record values
  // are unnecessary for the review or the local binding.
  const { dnsRecords: _requirements, ...metadata } = action.metadata ?? {};
  const review = { ...action, metadata };
  const document: PlanRunDocument = { kind: 'hv_plan', scope: 'domain-adoption', environmentName, specRevision,
    observedFingerprint: null, actions: [review] };
  const run = ctx.repos.runs.create({ projectId: project.id, environmentId: environment.id, type: 'plan', plan: document as unknown as Record<string, unknown> });
  ctx.repos.runs.updateStatus(run.id, 'succeeded');
  return { planRunId: run.id, scope: 'domain-adoption', environmentName, specRevision, actions: [review], confirmActions: [], warnings: [] };
}

/** Recheck an imported source against the same full-plan hosting inventory and scoped DNS authority. */
export async function verifyAdoptedHostingTraffic(ctx: CommandContext, project: Project, environment: Environment, spec: EnvironmentSpec,
  observed: ObservedState | null, specRevision: number): Promise<boolean> {
  const bindings = parseHostingBindings(environment);
  const binding = bindings.domainDns;
  const serviceName = desiredDomainServiceName(spec);
  if (!spec.domain || !binding?.providerDomainId || binding.trafficOnlyDomainId !== binding.providerDomainId
    || binding.name !== spec.domain || !serviceName || binding.serviceName !== serviceName || binding.serviceId !== bindings.services?.[serviceName]?.serviceId
    || !observed || !observed.projectExists) return false;
  const result = await planHostedDns(ctx, { project, spec: { environments: { [environment.name]: spec } }, environmentName: environment.name,
    specRevision, observed, adoptTrafficOnly: true, verifyOnly: true });
  return result === null;
}

export async function applyDnsPlan(ctx: CommandContext, params: {
  project: Project; spec: ProjectSpec; specRevision: number; planId: string; confirmActions: string[];
}): Promise<{ kind: 'executed'; envName: string; result: ConvergeResult } | { kind: 'blocked'; reason: string; reviewPlanId?: string }> {
  const executor = new ConvergeExecutor();
  const loaded = executor.loadPlan(params.planId);
  if ('error' in loaded) return { kind: 'blocked', reason: loaded.error };
  const entries = dnsPlanEntries(loaded.document.dns);
  const environmentName = loaded.document.environmentName;
  const environment = ctx.repos.environments.findByProjectAndName(params.project.id, environmentName);
  const spec = params.spec.environments[environmentName];
  if (loaded.document.scope !== 'dns-engine' || !entries.length || !environment || !spec
    || loaded.run.projectId !== params.project.id || loaded.run.environmentId !== environment.id
    || entries.some(({ descriptor }) => descriptor.state.projectId !== params.project.id
      || descriptor.state.environmentId !== dnsEngineState(environment, descriptor.zone.provider, descriptor.owner).environmentId)) {
    return { kind: 'blocked', reason: 'The saved DNS plan does not match this project and environment. Run hv_plan again.' };
  }
  for (const { descriptor, source } of entries) {
    if (source?.kind === 'hosting-domain') {
      const adapterResult = await ctx.adapterFactory.getProviderAdapter(spec.hosting.provider, params.project);
      if (!adapterResult.success || !adapterResult.adapter?.observe) return { kind: 'blocked', reason: 'The hosting attachment cannot be re-observed before DNS apply.' };
      let observed: ObservedState;
      try { observed = await adapterResult.adapter.observe(environment); }
      catch { return { kind: 'blocked', reason: 'The hosting attachment observation failed. DNS remains unchanged.' }; }
      const current = hostingSource(environment, spec, observed, descriptor.domain, source.requireVerified === true);
      if (typeof current === 'string' || Object.entries(current).some(([key, value]) => !isDeepStrictEqual(source[key], value))) {
        return { kind: 'blocked', reason: typeof current === 'string' ? current : 'The hosting attachment changed. Run hv_plan again.' };
      }
      if (source.adoptTrafficOnly && observed.services.find(service => service.externalId === source.serviceId)
        ?.customDomainStatus?.[descriptor.domain]?.providerVerified !== true) return { kind: 'blocked', reason: 'The source domain is no longer verified. Review its existing route again.' };
      if (source.retarget) {
        const retarget = source.retarget as Record<string, unknown>;
        const target = retargetDestination(environment, spec, observed, descriptor.domain);
        if (!target || !isDeepStrictEqual(retarget.target, target) || retarget.previousBindingFingerprint !== bindingFingerprint(environment)
          || !['remove', 'adopt'].includes(String(retarget.stage)) || source.remove !== (retarget.stage === 'remove')) {
          return { kind: 'blocked', reason: 'The old domain snapshot or reviewed retarget destination changed. Run hv_plan again before DNS changes.' };
        }
        try {
          if (retarget.stage === 'remove' && !getDnsBindingIdentity(environment)) {
            return { kind: 'blocked', reason: 'The reviewed retarget has no saved DNS ownership state. Preserve the hosting claim.' };
          }
        } catch { return { kind: 'blocked', reason: 'The saved DNS ownership cannot be read. Preserve the hosting claim.' }; }
      } else if (source.remove !== !spec.domain) {
        return { kind: 'blocked', reason: 'The hosting removal intent changed. Run hv_plan again.' };
      }
    } else if (source?.kind === 'domain-handoff') {
      if (descriptor.owner !== (['release','direct','restore-worker'].includes(String(source.stage)) ? 'edge-domain' : HOSTING_DNS_OWNER) || descriptor.domain !== handoffReviewSchema.parse(source.review).hostname) return { kind: 'blocked', reason: 'The DNS transfer does not name the reviewed source record.' };
    } else if (source?.kind === 'gcp-domain') {
      const { verifyGcpDnsSource } = await import('./infrastructure-engine.js');
      const verification = await verifyGcpDnsSource(ctx, params.project, params.spec, source);
      if (!verification.ready) return { kind: 'blocked', reason: verification.reason ?? 'The Cloud Run DNS source could not be verified.' };
    } else if (source && source.kind !== 'google-https-frontend' && source.kind !== 'cloud-domain') {
      const { verifyDnsIntegrationSource } = await import('./dns-integrations.js');
      const verification = await verifyDnsIntegrationSource(ctx, params.project, spec, source);
      if (!verification.ready) return { kind: 'blocked', reason: verification.reason ?? 'The DNS integration source could not be verified.' };
    } else if (!source) return { kind: 'blocked', reason: 'The saved DNS plan has no verified originating workflow.' };
  }
  const checkSource = async ({ descriptor, source }: DnsPlanEntry) => {
    if (!source) throw new Error('The saved DNS plan has no verified originating workflow.');
    if (source.kind === 'google-https-frontend') {
      const { checkGoogleHttpsDns } = await import('./google-https-route.js');
      await checkGoogleHttpsDns(ctx, { ...params, environmentName }, descriptor, source);
    } else if (source.kind === 'gcp-domain' && (entries.length > 1 || source.forwarded || source.retainedAlias)) {
      const { verifyGcpDnsSource } = await import('./infrastructure-engine.js');
      const verification = await verifyGcpDnsSource(ctx, params.project, params.spec, source);
      if (!verification.ready) throw new Error(verification.reason ?? 'The reviewed hostname or its Google mapping changed.');
    }
    if (source.kind === 'cloud-domain') {
      const { cloudEngineFor } = await import('./cloud-engines.js');
      const { verifyCloudDomainDns } = await import('./cloud-domain.js');
      const issue = await verifyCloudDomainDns(ctx, { ...params, environmentName }, descriptor, source, cloudEngineFor(params.spec, environmentName)?.observeDomain);
      if (issue) throw new Error(issue);
    }
    if (source.kind === 'domain-handoff') {
      const { verifyHandoffDnsSource } = await import('./domain-handoff.js');
      try {
        await verifyHandoffDnsSource(ctx, params, source, loaded.document.actions, descriptor);
      }
      catch (error) { throw new Error(error instanceof DomainHandoffBlocked ? error.message : 'The source, DNS or replacement route could not be verified before applying this handoff.'); }
    }
  };
  const result = await executor.execute({ planRunId: params.planId, currentSpecRevision: params.specRevision, currentSpec: params.spec,
    confirmActions: params.confirmActions,
    handler: async action => {
      if (action.metadata?.operation !== 'dnsOwnershipReconcile') {
        return { success: false, status: 'blocked', message: 'DNS stages only execute their saved engine segment or exact ownership reconciliation.' };
      }
      const entry = entries.find(item => (entries.length === 1 || action.id === `dns-reconcile:${item.descriptor.owner}`)
        && action.resource.name === item.descriptor.domain
        && action.resource.provider === `dns-${item.descriptor.zone.provider}`);
      if (!entry) return { success: false, status: 'blocked', message: 'The saved DNS ownership reconciliation does not match any reviewed hostname entry.' };
      await checkSource(entry);
      const current = ctx.repos.environments.findById(environment.id) ?? environment;
      return executeDnsOwnershipReconciliation({ ctx, project: params.project, environment: current, descriptor: entry.descriptor });
    },
    segmentHandler: async (segment, members) => {
      const entry = entries.find(item => item.descriptor.segment.id === segment.id);
      if (!entry) return { outcomes: {}, diagnostics: ['The saved DNS segment does not match any reviewed hostname entry.'] };
      await checkSource(entry);
      const specRevisions = verifiedHostingDns(loaded.document)
        ? { reviewed: loaded.document.specRevision, current: params.specRevision } : undefined;
      // Keep the binding snapshot that passed hosting verification until the attempt is claimed.
      const current = specRevisions ? environment : ctx.repos.environments.findById(environment.id) ?? environment;
      return executeDnsEngineSegment({ ctx, project: params.project, environment: current, descriptor: entry.descriptor, segment, members, specRevisions });
    },
  });
  const single = entries.length === 1 ? entries[0] : undefined;
  const executed = result.success && loaded.document.actions.some(action => action.type !== 'noop');
  if (executed && single?.source?.kind === 'hosting-domain') {
    const { descriptor, source } = single;
    const current = ctx.repos.environments.findById(environment.id) ?? environment;
    const binding = parseHostingBindings(current).domainDns;
    if (!binding || ['name', 'providerDomainId', 'serviceName', 'serviceId', 'environmentId']
      .some(key => binding[key as keyof typeof binding] !== source[key === 'name' ? 'domain' : key])) {
      return { kind: 'executed', envName: environmentName, result: { ...result, success: false,
        error: 'The hosting attachment changed during DNS execution. Its DNS receipt was preserved without authorizing another attachment.' } };
    }
    if (source.remove === true) {
      try {
        if (!getDnsBindingIdentity(current) || hasOwnedDnsRecords(current, HOSTING_DNS_OWNER)) {
          return { kind: 'executed', envName: environmentName, result: { ...result, success: false,
            error: 'DNS removal did not verify that the saved engine state relinquished its hosting records. Preserve the hosting claim and re-plan.' } };
        }
      } catch {
        return { kind: 'executed', envName: environmentName, result: { ...result, success: false,
          error: 'DNS removal ownership could not be read. Preserve the hosting claim and re-plan.' } };
      }
    }
    if (binding?.name === descriptor.domain) {
      ctx.repos.environments.updatePlatformBindings(current.id, { domainDns: { ...binding, dnsEngineRemoved: source.remove === true, dnsStagePending: false,
        ...(source.adoptTrafficOnly ? { trafficOnlyDomainId: binding.providerDomainId } : {}) } });
    }
  }
  return { kind: 'executed', envName: environmentName, result };
}
