import { afterEach, expect, it, vi } from 'vitest';
import { applyAzureDomain, azureDomainPartitions, azureDomainState, planAzureDomain, type AzureDomainReview } from '../azure-domain.js';
import * as azure from '../../adapters/providers/azure/azure-domain.client.js';
import { AZURE_CERTIFICATE, AZURE_HOSTNAME, AZURE_SNI, azureCertificateId, type AzureDomainScope } from '../../adapters/providers/azure/tofu/azure-domain.config.js';
import { isAzureDomainPartition } from '../../adapters/providers/project-engine-state.js';
import type { ProjectStateBinding } from '../../domain/spec/project-engine-state.js';
import type { OpenTofuEngine } from '../../adapters/engine/opentofu/engine.js';
import type { AzureEngineContext } from '../infrastructure-engine-azure.js';
import type { EnginePlanParams } from '../cloud-engines.js';
import * as dns from '../dns-engine.js';
import * as shared from '../engine-shared.js';
import { ConvergeExecutor, planRunDocumentSchema } from '../../domain/plan/converge.executor.js';
import type { PlanAction } from '../../domain/plan/plan.types.js';
import type { CommandContext } from '../context.js';

afterEach(() => vi.restoreAllMocks());

it('reviews each Azure hostname transition and stops a saved apply when the original app changes', async () => {
  const domain = 'site.example.com';
  const rg = '/subscriptions/sub/resourceGroups/rg/providers/Microsoft.App/';
  const app = { serviceId: rg + 'containerApps/hv-test-web', resourceType: 'container-app', workloadKind: 'web',
    resourceCreatedAt: '2026-11-01T00:00:00Z', managedEnvironmentId: rg + 'managedEnvironments/hv-shared-apps', ownerEnvironmentId: 'e1', region: 'eastus' };
  const c = { connection: { subscriptionId: 'sub', resourceGroup: 'rg' }, state: { provider: 'azure', projectId: 'p', environmentId: 'e1', partition: 'environment' },
    environment: { id: 'e1', platformBindings: { services: { web: app } } }, prefix: 'hv-test', legacyNames: false,
    auth: { redact: [] }, shared: { appsEnvironmentId: app.managedEnvironmentId, label: 'testing' } } as unknown as AzureEngineContext;
  const env = { domain, dns: { zone: { name: 'example.com' } }, hosting: { provider: 'azure' }, services: { web: { workloadKind: 'web' } } };
  const params = { project: { id: 'p' }, environmentName: 'test', specRevision: 1, spec: { environments: { test: env } } } as unknown as EnginePlanParams;
  const scope: AzureDomainScope = { owner: 'e1', domain, service: 'web', appId: app.serviceId, appCreatedAt: app.resourceCreatedAt, environmentId: app.managedEnvironmentId, validation: 'CNAME' };
  const native: azure.AzureDomainObservation = { identity: 'source', siblings: [], ingressHostname: 'demo.azurecontainerapps.io', environmentIp: '20.1.2.3', records: [], fingerprint: 'reviewed', serving: false, attached: false, certificate: 'absent' };
  vi.spyOn(azure, 'readAzureDomain').mockImplementation(async () => native);
  vi.spyOn(azure, 'azureDomainDnsReady').mockResolvedValue(true);
  vi.spyOn(azure, 'azureDomainRouteRetired').mockResolvedValue(true);
  vi.spyOn(dns, 'hasPublishedDomainDns').mockReturnValue(true);
  let review: AzureDomainReview | undefined;
  vi.spyOn(shared, 'recordEnginePlan').mockImplementation(input => {
    review = input.engine.azureDomain as AzureDomainReview;
    expect(planRunDocumentSchema.safeParse({ kind: 'hv_plan', scope: 'infrastructure-engine', environmentName: 'test', specRevision: 1, observedFingerprint: null,
      actions: input.actions, unmanaged: [], warnings: [], engine: input.engine }).success).toBe(true);
    return { planRunId: 'plan', environmentName: 'test', specRevision: 1, actions: input.actions, warnings: [], confirmActions: [] };
  });
  const rows = new Map<string, object>();
  const planned: string[][] = [];
  const plan = vi.fn(async (input: { configuration: { files: Record<string, unknown> } }) => {
    const doc = input.configuration.files['domain.tf.json'] as { resource: Record<string, Record<string, unknown>> };
    const desired = Object.entries(doc.resource).flatMap(([type, entries]) => Object.keys(entries).map(name => type + '.' + name));
    const changed = [...desired.filter(address => !rows.has(address)), ...[...rows.keys()].filter(address => !desired.includes(address))];
    planned.push(changed);
    const engineSegment = { id: 'opentofu:test', engine: 'opentofu', engineVersion: '1.13.9', providerVersions: {},
      configurationDigest: 'abc', planDigest: 'abc', addresses: changed };
    return { ok: true, blockers: [], actions: changed.map(address => ({ id: 'change:' + address, type: rows.has(address) ? 'destroy' : 'create',
      resource: { kind: 'domain', name: domain, provider: 'azure' }, reason: 'Azure provider change', verified: true, metadata: { engineSegment } })) };
  });
  const apply = vi.fn();
  const engine = { plan, apply, inspectState: async (input: { project: (state: unknown) => unknown }) => ({ ok: true, present: true,
    value: input.project({ values: { root_module: { resources: [...rows].map(([address, values]) => ({ address, values })) } } }) }) } as unknown as OpenTofuEngine;
  const first = await planAzureDomain(c, params, engine);
  expect(planned.at(-1)).toEqual([AZURE_HOSTNAME]);
  expect(review?.scope).toEqual(scope);
  const approved = (first as { actions: PlanAction[] }).actions;
  const probe = { repos: { environments: { findById: () => c.environment } } } as unknown as CommandContext;
  vi.spyOn(ConvergeExecutor.prototype, 'execute').mockImplementation(async input => {
    const result = await input.segmentHandler!(approved[0]!.metadata!.engineSegment as never, approved, { applyRunId: 'run' });
    expect(result.diagnostics).toEqual([expect.stringMatching(/changed after review/)]);
    return { success: false, receipts: [] };
  });
  native.fingerprint = 'different';
  await applyAzureDomain(probe, c, { ...params, planId: 'plan', confirmActions: [] }, 'test', review!, engine, new ConvergeExecutor());
  expect(apply).not.toHaveBeenCalled();
  rows.set(AZURE_HOSTNAME, { id: app.serviceId + '/customDomainName/' + domain, container_app_id: app.serviceId, name: domain });
  c.environment.platformBindings.azure = { domain: { scope } };
  native.attached = true;
  await planAzureDomain(c, params, engine);
  expect(planned.at(-1)).toEqual([AZURE_CERTIFICATE]);
  rows.set(AZURE_CERTIFICATE, { id: azureCertificateId(scope), subject_name: domain });
  native.certificate = 'issued';
  await planAzureDomain(c, params, engine);
  expect(planned.at(-1)).toEqual([AZURE_SNI]);
  rows.set(AZURE_SNI, { resource_id: app.serviceId });
  native.serving = true;
  expect(await planAzureDomain(c, params, engine)).toBeUndefined();
  await planAzureDomain(c, params, engine, true);
  expect(planned.at(-1)).toEqual([AZURE_HOSTNAME, AZURE_SNI]);
  rows.delete(AZURE_HOSTNAME);
  rows.delete(AZURE_SNI);
  native.attached = native.serving = false;
  await planAzureDomain(c, params, engine, true);
  expect(planned.at(-1)).toEqual([AZURE_CERTIFICATE]);
});

