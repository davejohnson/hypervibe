import { afterEach, expect, it, vi } from 'vitest';
import { applyAzureDomain, planAzureDomain, type AzureDomainReview } from '../azure-domain.js';
import * as azure from '../../adapters/providers/azure/azure-domain.client.js';
import { AZURE_CERTIFICATE, AZURE_HOSTNAME, AZURE_SNI, azureCertificateId, type AzureDomainScope } from '../../adapters/providers/azure/tofu/azure-domain.config.js';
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
  const native: azure.AzureDomainObservation = { identity: 'source', ingressHostname: 'demo.azurecontainerapps.io', environmentIp: '20.1.2.3', records: [], fingerprint: 'reviewed', serving: false, attached: false, certificate: 'absent' };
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
