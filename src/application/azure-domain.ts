import { existsSync, readdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { canonicalJsonSha256 } from '../lib/canonical-json.js';
import { isAzureDomainStateId } from '../adapters/providers/azure/tofu/azure-state-names.js';
import type { RestResult } from '../adapters/providers/azure/azure-ops.client.js';
import { engineStatePaths } from '../adapters/engine/opentofu/workspace.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { azureDomainDnsReady, azureDomainRouteRetired, readAzureDomain, type AzureDomainObservation } from '../adapters/providers/azure/azure-domain.client.js';
import { AZURE_CERTIFICATE, AZURE_HOSTNAME, AZURE_SNI, azureCertificateId, azureDomainBackend, azureDomainConfiguration, type AzureDomainScope } from '../adapters/providers/azure/tofu/azure-domain.config.js';
import type { OpenTofuEngine } from '../adapters/engine/opentofu/engine.js';
import { redactEngineOutput } from '../adapters/engine/opentofu/runner.js';
import { stateResources, workloadBinding } from '../domain/ports/workload-diagnostics.port.js';
import { engineSegmentOf, type EngineStateIdentity } from '../domain/ports/infrastructure-engine.port.js';
import { domainServiceFor, environmentDomains, routeEnvironment } from '../domain/services/infrastructure-engine-selection.js';
import { dnsHostnameSchema } from '../domain/spec/dns.schema.js';
import { ConvergeExecutor } from '../domain/plan/converge.executor.js';
import { cloudDomainRemovalPending, type CloudDomainObservation } from './cloud-domain.js';
import { cloudDomainDnsOwner, hasPublishedDomainDns } from './dns-engine.js';
import { openTofuEngine, recordEnginePlan } from './engine-shared.js';
import { azureBinding, azureBindingToSave, azureResourceName, resolveAzureEngineContext, type AzureEngineContext, type AzureEngineBinding } from './infrastructure-engine-azure.js';
import type { EnginePlanParams } from './cloud-engines.js';
import type { CommandContext } from './context.js';
import type { EnvironmentSpec } from '../domain/spec/spec.schema.js';

export const azureDomainState = (state: EngineStateIdentity, domain?: string): EngineStateIdentity => ({
  ...state, environmentId: state.environmentId + '-domain' + (domain ? '-' + canonicalJsonSha256(domain).slice(0, 20) : ''),
});
export interface AzureDomainReview { scope: AzureDomainScope; fingerprint: string; teardown: boolean; retiring: boolean; perHostname?: boolean; owned?: Owned }
export interface AzureDomainBinding { scope: AzureDomainScope; certificateCreatedAt?: string }

export function azureDomainBindings(binding: AzureEngineBinding): AzureDomainBinding[] {
  return [...(binding.domain ? [binding.domain] : []), ...Object.values(binding.domains ?? {})];
}

function targetState(context: AzureEngineContext, env: EnvironmentSpec, domain: string) {
  const binding = azureBinding(context.environment);
  const legacy = binding.domain ? binding.domain.scope.domain === domain
    : !binding.domains?.[domain] && dnsHostnameSchema.safeParse(env.domain).data === domain;
  return azureDomainState(context.state, legacy ? undefined : domain);
}

/** Include private or project-backed states left by an interrupted apply, even if its receipt was lost. */
function retainedPartitions(context: AzureEngineContext) {
  const base = context.state;
  const project = context.environment.platformBindings.projectState as { partitions?: Array<{ environmentId: string; partition: string; lineage?: string }> } | undefined;
  const retained = new Map<string, boolean>();
  for (const p of project?.partitions ?? []) {
    if (p.partition === base.partition && p.lineage && isAzureDomainStateId(base.environmentId, p.environmentId)) retained.set(p.environmentId, true);
  }
  const directory = dirname(dirname(engineStatePaths(base).root));
  if (existsSync(directory)) for (const name of readdirSync(directory)) {
    if (!retained.has(name) && isAzureDomainStateId(base.environmentId, name) && existsSync(engineStatePaths({ ...base, environmentId: name }).statePath))
      retained.set(name, false);
  }
  return retained;
}

export function azureDomainPartitions(context: AzureEngineContext, env: EnvironmentSpec) {
  const ids = new Set(retainedPartitions(context).keys());
  for (const { domain } of environmentDomains(env)) ids.add(targetState(context, env, domain).environmentId);
  for (const { scope } of azureDomainBindings(azureBinding(context.environment))) ids.add(targetState(context, env, scope.domain).environmentId);
  return [...ids].map(environmentId => ({ ...context.state, environmentId }));
}
type Owned = { hostname: boolean; certificate: boolean; bind: boolean };
const azureIssuanceFailure = 'Azure reports that managed certificate issuance failed. Check that the public DNS route points directly to this app and that any CAA policy permits digicert.com. Remove the hostname through a reviewed plan before retrying it.';
const empty = (): Owned => ({ hostname: false, certificate: false, bind: false });

function scoped(context: AzureEngineContext, env: EnvironmentSpec, saved?: AzureDomainScope): AzureDomainScope | { blocked: string } {
  const hostname = dnsHostnameSchema.safeParse(saved?.domain ?? env.domain);
  const service = saved?.service ?? domainServiceFor(env);
  if (!hostname.success || !service) return { blocked: 'Azure needs a complete hostname and one public web service.' };
  const { subscriptionId, resourceGroup } = context.connection;
  const appId = '/subscriptions/' + subscriptionId + '/resourceGroups/' + resourceGroup + '/providers/Microsoft.App/containerApps/' + azureResourceName(context.prefix, service, context.legacyNames);
  const owner = context.environment.id.toLowerCase();
  try {
    const app = workloadBinding(context.environment, service);
    if (app.resourceType !== 'container-app' || app.workloadKind !== 'web' || !app.resourceCreatedAt || app.ownerEnvironmentId !== owner
      || app.serviceId.toLowerCase() !== appId.toLowerCase() || app.managedEnvironmentId?.toLowerCase() !== context.shared.appsEnvironmentId.toLowerCase()) throw Error();
    const scope: AzureDomainScope = { domain: hostname.data, service, owner, appId: app.serviceId, appCreatedAt: app.resourceCreatedAt,
      environmentId: app.managedEnvironmentId, validation: saved?.validation ?? (hostname.data === env.dns?.zone.name ? 'HTTP' : 'CNAME') };
    if (saved && !isDeepStrictEqual(scope, saved)) throw Error();
    return scope;
  } catch { return { blocked: 'Azure needs the applied web service and its original creation identity. Apply the environment plan to record it.' }; }
}

function ownership(raw: unknown, scope: AzureDomainScope): Owned {
  const resources = (raw as { values?: { root_module?: { resources?: unknown[] } } })?.values?.root_module?.resources;
  if (resources === undefined && (raw as { format_version?: string })?.format_version) return empty();
  const items = stateResources(raw);
  const hostname = items.get(AZURE_HOSTNAME), certificate = items.get(AZURE_CERTIFICATE), bind = items.get(AZURE_SNI);
  const same = (value: unknown, expected: string) => typeof value === 'string' && value.toLowerCase() === expected.toLowerCase();
  if ([...items.keys()].some(key => ![AZURE_HOSTNAME, AZURE_CERTIFICATE, AZURE_SNI].includes(key))
    || hostname && (!same(hostname.id, scope.appId + '/customDomainName/' + scope.domain) || !same(hostname.container_app_id, scope.appId) || hostname.name !== scope.domain)
    || certificate && (!same(certificate.id, azureCertificateId(scope)) || certificate.subject_name !== scope.domain)
    || bind && !same(bind.resource_id, scope.appId)) throw Error('Wrong Azure hostname or certificate state scope.');
  return { hostname: Boolean(hostname), certificate: Boolean(certificate), bind: Boolean(bind) };
}

type ReadScope = { native: Map<string, Promise<RestResult>>; owned: Map<string, Owned> };
const freshReads = (): ReadScope => ({ native: new Map(), owned: new Map() });

async function observed(context: AzureEngineContext, env: EnvironmentSpec, scope: AzureDomainScope, engine: OpenTofuEngine, reads = freshReads()) {
  const saved = azureDomainBindings(azureBinding(context.environment)).map(b => b.scope);
  const native = await readAzureDomain(context.tokens, scope, context.shared.label, saved, reads.native);
  if ('blocked' in native) return native;
  // The ARM ingress PATCH replaces its array. Confirm that every included sibling
  // belongs to its own exact engine state before carrying it into the saved plan.
  const claims = [{ claim: scope, hostname: native.attached, certificate: native.certificate !== 'absent' },
    ...native.siblings.map(s => ({ claim: saved.find(owner => owner.domain === dnsHostnameSchema.parse(s.name)), hostname: true, certificate: s.bindingType === 'SniEnabled' }))];
  for (const { claim, hostname, certificate } of claims) {
    if (!claim) return { blocked: 'An Azure sibling hostname has no matching saved resource identity.' };
    let owned = reads.owned.get(claim.domain);
    if (!owned) {
      const recorded = await engine.inspectState({ backend: azureDomainBackend, configuration: azureDomainConfiguration(claim, context.connection, empty()),
        auth: context.auth, state: targetState(context, env, claim.domain), project: state => ownership(state, claim) });
      if (!recorded.ok) return { blocked: 'The private Azure hostname state could not verify the reviewed resources. Preserve its original state.' };
      owned = recorded.present ? recorded.value : empty();
      reads.owned.set(claim.domain, owned);
    }
    if (hostname && !owned.hostname || certificate && !owned.certificate)
      return { blocked: 'Azure has an existing hostname or certificate outside the reviewed engine state. Preserve its current owner.' };
  }
  const owned = reads.owned.get(scope.domain)!;
  const prior = azureDomainBindings(azureBinding(context.environment)).find(b => b.scope.domain === scope.domain);
  if (prior?.certificateCreatedAt && native.certificateCreatedAt !== prior.certificateCreatedAt && native.certificate !== 'absent')
    return { blocked: 'The Azure certificate at this ID has been replaced. Preserve the newly observed resource.' };
  return { native, owned };
}

function observation(native: AzureDomainObservation, dnsReady: boolean): CloudDomainObservation {
  return { identity: native.identity, records: native.records, needsCertificateIssuance: native.certificate !== 'issued', serving: native.serving && dnsReady };
}

export async function observeAzureEngineDomain(ctx: CommandContext, params: EnginePlanParams, domain: string): Promise<CloudDomainObservation> {
  const context = await resolveAzureEngineContext(ctx, params.project, params.environmentName);
  if ('blocked' in context) return context;
  const env = params.spec.environments[params.environmentName]!;
  const scope = scoped(context, routeEnvironment(env, domain));
  if ('blocked' in scope) return scope;
  const engine = await openTofuEngine();
  if ('blocked' in engine) return engine;
  const read = await observed(context, env, scope, engine);
  if ('blocked' in read) return read;
  if (read.native.certificate === 'failed') return { blocked: azureIssuanceFailure };
  return observation(read.native, read.native.serving && await azureDomainDnsReady(read.native.records));
}

// Each pass is a separate saved native plan. Azure validates DNS before accepting a
// hostname and requires the hostname before issuing its certificate. It rejects deletion of a bound certificate.
export function azureDomainStage(owned: Owned, native: AzureDomainObservation, retiring: boolean, dnsReady: boolean): Owned {
  if (retiring) return { hostname: false, bind: false, certificate: owned.certificate && native.attached };
  return { hostname: native.attached || dnsReady,
    certificate: native.certificate !== 'absent' || native.attached && dnsReady,
    bind: owned.bind || native.attached && native.certificate === 'issued' && !native.serving && dnsReady };
}

export async function planAzureDomain(context: AzureEngineContext, params: EnginePlanParams, engine: OpenTofuEngine, teardown = false,
  observations: Record<string, CloudDomainObservation> = {}) {
  const env = params.spec.environments[params.environmentName]!;
  const saved = azureDomainBindings(azureBinding(context.environment));
  const desired = teardown ? [] : environmentDomains(env).map(route => route.domain);
  const domains = [...new Set([...saved.map(b => b.scope.domain).filter(d => !desired.includes(d)), ...desired])];
  const partitions = new Set(domains.map(domain => targetState(context, env, domain).environmentId));
  for (const [environmentId, remote] of retainedPartitions(context)) {
    if (partitions.has(environmentId)) continue;
    const checked = await engine.inspectState({ backend: azureDomainBackend, configuration: { files: {}, resources: {} },
      state: { ...context.state, environmentId }, auth: context.auth, project: raw => {
        const root = (raw as { values?: { root_module?: { resources?: unknown[]; child_modules?: unknown[] } } }).values?.root_module;
        return !root?.resources?.length && !root?.child_modules?.length;
      } });
    if (!checked.ok || !checked.present && remote || checked.present && !checked.value) return { blocked: ['The Azure domain partition still has an unverified hostname identity. Restore its reviewed environment binding before removing the app.'] };
  }
  const reads = freshReads();
  for (const domain of domains) {
    const prior = saved.find(b => b.scope.domain === domain);
    const retiring = !desired.includes(domain);
    const route = retiring ? env : routeEnvironment(env, domain);
    const scope = scoped(context, route, prior?.scope);
    if ('blocked' in scope) {
      if (prior) return { blocked: [scope.blocked] };
      observations[domain] = scope;
      continue; // Let infrastructure create the new app before reading its ingress.
    }
    if (!retiring && prior && !isDeepStrictEqual(scoped(context, route), scope))
      return { blocked: ['Retire the existing Azure hostname before changing its service or validation method.'] };
    const read = await observed(context, env, scope, engine, reads);
    const result = await planAzureHostname(context, params, engine, scope, prior, read, teardown, retiring, observations);
    if (result) return result;
  }
}

async function planAzureHostname(context: AzureEngineContext, params: EnginePlanParams, engine: OpenTofuEngine, scope: AzureDomainScope,
  prior: AzureDomainBinding | undefined, read: Awaited<ReturnType<typeof observed>>, teardown: boolean, retiring: boolean,
  observations: Record<string, CloudDomainObservation>) {
  if ('blocked' in read) return { blocked: [read.blocked] };
  if (retiring && !await azureDomainRouteRetired(scope.domain, read.native)) return { blocked: ['Public DNS still points to the Azure ingress or its route is unknown. Keep the hostname until the change propagates.'] };
  if (!retiring && read.native.certificate === 'failed') return { blocked: [azureIssuanceFailure] };
  const managedDns = hasPublishedDomainDns(context.environment, cloudDomainDnsOwner('azure', scope.domain), scope.domain);
  const dnsReady = !retiring && managedDns && await azureDomainDnsReady(read.native.records);
  if (!retiring) observations[scope.domain] = observation(read.native, dnsReady);
  if (!retiring && !dnsReady) return; // The DNS engine owns the next reviewed step.
  const desired = azureDomainStage(read.owned, read.native, retiring, dnsReady);
  if (!Object.values(desired).some(Boolean) && !Object.values(read.owned).some(Boolean) && !prior) return;
  if (!retiring && read.owned.bind && !read.native.serving && read.native.certificate === 'issued') {
    // An action resource holds no observable binding property. Removing its local witness first allows an exact reviewed retry.
    desired.bind = false;
  }
  const planId = randomUUID();
  const state = targetState(context, params.spec.environments[params.environmentName]!, scope.domain);
  const planned = await engine.plan({ backend: azureDomainBackend, configuration: azureDomainConfiguration(scope, context.connection, desired, read.native.siblings),
    auth: context.auth, state, planId });
  if (!planned.ok) return { blocked: [redactEngineOutput(planned.error, context.auth.redact)] };
  if (planned.blockers.length) return { blocked: planned.blockers };
  if (!planned.actions.some(a => a.type !== 'noop')) {
    if (!retiring || !prior) return;
    if (read.native.attached || read.native.certificate !== 'absent') return { blocked: ['Azure is still releasing the hostname and certificate. Plan again after removal completes.'] };
    // A previous interrupted apply may have removed the resources before clearing the local receipt.
    planned.actions.push({ id: 'azure-domain-forget:' + scope.domain, type: 'update', resource: { kind: 'domain', name: scope.domain, provider: 'azure' },
      verified: true, metadata: { operation: 'azureDomainForget' }, reason: 'Release the saved hostname identity after verifying the attachment and certificate are absent.' });
  }
  const review: AzureDomainReview = { scope, fingerprint: read.native.fingerprint, teardown, retiring,
    perHostname: state.environmentId !== azureDomainState(context.state).environmentId, owned: read.owned };
  return recordEnginePlan({ projectId: params.project.id, environmentId: context.environment.id, environmentName: params.environmentName,
    specRevision: params.specRevision, actions: planned.actions, warnings: [], engine: { planId, state: context.state, azureDomain: review,
      azure: { subscriptionId: context.connection.subscriptionId, resourceGroup: context.connection.resourceGroup, prefix: context.prefix } } });
}

export async function applyAzureDomain(ctx: CommandContext, context: AzureEngineContext, params: EnginePlanParams & { planId: string; confirmActions: string[] },
  enginePlanId: string, review: AzureDomainReview, engine: OpenTofuEngine, executor: ConvergeExecutor) {
  const { scope, retiring, teardown } = review;
  const env = params.spec.environments[params.environmentName]!;
  const state = azureDomainState(context.state, review.perHostname ? scope.domain : undefined);
  function prior() { return azureDomainBindings(azureBinding(context.environment)).find(b => b.scope.domain === scope.domain); }
  async function check() {
    context.environment = ctx.repos.environments.findById(context.environment.id) ?? context.environment;
    const declared = environmentDomains(env).some(route => route.domain === scope.domain);
    const saved = prior();
    const expected = retiring ? saved && scoped(context, env, saved.scope) : declared && scoped(context, routeEnvironment(env, scope.domain));
    if (!isDeepStrictEqual(expected, scope) || (teardown || !declared) !== retiring
      || !isDeepStrictEqual(targetState(context, env, scope.domain), state) || cloudDomainRemovalPending(context.environment, env, teardown))
      return 'The reviewed Azure hostname or DNS retirement changed. Review a fresh plan.';
    const read = await observed(context, env, scope, engine);
    if ('blocked' in read) return read.blocked;
    if (retiring && !await azureDomainRouteRetired(scope.domain, read.native)) return 'Public DNS still points to this Azure ingress or cannot be verified. Keep the reviewed hostname.';
    if (read.native.fingerprint !== review.fingerprint || review.owned && !isDeepStrictEqual(read.owned, review.owned))
      return 'Azure hostname, certificate or ingress evidence changed after review. Plan again.';
    if (!retiring && (!hasPublishedDomainDns(context.environment, cloudDomainDnsOwner('azure', scope.domain), scope.domain) || !await azureDomainDnsReady(read.native.records)))
      return 'The reviewed traffic and verification records have not propagated. Plan again after DNS is ready.';
    return read.native;
  }
  function save(value: AzureDomainBinding | undefined) {
    const current = ctx.repos.environments.findById(context.environment.id) ?? context.environment;
    const binding = azureBindingToSave(current);
    if (review.perHostname) {
      const domains = { ...binding.domains };
      if (value) domains[scope.domain] = value;
      else delete domains[scope.domain];
      binding.domains = domains;
    } else binding.domain = value;
    ctx.repos.environments.updatePlatformBindings(current.id, { azure: binding });
  }
  const result = await executor.execute({ planRunId: params.planId, currentSpecRevision: params.specRevision, confirmActions: params.confirmActions,
    handler: async action => {
      const verified = await check();
      if (typeof verified === 'string' || action.metadata?.operation !== 'azureDomainForget' || action.id !== 'azure-domain-forget:' + scope.domain || !retiring) return { success: false, status: 'blocked', message: typeof verified === 'string' ? verified : 'Unrecognized Azure domain operation.' };
      save(undefined);
      return { success: true, message: 'Azure confirmed removal of the hostname and its certificate.' };
    },
    segmentHandler: async (segment, members) => {
      const verified = await check();
      if (typeof verified === 'string') return { outcomes: {}, diagnostics: [verified] };
      const addresses = members.flatMap(member => engineSegmentOf(member)?.addresses ?? []);
      save({ ...prior(), scope });
      const applied = await engine.apply({ backend: azureDomainBackend, auth: context.auth, state, planId: enginePlanId,
        segment: { ...segment, addresses }, approvedAddresses: addresses });
      const after = await readAzureDomain(context.tokens, scope, context.shared.label, azureDomainBindings(azureBinding(context.environment)).map(b => b.scope));
      for (const member of members) {
        const metadata = engineSegmentOf(member);
        for (const address of metadata?.addresses ?? []) {
          if (applied.outcomes[address] !== 'succeeded') continue;
          const destroy = (metadata?.operations?.[address] ?? member.type) === 'destroy';
          if (!('blocked' in after) && isDeepStrictEqual(verified.siblings, after.siblings) && (address === AZURE_HOSTNAME && after.attached !== destroy
            || address === AZURE_CERTIFICATE && (destroy ? after.certificate === 'absent' : after.certificate === 'issued')
            || address === AZURE_SNI && (destroy || after.serving))) continue;
          applied.outcomes[address] = 'unknown';
          applied.diagnostics.push('Azure has not confirmed the reviewed hostname or certificate change. Plan again to inspect its current status.');
        }
      }
      if (!('blocked' in after) && retiring && !after.attached && after.certificate === 'absent' && addresses.every(a => applied.outcomes[a] === 'succeeded')) save(undefined);
      else if (!('blocked' in after) && after.certificateCreatedAt && applied.outcomes[AZURE_CERTIFICATE] === 'succeeded')
        save({ scope, certificateCreatedAt: after.certificateCreatedAt });
      return { ...applied, diagnostics: applied.diagnostics.map(line => redactEngineOutput(line, context.auth.redact)) };
    } });
  return { kind: 'executed' as const, envName: params.environmentName, result };
}