it('reads each declared Azure hostname on its selected service and keeps one plan-local observation per route', async () => {
  const rg = '/subscriptions/sub/resourceGroups/rg/providers/Microsoft.App/';
  const environmentId = rg + 'managedEnvironments/shared';
  const service = (name: string) => ({ serviceId: rg + 'containerApps/hv-test-' + name, resourceType: 'container-app', workloadKind: 'web',
    resourceCreatedAt: '2026-11-01T00:00:00Z', managedEnvironmentId: environmentId, ownerEnvironmentId: 'e1', region: 'eastus' });
  const dnsSpec = { zone: { name: 'example.com' } };
  const env = { domain: 'example.com', domainService: 'site', dns: dnsSpec, domains: [
    { domain: 'www.example.com', dns: dnsSpec, service: 'site' }, { domain: 'api.example.com', dns: dnsSpec, service: 'api' }],
    hosting: { provider: 'azure' }, services: { site: { workloadKind: 'web' }, api: { workloadKind: 'web' } } };
  const context = { connection: { subscriptionId: 'sub', resourceGroup: 'rg' }, state: { provider: 'azure', projectId: 'p', environmentId: 'e1', partition: 'environment' },
    environment: { id: 'e1', platformBindings: { services: { site: service('site'), api: service('api') } } }, prefix: 'hv-test', legacyNames: false,
    auth: { redact: [] }, shared: { appsEnvironmentId: environmentId, label: 'testing' } } as unknown as AzureEngineContext;
  const params = { project: { id: 'p' }, environmentName: 'test', specRevision: 1, spec: { environments: { test: env } } } as unknown as EnginePlanParams;
  const read = vi.spyOn(azure, 'readAzureDomain').mockImplementation(async (_tokens, scope) => ({
    identity: scope.appId, ingressHostname: scope.service, environmentIp: '20.1.2.3', records: [], fingerprint: 'saved',
    serving: false, attached: false, certificate: 'absent', siblings: [],
  }));
  vi.spyOn(dns, 'hasPublishedDomainDns').mockReturnValue(false);
  const inspect = vi.fn(async (_input: { state: { environmentId: string } }) => ({ ok: true, present: false }));
  const observations = {};
  expect(await planAzureDomain(context, params, { inspectState: inspect } as unknown as OpenTofuEngine, false, observations)).toBeUndefined();
  expect(Object.keys(observations).sort()).toEqual(['api.example.com', 'example.com', 'www.example.com']);
  expect(read.mock.calls.map(([, s]) => [s.domain, s.service, s.validation])).toEqual([
    ['example.com', 'site', 'HTTP'], ['www.example.com', 'site', 'CNAME'], ['api.example.com', 'api', 'CNAME']]);
  const partitions = inspect.mock.calls.map(([input]) => input.state.environmentId);
  expect(partitions[0]).toBe('e1-domain');
  expect(new Set(partitions).size).toBe(3);
  const transfer = azureDomainPartitions(context, params.spec.environments.test!);
  expect(transfer.map(p => p.environmentId)).toEqual(partitions);
  const binding = { project: 'p', environment: 'e1', store: { provider: 'azure' } } as ProjectStateBinding;
  expect(transfer.every(p => isAzureDomainPartition(p, binding))).toBe(true);
  expect(isAzureDomainPartition({ ...transfer[1]!, environmentId: partitions[1] + 'f' }, binding)).toBe(false);
});

it('retires only the removed hostname partition after a primary route is moved into the additional list', async () => {
  const rg = '/subscriptions/sub/resourceGroups/rg/providers/Microsoft.App/';
  const app = { serviceId: rg + 'containerApps/hv-test-web', resourceType: 'container-app', workloadKind: 'web',
    resourceCreatedAt: '2026-11-01T00:00:00Z', managedEnvironmentId: rg + 'managedEnvironments/shared', ownerEnvironmentId: 'e1', region: 'eastus' };
  const scope = (domain: string): AzureDomainScope => ({ domain, owner: 'e1', service: 'web', appId: app.serviceId, appCreatedAt: app.resourceCreatedAt,
    environmentId: app.managedEnvironmentId, validation: domain === 'example.com' ? 'HTTP' : 'CNAME' });
  const apex = scope('example.com'), www = scope('www.example.com'), removed = scope('old.example.com');
  const env = { domain: www.domain, dns: { zone: { name: 'example.com' } }, domains: [{ domain: apex.domain, dns: { zone: { name: 'example.com' } } }],
    hosting: { provider: 'azure' }, services: { web: { workloadKind: 'web' } } };
  const context = { connection: { subscriptionId: 'sub', resourceGroup: 'rg' }, state: { provider: 'azure', projectId: 'p', environmentId: 'e1', partition: 'environment' },
    environment: { id: 'e1', platformBindings: { services: { web: app }, azure: { domain: { scope: apex },
      domains: { [www.domain]: { scope: www }, [removed.domain]: { scope: removed } } } } }, prefix: 'hv-test', legacyNames: false,
    auth: { redact: [] }, shared: { appsEnvironmentId: app.managedEnvironmentId, label: 'testing' } } as unknown as AzureEngineContext;
  const params = { project: { id: 'p' }, environmentName: 'test', specRevision: 1, spec: { environments: { test: env } } } as unknown as EnginePlanParams;
  const expected = azureDomainState(context.state, removed.domain);
  const plan = vi.fn(async () => ({ ok: true, actions: [], blockers: [] }));
  let restored = false;
  const inspectState = vi.fn(async (input: { state: typeof expected; project: (s: unknown) => unknown }) => {
    if (input.state.environmentId === expected.environmentId && !restored) return { ok: true, present: false };
    const sibling = input.state.environmentId === expected.environmentId ? removed : input.state.environmentId === 'e1-domain' ? apex : www;
    return { ok: true, present: true, value: input.project({ values: { root_module: { resources: [
      { address: AZURE_HOSTNAME, values: { id: app.serviceId + '/customDomainName/' + sibling.domain, name: sibling.domain, container_app_id: app.serviceId } },
    ] } } }) };
  });
  const apply = vi.fn();
  const engine = { plan, inspectState, apply } as unknown as OpenTofuEngine;
  const native = vi.spyOn(azure, 'readAzureDomain').mockResolvedValue({ attached: false, certificate: 'absent', identity: 'released', fingerprint: 'fp',
    records: [], siblings: [apex, www].map(s => ({ name: s.domain, bindingType: 'Disabled' })), serving: false, ingressHostname: 'origin.example.net', environmentIp: '20.1.2.3' });
  vi.spyOn(azure, 'azureDomainRouteRetired').mockResolvedValue(true);
  let review!: AzureDomainReview;
  vi.spyOn(shared, 'recordEnginePlan').mockImplementation(input => {
    review = input.engine.azureDomain as AzureDomainReview;
    return { planRunId: 'plan', environmentName: 'test', specRevision: 1, actions: input.actions, warnings: [], confirmActions: [] };
  });
  const result = await planAzureDomain(context, params, engine);
  if (!result || 'blocked' in result) throw Error('Expected reviewed hostname retirement');
  expect(result.actions.map(a => a.id)).toEqual(['azure-domain-forget:' + removed.domain]);
  expect(review).toMatchObject({ scope: removed, perHostname: true, retiring: true });
  expect(inspectState.mock.calls.map(([input]) => input.state.environmentId)).toEqual([expected.environmentId, 'e1-domain', azureDomainState(context.state, www.domain).environmentId]);
  const ctx = { repos: { environments: { findById: () => context.environment,
    updatePlatformBindings: (_id: string, patch: object) => Object.assign(context.environment.platformBindings, patch) } } } as unknown as CommandContext;
  vi.spyOn(ConvergeExecutor.prototype, 'execute').mockImplementation(async input => {
    restored = true;
    expect(await input.handler(result.actions[0]!, { applyRunId: 'stale' })).toMatchObject({ success: false, status: 'blocked' });
    restored = false;
    expect(await input.handler(result.actions[0]!, { applyRunId: 'run' })).toMatchObject({ success: true });
    return { success: true, receipts: [] };
  });
  await applyAzureDomain(ctx, context, { ...params, planId: 'plan', confirmActions: [] }, 'engine-plan', review, engine, new ConvergeExecutor());
  expect(native).toHaveBeenCalledTimes(3);
  expect(apply).not.toHaveBeenCalled();
  expect(context.environment.platformBindings.azure).toMatchObject({ domain: { scope: apex }, domains: { [www.domain]: { scope: www } } });
  expect(Object.keys((context.environment.platformBindings.azure as { domains: object }).domains)).toEqual([www.domain]);
});

it('requires an acknowledged DNS publication on the exact hostname before requesting its Azure certificate', () => {
  const domain = 'shop.example.com';
  const owner = dns.cloudDomainDnsOwner('azure', domain);
  const recorded = { version: 1, zone: {}, recordsEncrypted: 'private', ownersEncrypted: 'private', configurationEncrypted: 'private',
    ownerDomains: { [owner]: domain }, ownedOwners: [owner] };
  const envWith = (record: object) => ({ platformBindings: { ['dnsEngine_' + owner]: record } }) as AzureEngineContext['environment'];
  expect(dns.hasPublishedDomainDns(envWith(recorded), owner, domain)).toBe(true);
  expect(dns.hasPublishedDomainDns(envWith(recorded), owner, 'other.example.com')).toBe(false);
  expect(dns.hasPublishedDomainDns(envWith({ ...recorded, attempt: { owner } }), owner, domain)).toBe(false);
  expect(dns.hasPublishedDomainDns(envWith({ ...recorded, ownedOwners: [] }), owner, domain)).toBe(false);
});
