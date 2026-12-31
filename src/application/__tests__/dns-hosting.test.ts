import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerImperativeFixtureProvider, unregisterImperativeFixtureProvider } from '../../test/imperative-fixture-provider.js';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { createCommandContext } from '../context.js';
import { createCommandRegistry } from '../commands.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import { environmentSpecSchema, projectSpecSchema } from '../../domain/spec/spec.schema.js';
import type { ObservedState } from '../../domain/ports/observe.port.js';
import type { IProviderLifecycleAdapter } from '../../domain/ports/provider.port.js';
import { ConvergeExecutor } from '../../domain/plan/converge.executor.js';
import { planHostedDns, applyDnsPlan, persistDnsPlanBatch } from '../dns-hosting.js';
import * as dnsModule from '../dns-engine.js';
import { configurationDigest } from '../../adapters/engine/opentofu/workspace.js';
import { OPENTOFU_VERSION } from '../../adapters/engine/opentofu/versions.js';
import { matchingRunEngineFiles } from '../../adapters/storage/local-review-engine.js';
import * as cloudDomain from '../cloud-domain.js';
import * as cloudEngines from '../cloud-engines.js';
import { diffEnvironment } from '../../domain/plan/diff.engine.js';
import { parseHostingBindings } from '../../domain/ports/hosting.port.js';
import { executePlanApply } from '../apply-plan.js';
import { PlanService } from '../../domain/plan/plan.service.js';
import type { PlanAction } from '../../domain/plan/plan.types.js';
import { DOMAIN_RETARGET_OPERATION } from '../../domain/services/domain-attach-policy.js';
import '../providers.js';

beforeAll(() => { registerImperativeFixtureProvider('fixture-imperative'); });
afterAll(() => { unregisterImperativeFixtureProvider('fixture-imperative'); });

const dns = vi.hoisted(() => ({ prepare: vi.fn(), execute: vi.fn(), reconcile: vi.fn(), owned: vi.fn(() => false) }));
const absence = vi.hoisted(() => vi.fn());
vi.mock('../dns-absence.js', () => ({ verifyDnsTrafficAbsent: absence }));
vi.mock('../dns-engine.js', async importOriginal => ({ ...await importOriginal<typeof import('../dns-engine.js')>(),
  prepareDnsEnginePlan: dns.prepare, executeDnsEngineSegment: dns.execute,
  executeDnsOwnershipReconciliation: dns.reconcile, hasOwnedDnsRecords: dns.owned }));
let directory: string;
beforeEach(() => {
  SqliteAdapter.resetInstance();
  directory = mkdtempSync(path.join(tmpdir(), 'hypervibe-dns-hosting-'));
  SqliteAdapter.getInstance(path.join(directory, 'test.db')).migrate();
  dns.prepare.mockReset(); dns.execute.mockReset(); dns.reconcile.mockReset(); dns.owned.mockReset(); dns.owned.mockReturnValue(false);
  absence.mockReset(); absence.mockResolvedValue({ ready: true, zoneFingerprint: 'exact-zone-fingerprint', connectionId: 'cf-1' });
});
afterEach(() => { vi.restoreAllMocks(); SqliteAdapter.resetInstance(); rmSync(directory, { recursive: true, force: true }); });

function fixture() {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'dns-hosting', defaultPlatform: 'fixture-imperative' });
  const environment = ctx.repos.environments.create({ projectId: project.id, name: 'production', platformBindings: {
    provider: 'fixture-imperative', projectId: 'rp-1', environmentId: 're-1', services: { web: { serviceId: 'rs-1', customDomains: ['app.example.com'] } },
    domainDns: { name: 'app.example.com', providerDomainId: 'rd-1', serviceName: 'web', serviceId: 'rs-1', environmentId: 're-1', records: [] },
  } });
  const environmentSpec = environmentSpecSchema.parse({ hosting: { provider: 'fixture-imperative' }, domain: 'app.example.com',
    services: { web: {} }, dns: { provider: 'cloudflare', zone: { id: 'zone-1', name: 'example.com', accountId: 'account-1' } } });
  const spec = projectSpecSchema.parse({ version: 1, project: 'dns-hosting', environments: { production: environmentSpec } });
  const observed = { provider: 'fixture-imperative', projectId: 'rp-1', environmentId: 're-1', projectExists: true,
    completeness: { project: 'complete', environment: 'complete', services: 'complete' },
    services: [{ name: 'web', externalId: 'rs-1', workloadKind: 'web', status: 'running', config: {}, envVarKeys: [], envVarHashes: {}, customDomains: ['app.example.com'],
      customDomainStatus: { 'app.example.com': { providerDomainId: 'rd-1', providerVerified: false,
        dnsRecords: [{ name: 'app.example.com', type: 'DNS_RECORD_TYPE_CNAME', value: 'web.up.railway.app.', purpose: 'DNS_RECORD_PURPOSE_TRAFFIC_ROUTE' }] } } }],
    observedAt: new Date().toISOString(), databases: [], partial: false, warnings: [],
  } as ObservedState;
  const segment = { id: 'opentofu:dns-plan-1', engine: 'opentofu' as const, planDigest: 'plan-digest', configurationDigest: 'config-digest', engineVersion: '1.13.9', providerVersions: {} };
  const descriptor = { version: 1 as const, planId: 'dns-plan-1', segment,
    state: { provider: 'dns-cloudflare', projectId: project.id, environmentId: environment.id, partition: 'environment' as const },
    zone: { provider: 'cloudflare' as const, zoneId: 'zone-1', zoneName: 'example.com', scope: { accountId: 'account-1' } },
    owner: 'hosting-domain', domain: 'app.example.com', connectionId: 'cf-1', zoneFingerprint: 'zone-fingerprint', payloadEncrypted: 'encrypted' };
  const actions = [{ id: 'dns:record', type: 'create' as const, resource: { kind: 'domain' as const, name: 'app.example.com CNAME', provider: 'dns-cloudflare' },
    verified: true, reason: 'Create reviewed DNS', metadata: { operation: 'dnsEngine', engineSegment: { ...segment, addresses: ['cloudflare_dns_record.app'] } } }];
  dns.prepare.mockResolvedValue({ descriptor, actions, ready: false });
  dns.execute.mockResolvedValue({ outcomes: { 'cloudflare_dns_record.app': 'succeeded' }, diagnostics: [] });
  const adapter = { name: 'fixture-imperative', observe: vi.fn(async () => observed) } as unknown as IProviderLifecycleAdapter;
  vi.spyOn(ctx.adapterFactory, 'getProviderAdapter').mockResolvedValue({ success: true, adapter });
  return { ctx, project, environment, spec, observed, descriptor, actions };
}

function cancelFixture() {
  const f = fixture();
  f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { domainDns: {
    ...parseHostingBindings(f.environment).domainDns, dnsStagePending: true, dnsSelection: f.spec.environments.production!.dns,
  } });
  f.spec.environments.production = environmentSpecSchema.parse({ ...f.spec.environments.production, domain: undefined, dns: undefined });
  const current = f.ctx.repos.environments.findById(f.environment.id)!;
  const actions = diffEnvironment({ spec: f.spec.environments.production, envName: 'production', observed: f.observed,
    local: { projectExists: true, environmentExists: true, services: [], components: [], bindings: parseHostingBindings(current) },
    customDomainManagement: 'managed' }).actions.filter(action => action.resource.kind === 'domain');
  return { ...f, actions };
}

function retargetFixture(managed = true) {
  const f = fixture();
  const old = parseHostingBindings(f.environment);
  f.ctx.repos.environments.updatePlatformBindings(f.environment.id, {
    services: { worker: { serviceId: 'rs-1', customDomains: ['app.example.com'] }, web: { serviceId: 'rs-2', customDomains: [] } },
    domainDns: { ...old.domainDns, serviceName: 'worker', zoneId: 'zone-1', records: [
      { id: 'old-record', name: 'app.example.com', type: 'CNAME', target: 'web.up.railway.app' },
    ] },
    ...(managed ? { dnsEngine: { version: 1, zone: f.descriptor.zone, recordsEncrypted: 'records', ownersEncrypted: 'owners',
      configurationEncrypted: 'configuration', ownedOwners: ['hosting-domain'] } } : {}),
  });
  f.spec.environments.production = environmentSpecSchema.parse({ ...f.spec.environments.production,
    services: { worker: { workloadKind: 'worker', public: false }, web: { workloadKind: 'web', public: true } } });
  f.observed.services[0]!.name = 'worker';
  f.observed.services[0]!.workloadKind = 'worker';
  f.observed.services.push({ ...f.observed.services[0]!, name: 'web', externalId: 'rs-2', workloadKind: 'web',
    customDomains: [], customDomainStatus: {} });
  dns.owned.mockImplementation((environment?: unknown) => Boolean((environment as typeof f.environment | undefined)?.platformBindings
    && ((environment as typeof f.environment).platformBindings as { dnsEngine?: { ownedOwners?: string[] } }).dnsEngine?.ownedOwners?.includes('hosting-domain')));
  const current = f.ctx.repos.environments.findById(f.environment.id)!;
  const actions = diffEnvironment({ spec: f.spec.environments.production, envName: 'production', observed: f.observed,
    local: { projectExists: true, environmentExists: true, services: [], components: [], bindings: parseHostingBindings(current) },
    customDomainManagement: 'managed', customDomainRetarget: 'managed' }).actions.filter(action => action.resource.kind === 'domain');
  const engineActions: PlanAction[] = f.actions.map(action => ({ ...action, type: 'destroy', requiresConfirm: true, reason: 'Remove the old hosting DNS contribution' }));
  dns.prepare.mockResolvedValue({ descriptor: f.descriptor, actions: engineActions, ready: false });
  return { ...f, actions, engineActions };
}

function applyOrdinaryPlan(f: Pick<ReturnType<typeof fixture>, 'ctx' | 'project' | 'environment' | 'spec' | 'observed'>, actions: PlanAction[]) {
  vi.spyOn(PlanService.prototype, 'preflight').mockReturnValue([]);
  vi.spyOn(PlanService.prototype, 'providerPreflight').mockReturnValue([]);
  vi.spyOn(PlanService.prototype, 'projectPreflight').mockReturnValue([]);
  vi.spyOn(PlanService.prototype, 'observeEnvironment').mockResolvedValue({ observed: f.observed, warnings: [] });
  const plan = f.ctx.repos.runs.create({ projectId: f.project.id, environmentId: f.environment.id, type: 'plan',
    plan: { kind: 'hv_plan', environmentName: 'production', specRevision: 1, observedFingerprint: null, actions } });
  return executePlanApply(f.ctx, { ...f, specRevision: 1, planId: plan.id, confirmActions: actions.map(action => action.id) });
}

it('completes a requirement the host names relative to the zone, and no other name', async () => {
  const f = fixture();
  f.observed.services[0]!.customDomainStatus!['app.example.com']!.dnsRecords = [
    { name: 'app.example.com', type: 'DNS_RECORD_TYPE_CNAME', value: 'web.up.railway.app.', purpose: 'DNS_RECORD_PURPOSE_TRAFFIC_ROUTE' },
    { name: '_railway-verify.app', type: 'DNS_RECORD_TYPE_TXT', value: 'railway-verify=abc', purpose: 'DNS_RECORD_PURPOSE_VERIFICATION' },
    { name: 'elsewhere', type: 'DNS_RECORD_TYPE_TXT', value: 'x', purpose: 'DNS_RECORD_PURPOSE_VERIFICATION' },
  ];
  await planHostedDns(f.ctx, { ...f, environmentName: 'production', specRevision: 1 });
  expect(dns.prepare.mock.calls[0]![0].records.map((record: { name: string }) => record.name))
    .toEqual(['app.example.com', '_railway-verify.app.example.com', 'elsewhere']);
});

describe('hosting DNS saved-plan boundary', () => {
  it.each([false, true])('keeps a 0.1.53 DNS review tied to its original settings (sibling edit=%s)', async changed => {
    const f = fixture();
    f.spec.environments.staging = environmentSpecSchema.parse({ hosting: { provider: 'fixture-imperative' }, services: { web: {} } });
    const store = new SpecStore();
    const initial = store.replace(f.project, f.spec);
    // The 0.1.53 envelope did not attest to verification of the serving attachment.
    const run = f.ctx.repos.runs.create({ projectId: f.project.id, environmentId: f.environment.id, type: 'plan', plan: {
      kind: 'hv_plan', scope: 'dns-engine', environmentName: 'production', specRevision: 1, observedFingerprint: null,
      actions: f.actions.map(action => ({ ...action, requiresConfirm: true })),
      dns: { descriptor: f.descriptor, source: { kind: 'hosting-domain', provider: 'fixture-imperative', projectId: 'rp-1',
        environmentId: 're-1', serviceName: 'web', serviceId: 'rs-1', providerDomainId: 'rd-1', domain: 'app.example.com',
        dnsRequirementsFingerprint: 'f76b019b7112baccc6eedd3154d51de2da7681c7e6cdb9d682baa457c55423d0', remove: false } },
    } });
    f.ctx.repos.runs.updateStatus(run.id, 'succeeded');
    const current = changed ? store.merge(f.project, { environments: { staging: { services: { web: { startCommand: 'npm run staging' } } } } }) : initial;
    const result = await executePlanApply(f.ctx, { project: f.project, spec: current.spec, specRevision: current.revision,
      planId: run.id, confirmActions: ['dns:record'] });
    expect(result).toMatchObject({ kind: 'executed', result: { success: !changed } });
    expect(dns.execute).toHaveBeenCalledTimes(changed ? 0 : 1);
  });

  it.each(['staging service', 'production TTL', 'reverted TTL', 'new account', 'staging route', 'adoption', 'shared domain',
    'lost verification', 'missing approval', 'concurrent edit', 'first edit during observation', 'missing revision'] as const)(
    'checks the dependencies of an existing DNS approval after a settings edit (%s)', async change => {
      const f = fixture();
      const commands = createCommandRegistry(f.ctx);
      const store = new SpecStore();
      f.spec.environments.staging = environmentSpecSchema.parse({ hosting: { provider: 'fixture-imperative' }, services: { web: {} } });
      const initial = store.replace(f.project, f.spec);
      const status = f.observed.services[0]!.customDomainStatus!['app.example.com']!;
      status.providerVerified = true;
      dns.prepare.mockResolvedValue({ descriptor: f.descriptor, ready: false,
        actions: f.actions.map(action => ({ ...action, type: 'update', requiresConfirm: true,
          metadata: { ...action.metadata, ...(change === 'adoption' && { engineAdopt: true }) } })) });
      const planned = await planHostedDns(f.ctx, { ...f, environmentName: 'production', specRevision: initial.revision, requireVerified: true });
      if (!planned || 'blocked' in planned) throw Error('Expected a saved DNS plan');
      expect(planned.confirmActions).toEqual(['dns:record']);
      const edited = structuredClone(initial.spec);
      edited.environments.staging.services.web.startCommand = 'npm run staging';
      if (change === 'staging route') edited.environments.staging.domain = 'staging.example.com';
      if (change === 'new account') edited.environments.production.dns = {
        provider: 'cloudflare', zone: { id: 'zone-1', name: 'example.com', accountId: 'account-2' },
      };
      if (change === 'production TTL' || change === 'reverted TTL') edited.environments.production.dns!.ttl = 600;
      if (change !== 'first edit during observation') expect(store.replace(f.project, edited).revision).toBeGreaterThan(initial.revision);
      if (change === 'reverted TTL') store.replace(f.project, initial.spec);
      if (change === 'lost verification') status.providerVerified = false;
      if (change === 'shared domain') f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { edgeDomainShared: { generation: '1' } });
      if (change === 'missing revision') SqliteAdapter.getInstance().getDb().prepare(
        'DELETE FROM project_specs WHERE project_id = ? AND revision = ?').run(f.project.id, initial.revision);
      if (change === 'concurrent edit' || change === 'first edit during observation') {
        const provider = await f.ctx.adapterFactory.getProviderAdapter('fixture-imperative', f.project);
        vi.mocked(provider.adapter!.observe!).mockImplementationOnce(async () => {
          store.merge(f.project, { environments: { production: { dns: { ttl: 900 } } } });
          return f.observed;
        });
      }
      const apply = () => commands.execute('hv_apply', { project: f.project.name, planId: planned.planRunId,
        confirmActions: change === 'missing approval' ? [] : planned.confirmActions });
      const result = await apply();
      if (change === 'staging service') {
        expect(result, JSON.stringify(result.error)).toMatchObject({ ok: true, data: { applied: true } });
        expect(dns.execute).toHaveBeenCalledWith(expect.objectContaining({ descriptor: f.descriptor }));
        await apply();
        expect(dns.execute).toHaveBeenCalledOnce();
      } else {
        expect(JSON.stringify(result)).toMatch(change === 'lost verification' ? /no longer verified/
          : change === 'missing approval' ? /requires explicit confirmation/i : /spec (has )?changed/i);
        expect(dns.execute).not.toHaveBeenCalled();
      }
    });

  it.each(['verification', 'binding'])('rechecks independent hosting DNS before apply after loss of %s', async change => {
    const f = fixture();
    const status = f.observed.services[0]!.customDomainStatus!['app.example.com']!;
    status.providerVerified = true;
    const planned = await planHostedDns(f.ctx, { ...f, environmentName: 'production', specRevision: 1, requireVerified: true });
    if (!planned || 'blocked' in planned) throw Error('Expected DNS plan');
    if (change === 'verification') status.providerVerified = false;
    else f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { services: { web: { serviceId: 'rs-2' } } });
    expect(await applyDnsPlan(f.ctx, { ...f, specRevision: 1, planId: planned.planRunId, confirmActions: planned.confirmActions }))
      .toMatchObject({ kind: 'blocked', reason: expect.stringContaining(change === 'verification' ? 'no longer verified' : 'service binding changed') });
    expect(dns.execute).not.toHaveBeenCalled();
  });

  it('stages owned DNS removal without replacing the reviewed service retarget action', async () => {
    const f = retargetFixture();
    expect(f.actions[0]).toMatchObject({ type: 'replace', requiresConfirm: true, metadata: { operation: DOMAIN_RETARGET_OPERATION } });
    const planned = await planHostedDns(f.ctx, { ...f, environmentName: 'production', specRevision: 1 });
    if (!planned || 'blocked' in planned) throw Error('Expected staged DNS removal');
    expect(dns.prepare).toHaveBeenCalledWith(expect.objectContaining({ remove: true, records: [], owner: 'hosting-domain' }));
    expect(planned.confirmActions).toEqual(['dns:record']);
    expect(f.actions[0]).toMatchObject({ type: 'replace', metadata: { operation: DOMAIN_RETARGET_OPERATION } });
    expect(dns.execute).not.toHaveBeenCalled();
  });

  it('leaves a confirmed retarget intact after engine DNS removal', async () => {
    const f = retargetFixture();
    const current = f.ctx.repos.environments.findById(f.environment.id)!;
    f.ctx.repos.environments.updatePlatformBindings(current.id, {
      domainDns: { ...parseHostingBindings(current).domainDns, dnsEngineRemoved: true },
      dnsEngine: { ...(current.platformBindings as { dnsEngine: object }).dnsEngine, ownedOwners: [] },
    });
    f.actions[0]!.metadata!.previousDomain = parseHostingBindings(f.ctx.repos.environments.findById(current.id)).domainDns;
    dns.prepare.mockResolvedValue({ descriptor: f.descriptor, actions: [], ready: true });
    expect(await planHostedDns(f.ctx, { ...f, environmentName: 'production', specRevision: 1 })).toBeNull();
    expect(f.actions[0]).toMatchObject({ type: 'replace', metadata: { operation: DOMAIN_RETARGET_OPERATION } });
    expect(dns.prepare).not.toHaveBeenCalled();
  });

  it('retains the hosting retry when the exact old attachment is already absent after DNS removal', async () => {
    const f = retargetFixture();
    const current = f.ctx.repos.environments.findById(f.environment.id)!;
    f.ctx.repos.environments.updatePlatformBindings(current.id, {
      domainDns: { ...parseHostingBindings(current).domainDns, dnsEngineRemoved: true },
      dnsEngine: { ...(current.platformBindings as { dnsEngine: object }).dnsEngine, ownedOwners: [] },
    });
    f.observed.services[0]!.customDomains = [];
    f.observed.services[0]!.customDomainStatus = {};
    f.actions[0]!.metadata!.previousDomain = parseHostingBindings(f.ctx.repos.environments.findById(current.id)).domainDns;
    expect(await planHostedDns(f.ctx, { ...f, environmentName: 'production', specRevision: 1 })).toBeNull();
    expect(f.actions[0]).toMatchObject({ type: 'replace', metadata: { operation: DOMAIN_RETARGET_OPERATION } });
    expect(dns.prepare).not.toHaveBeenCalled();
  });

  it('preserves an unrelated blocked domain action instead of treating old DNS readiness as authorization', async () => {
    const f = fixture();
    const actions: PlanAction[] = [{ id: 'domain:app.example.com', type: 'update', resource: { kind: 'domain', name: 'app.example.com', provider: 'fixture-imperative' },
      reason: 'Unknown destination', verified: false, metadata: { blockedReason: 'domain_target_identity_unknown' } }];
    dns.prepare.mockResolvedValue({ descriptor: f.descriptor, actions: [], ready: true });
    expect(await planHostedDns(f.ctx, { ...f, actions, environmentName: 'production', specRevision: 1 })).toBeNull();
    expect(actions[0]?.metadata).toEqual({ blockedReason: 'domain_target_identity_unknown' });
    expect(dns.prepare).not.toHaveBeenCalled();
  });

  it('requires explicit adoption before removing a legacy domain with no engine ownership', async () => {
    const f = retargetFixture(false);
    expect(await planHostedDns(f.ctx, { ...f, environmentName: 'production', specRevision: 1 }))
      .toMatchObject({ blocked: [expect.stringMatching(/adopt/i)] });
    expect(dns.prepare).not.toHaveBeenCalled();
    expect(parseHostingBindings(f.ctx.repos.environments.findById(f.environment.id)).domainDns?.dnsEngineRemoved).toBeUndefined();
  });

  it.each(['destination-binding', 'destination-observation', 'old-binding', 'spec-target'])('rejects retarget DNS apply after %s changes', async drift => {
    const f = retargetFixture();
    const planned = await planHostedDns(f.ctx, { ...f, environmentName: 'production', specRevision: 1 });
    if (!planned || 'blocked' in planned) throw Error('Expected staged DNS removal');
    const current = f.ctx.repos.environments.findById(f.environment.id)!;
    const bindings = parseHostingBindings(current);
    if (drift === 'destination-binding') f.ctx.repos.environments.updatePlatformBindings(current.id, { services: { ...bindings.services, web: { serviceId: 'replacement' } } });
    if (drift === 'destination-observation') f.observed.services[1]!.externalId = 'replacement';
    if (drift === 'old-binding') f.ctx.repos.environments.updatePlatformBindings(current.id, { domainDns: { ...bindings.domainDns, records: [] } });
    if (drift === 'spec-target') f.spec.environments.production!.services.web!.public = false;
    expect(await applyDnsPlan(f.ctx, { ...f, specRevision: 1, planId: planned.planRunId, confirmActions: planned.confirmActions }))
      .toHaveProperty('kind', 'blocked');
    expect(dns.execute).not.toHaveBeenCalled();
  });

  it('records removal only after the saved engine stage succeeds and relinquishes its exact ownership', async () => {
    const f = retargetFixture();
    const planned = await planHostedDns(f.ctx, { ...f, environmentName: 'production', specRevision: 1 });
    if (!planned || 'blocked' in planned) throw Error('Expected staged DNS removal');
    dns.execute.mockImplementation(async () => {
      const current = f.ctx.repos.environments.findById(f.environment.id)!;
      f.ctx.repos.environments.updatePlatformBindings(current.id, { dnsEngine: { ...(current.platformBindings as { dnsEngine: object }).dnsEngine, ownedOwners: [] } });
      return { outcomes: { 'cloudflare_dns_record.app': 'succeeded' }, diagnostics: [] };
    });
    expect(await applyDnsPlan(f.ctx, { ...f, specRevision: 1, planId: planned.planRunId, confirmActions: planned.confirmActions }))
      .toMatchObject({ kind: 'executed', result: { success: true } });
    expect(parseHostingBindings(f.ctx.repos.environments.findById(f.environment.id)).domainDns)
      .toMatchObject({ serviceName: 'worker', providerDomainId: 'rd-1', dnsEngineRemoved: true });
    expect(dns.execute).toHaveBeenCalledOnce();
  });

  it.each(['still-owned', 'missing-state', 'unreadable-state'])('does not release the hosting claim when engine removal leaves %s', async state => {
    const f = retargetFixture();
    const planned = await planHostedDns(f.ctx, { ...f, environmentName: 'production', specRevision: 1 });
    if (!planned || 'blocked' in planned) throw Error('Expected staged DNS removal');
    dns.execute.mockImplementation(async () => {
      if (state !== 'still-owned') f.ctx.repos.environments.updatePlatformBindings(f.environment.id,
        { dnsEngine: state === 'missing-state' ? undefined : { version: 1 } });
      return { outcomes: { 'cloudflare_dns_record.app': 'succeeded' }, diagnostics: [] };
    });
    expect(await applyDnsPlan(f.ctx, { ...f, specRevision: 1, planId: planned.planRunId, confirmActions: planned.confirmActions }))
      .toMatchObject({ kind: 'executed', result: { success: false } });
    expect(parseHostingBindings(f.ctx.repos.environments.findById(f.environment.id)).domainDns?.dnsEngineRemoved).not.toBe(true);
  });

  it('does not transfer a removal receipt to a different hosting attachment created during DNS execution', async () => {
    const f = retargetFixture();
    const planned = await planHostedDns(f.ctx, { ...f, environmentName: 'production', specRevision: 1 });
    if (!planned || 'blocked' in planned) throw Error('Expected staged DNS removal');
    dns.execute.mockImplementation(async () => {
      const current = f.ctx.repos.environments.findById(f.environment.id)!;
      f.ctx.repos.environments.updatePlatformBindings(current.id, {
        domainDns: { ...parseHostingBindings(current).domainDns, providerDomainId: 'replacement' },
        dnsEngine: { ...(current.platformBindings as { dnsEngine: object }).dnsEngine, ownedOwners: [] },
      });
      return { outcomes: { 'cloudflare_dns_record.app': 'succeeded' }, diagnostics: [] };
    });
    expect(await applyDnsPlan(f.ctx, { ...f, specRevision: 1, planId: planned.planRunId, confirmActions: planned.confirmActions }))
      .toMatchObject({ kind: 'executed', result: { success: false } });
    expect(parseHostingBindings(f.ctx.repos.environments.findById(f.environment.id)).domainDns?.dnsEngineRemoved).not.toBe(true);
  });

  it('requires separate confirmation for the saved DNS removal', async () => {
    const f = retargetFixture();
    const planned = await planHostedDns(f.ctx, { ...f, environmentName: 'production', specRevision: 1 });
    if (!planned || 'blocked' in planned) throw Error('Expected staged DNS removal');
    await applyDnsPlan(f.ctx, { ...f, specRevision: 1, planId: planned.planRunId, confirmActions: [] });
    expect(dns.execute).not.toHaveBeenCalled();
    expect(parseHostingBindings(f.ctx.repos.environments.findById(f.environment.id)).domainDns?.dnsEngineRemoved).not.toBe(true);
  });

  it('adopts explicitly selected legacy records in a separate stage before planning their removal', async () => {
    const f = retargetFixture(false);
    f.spec.environments.production!.dns!.adoptRecords = [{ id: 'old-record', name: 'app.example.com', type: 'CNAME', values: ['web.up.railway.app'] }];
    dns.prepare.mockResolvedValue({ descriptor: f.descriptor, actions: f.engineActions.map(action => ({ ...action, type: 'update' })), ready: false });
    const adoption = await planHostedDns(f.ctx, { ...f, environmentName: 'production', specRevision: 1 });
    if (!adoption || 'blocked' in adoption) throw Error('Expected explicit DNS adoption');
    expect(dns.prepare).toHaveBeenLastCalledWith(expect.objectContaining({ remove: false, records: [expect.objectContaining({ values: ['web.up.railway.app'] })] }));
    dns.execute.mockImplementation(async () => {
      f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { dnsEngine: { version: 1, zone: f.descriptor.zone,
        recordsEncrypted: 'records', ownersEncrypted: 'owners', configurationEncrypted: 'configuration', ownedOwners: ['hosting-domain'] } });
      return { outcomes: { 'cloudflare_dns_record.app': 'succeeded' }, diagnostics: [] };
    });
    await applyDnsPlan(f.ctx, { ...f, specRevision: 1, planId: adoption.planRunId, confirmActions: adoption.confirmActions });
    const current = f.ctx.repos.environments.findById(f.environment.id)!;
    expect(parseHostingBindings(current).domainDns?.dnsEngineRemoved).toBe(false);
    f.actions[0]!.metadata!.previousDomain = parseHostingBindings(current).domainDns;
    dns.prepare.mockResolvedValue({ descriptor: f.descriptor, actions: f.engineActions, ready: false });
    expect(await planHostedDns(f.ctx, { ...f, environmentName: 'production', specRevision: 1 })).not.toHaveProperty('blocked');
    expect(dns.prepare).toHaveBeenLastCalledWith(expect.objectContaining({ remove: true, records: [] }));
  });

  it('moves the hosting owner only between separately reviewed DNS removal and creation plans', async () => {
    const f = retargetFixture();
    const current = () => f.ctx.repos.environments.findById(f.environment.id)!;
    const domainActions = () => diffEnvironment({ spec: f.spec.environments.production!, envName: 'production', observed: f.observed,
      local: { projectExists: true, environmentExists: true, services: [], components: [], bindings: parseHostingBindings(current()) },
      customDomainManagement: 'managed', customDomainRetarget: 'managed' }).actions.filter(action => action.resource.kind === 'domain');
    const newRecords = [{ name: 'app.example.com', type: 'CNAME', value: 'new-web.up.railway.app' }];
    const detach = vi.fn(async () => {
      f.observed.services[0]!.customDomains = [];
      f.observed.services[0]!.customDomainStatus = {};
      return { success: true, message: 'Removed exact old attachment' };
    });
    const attach = vi.fn(async () => {
      f.observed.services[1]!.customDomains = ['app.example.com'];
      f.observed.services[1]!.customDomainStatus = { 'app.example.com': { providerDomainId: 'rd-2', providerVerified: false, dnsRecords: newRecords } };
      return { success: true, message: 'New attachment awaits DNS', data: { customDomainId: 'rd-2', providerVerified: false, dnsRecords: newRecords } };
    });
    vi.mocked(f.ctx.adapterFactory.getProviderAdapter).mockResolvedValue({ success: true,
      adapter: { name: 'fixture-imperative', capabilities: { supportsObserve: true }, observe: async () => f.observed,
        detachCustomDomain: detach, attachCustomDomain: attach } as unknown as IProviderLifecycleAdapter });
    const removal = await planHostedDns(f.ctx, { ...f, actions: domainActions(), environmentName: 'production', specRevision: 1 });
    if (!removal || 'blocked' in removal) throw Error('Expected saved old DNS removal');
    dns.execute.mockImplementation(async () => {
      f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { dnsEngine: { ...(current().platformBindings as { dnsEngine: object }).dnsEngine, ownedOwners: [] } });
      return { outcomes: { 'cloudflare_dns_record.app': 'succeeded' }, diagnostics: [] };
    });
    await applyDnsPlan(f.ctx, { ...f, specRevision: 1, planId: removal.planRunId, confirmActions: removal.confirmActions });
    expect(detach).not.toHaveBeenCalled();
    expect(attach).not.toHaveBeenCalled();
    const move = domainActions();
    expect(await planHostedDns(f.ctx, { ...f, actions: move, environmentName: 'production', specRevision: 1 })).toBeNull();
    expect(move[0]).toMatchObject({ type: 'replace', metadata: { operation: DOMAIN_RETARGET_OPERATION } });
    await applyOrdinaryPlan(f, move);
    expect(detach).toHaveBeenCalledExactlyOnceWith({ projectId: 'rp-1', environmentId: 're-1', serviceId: 'rs-1', domain: 'app.example.com', customDomainId: 'rd-1' });
    expect(attach).toHaveBeenCalledOnce();
    expect(parseHostingBindings(current()).domainDns).toMatchObject({ serviceName: 'web', serviceId: 'rs-2', providerDomainId: 'rd-2', dnsStagePending: true });
    expect(dns.execute).toHaveBeenCalledOnce();
    const nextSegment = { ...f.descriptor.segment, id: 'opentofu:dns-plan-2' };
    dns.prepare.mockResolvedValue({ descriptor: { ...f.descriptor, planId: 'dns-plan-2', segment: nextSegment }, ready: false,
      actions: f.engineActions.map(action => ({ ...action, type: 'create', metadata: { ...action.metadata,
        engineSegment: { ...nextSegment, addresses: ['cloudflare_dns_record.app'] } } })) });
    const creation = await planHostedDns(f.ctx, { ...f, actions: domainActions(), environmentName: 'production', specRevision: 1 });
    if (!creation || 'blocked' in creation) throw Error('Expected saved new DNS creation');
    expect(dns.prepare).toHaveBeenLastCalledWith(expect.objectContaining({ remove: false, records: [expect.objectContaining({ values: ['new-web.up.railway.app'] })] }));
    dns.execute.mockImplementation(async () => {
      f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { dnsEngine: { ...(current().platformBindings as { dnsEngine: object }).dnsEngine, ownedOwners: ['hosting-domain'] } });
      return { outcomes: { 'cloudflare_dns_record.app': 'succeeded' }, diagnostics: [] };
    });
    await applyDnsPlan(f.ctx, { ...f, specRevision: 1, planId: creation.planRunId, confirmActions: creation.confirmActions });
    expect(parseHostingBindings(current()).domainDns).toMatchObject({ providerDomainId: 'rd-2', dnsStagePending: false, dnsEngineRemoved: false });
    f.observed.services[1]!.customDomainStatus!['app.example.com']!.providerVerified = true;
    dns.prepare.mockResolvedValue({ descriptor: f.descriptor, actions: [], ready: true });
    const verified = domainActions();
    expect(await planHostedDns(f.ctx, { ...f, actions: verified, environmentName: 'production', specRevision: 1 })).toBeNull();
    expect(verified[0]).toMatchObject({ type: 'noop', metadata: { operation: 'domainDnsReady', serviceId: 'rs-2' } });
    expect(detach).toHaveBeenCalledOnce();
    expect(attach).toHaveBeenCalledOnce();
    expect(dns.execute).toHaveBeenCalledTimes(2);
  });

  it('persists the exact prepared segment from a fresh native hosting attachment', async () => {
    const f = fixture();
    const planned = await planHostedDns(f.ctx, { ...f, environmentName: 'production', specRevision: 1 });
    expect(planned && !('blocked' in planned)).toBe(true);
    if (!planned || 'blocked' in planned) throw Error('Expected DNS plan');
    const saved = new ConvergeExecutor().loadPlan(planned.planRunId);
    expect(saved).not.toHaveProperty('error');
    expect(saved).toMatchObject({ document: { scope: 'dns-engine', dns: { descriptor: f.descriptor } } });
    expect(dns.prepare).toHaveBeenCalledWith(expect.objectContaining({ owner: 'hosting-domain', records: [expect.objectContaining({
      name: 'app.example.com', type: 'CNAME', values: ['web.up.railway.app'], ttl: 300,
    })] }));
    expect(dns.execute).not.toHaveBeenCalled();
  });

  it('rejects a same-name service with a different native hosting identity before engine planning', async () => {
    const f = fixture();
    f.observed.services[0]!.externalId = 'different-service';
    expect(await planHostedDns(f.ctx, { ...f, environmentName: 'production', specRevision: 1 })).toHaveProperty('blocked');
    expect(dns.prepare).not.toHaveBeenCalled();
  });

  it('executes the saved segment once without preparing a new plan inside apply', async () => {
    const f = fixture();
    const planned = await planHostedDns(f.ctx, { ...f, environmentName: 'production', specRevision: 1 });
    if (!planned || 'blocked' in planned) throw Error('Expected DNS plan');
    dns.prepare.mockClear();
    const applied = await applyDnsPlan(f.ctx, { ...f, specRevision: 1, planId: planned.planRunId, confirmActions: [] });
    expect(applied).toMatchObject({ kind: 'executed', result: { success: true } });
    expect(dns.execute).toHaveBeenCalledOnce();
    expect(dns.execute).toHaveBeenCalledWith(expect.objectContaining({ descriptor: f.descriptor }));
    expect(dns.prepare).not.toHaveBeenCalled();
  });

  it('blocks DNS apply when the exact hosting attachment requirements change after review', async () => {
    const f = fixture();
    const planned = await planHostedDns(f.ctx, { ...f, environmentName: 'production', specRevision: 1 });
    if (!planned || 'blocked' in planned) throw Error('Expected DNS plan');
    f.observed.services[0]!.customDomainStatus!['app.example.com']!.dnsRecords![0]!.value = 'different.up.railway.app';
    expect(await applyDnsPlan(f.ctx, { ...f, specRevision: 1, planId: planned.planRunId, confirmActions: [] })).toHaveProperty('kind', 'blocked');
    expect(dns.execute).not.toHaveBeenCalled();
  });

  it('dispatches an explicit ownership reconciliation without running or replanning infrastructure', async () => {
    const f = fixture();
    dns.prepare.mockResolvedValue({ descriptor: f.descriptor, ready: false, actions: [{
      id: 'dns-reconcile:hosting-domain', type: 'update', verified: true,
      resource: { kind: 'domain', name: 'app.example.com', provider: 'dns-cloudflare' },
      reason: 'Observe native absence and reconcile local ownership', metadata: { operation: 'dnsOwnershipReconcile' },
    }] });
    dns.reconcile.mockResolvedValue({ success: true, message: 'Fresh DNS evidence reconciled' });
    const planned = await planHostedDns(f.ctx, { ...f, environmentName: 'production', specRevision: 1 });
    if (!planned || 'blocked' in planned) throw Error('Expected DNS reconciliation plan');
    dns.prepare.mockClear();
    expect(await applyDnsPlan(f.ctx, { ...f, specRevision: 1, planId: planned.planRunId, confirmActions: [] }))
      .toMatchObject({ kind: 'executed', result: { success: true } });
    expect(dns.reconcile).toHaveBeenCalledOnce();
    expect(dns.reconcile).toHaveBeenCalledWith(expect.objectContaining({ descriptor: f.descriptor }));
    expect(dns.execute).not.toHaveBeenCalled();
    expect(dns.prepare).not.toHaveBeenCalled();
  });

  it('preserves readiness uncertainty without reattaching an already owned domain', async () => {
    const f = fixture();
    dns.prepare.mockResolvedValue({ descriptor: f.descriptor, actions: [], ready: true });
    const actions = [{ id: 'domain:app.example.com', type: 'update' as const, resource: { kind: 'domain' as const, name: 'app.example.com', provider: 'fixture-imperative' }, reason: 'pending', verified: true }];
    expect(await planHostedDns(f.ctx, { ...f, actions, environmentName: 'production', specRevision: 1 })).toBeNull();
    expect(actions[0]).toMatchObject({ type: 'update', metadata: { operation: 'domainDnsReady', dnsEngineReady: true } });
    expect(dns.execute).not.toHaveBeenCalled();
  });

  it('plans cancellation of a fresh attachment only after exact traffic DNS absence', async () => {
    const f = fixture();
    const selection = f.spec.environments.production!.dns;
    f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { domainDns: {
      ...parseHostingBindings(f.environment).domainDns, dnsStagePending: true, dnsSelection: selection,
    } });
    f.spec.environments.production = environmentSpecSchema.parse({ ...f.spec.environments.production, domain: undefined, dns: undefined });
    const environment = f.ctx.repos.environments.findById(f.environment.id)!;
    const actions = diffEnvironment({ spec: f.spec.environments.production, envName: 'production', observed: f.observed,
      local: { projectExists: true, environmentExists: true, services: [], components: [], bindings: parseHostingBindings(environment) },
      customDomainManagement: 'managed' }).actions.filter(action => action.resource.kind === 'domain');
    expect(await planHostedDns(f.ctx, { ...f, actions, environmentName: 'production', specRevision: 1 })).toBeNull();
    expect(actions[0]).toMatchObject({ type: 'destroy', requiresConfirm: true,
      metadata: { dnsCancellationVerified: true, dnsCancellationProof: { zoneFingerprint: 'exact-zone-fingerprint', connectionId: 'cf-1' } } });
    expect(actions[0]?.metadata).not.toHaveProperty('blockedReason');
    expect(absence).toHaveBeenCalledWith(expect.objectContaining({ domain: 'app.example.com',
      zone: { provider: 'cloudflare', zoneId: 'zone-1', zoneName: 'example.com', scope: { accountId: 'account-1' } } }));
    expect(dns.prepare).not.toHaveBeenCalled();
  });

  it.each(['Traffic DNS remains at this hostname.', 'DNS absence is unknown.'])('preserves a cancelled fresh claim when %s', async reason => {
    const f = fixture();
    f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { domainDns: {
      ...parseHostingBindings(f.environment).domainDns, dnsStagePending: true, dnsSelection: f.spec.environments.production!.dns,
    } });
    f.spec.environments.production = environmentSpecSchema.parse({ ...f.spec.environments.production, domain: undefined, dns: undefined });
    absence.mockResolvedValue({ ready: false, reason });
    expect(await planHostedDns(f.ctx, { ...f, environmentName: 'production', specRevision: 1 })).toEqual({ blocked: [reason] });
    expect(dns.prepare).not.toHaveBeenCalled();
  });

  it.each([true, false])('rechecks absence immediately before applying a reviewed cancellation (absent=%s)', async ready => {
    const f = cancelFixture();
    const detachCustomDomain = vi.fn(async () => ({ success: true, message: 'Exact native domain removed' }));
    vi.mocked(f.ctx.adapterFactory.getProviderAdapter).mockResolvedValue({ success: true,
      adapter: { name: 'fixture-imperative', observe: async () => f.observed, detachCustomDomain } as unknown as IProviderLifecycleAdapter });
    expect(await planHostedDns(f.ctx, { ...f, environmentName: 'production', specRevision: 1 })).toBeNull();
    absence.mockClear();
    absence.mockResolvedValue(ready ? { ready: true, zoneFingerprint: 'exact-zone-fingerprint', connectionId: 'cf-1' }
      : { ready: false, reason: 'Traffic DNS appeared after review; preserve the claim.' });
    await applyOrdinaryPlan(f, f.actions);
    expect(absence).toHaveBeenCalledWith(expect.objectContaining({ expected: { zoneFingerprint: 'exact-zone-fingerprint', connectionId: 'cf-1' } }));
    if (ready) {
      expect(detachCustomDomain).toHaveBeenCalledWith({ projectId: 'rp-1', environmentId: 're-1', serviceId: 'rs-1',
        domain: 'app.example.com', customDomainId: 'rd-1' });
      expect(parseHostingBindings(f.ctx.repos.environments.findById(f.environment.id)).domainDns).toBeUndefined();
    } else {
      expect(detachCustomDomain).not.toHaveBeenCalled();
      expect(parseHostingBindings(f.ctx.repos.environments.findById(f.environment.id)).domainDns?.providerDomainId).toBe('rd-1');
    }
    expect(dns.prepare).not.toHaveBeenCalled();
    expect(dns.execute).not.toHaveBeenCalled();
  });

  it('retains the selected DNS scope with a fresh attachment before DNS planning', async () => {
    const f = fixture();
    f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { domainDns: undefined });
    f.observed.services[0]!.customDomains = [];
    f.observed.services[0]!.customDomainStatus = {};
    f.spec.environments.production!.dns!.connectionScope = 'repo:example/app';
    const attachCustomDomain = vi.fn(async () => ({ success: true, message: 'Native attachment created',
      data: { customDomainId: 'rd-new', providerVerified: false, dnsRecords: [] } }));
    vi.mocked(f.ctx.adapterFactory.getProviderAdapter).mockResolvedValue({ success: true,
      adapter: { name: 'fixture-imperative', capabilities: { supportsObserve: true }, observe: async () => f.observed, attachCustomDomain } as unknown as IProviderLifecycleAdapter });
    await applyOrdinaryPlan(f, [{ id: 'domain:app.example.com', type: 'create', verified: true,
      resource: { kind: 'domain', name: 'app.example.com', provider: 'fixture-imperative' }, reason: 'Attach the requested domain',
      metadata: { projectId: 'rp-1', environmentId: 're-1', serviceName: 'web', serviceId: 'rs-1' } }]);
    expect(attachCustomDomain).toHaveBeenCalledOnce();
    expect(parseHostingBindings(f.ctx.repos.environments.findById(f.environment.id)).domainDns).toMatchObject({
      providerDomainId: 'rd-new', dnsStagePending: true, records: [], dnsSelection: {
        provider: 'cloudflare', zone: { id: 'zone-1', name: 'example.com', accountId: 'account-1' }, connectionScope: 'repo:example/app',
      },
    });
    expect(dns.prepare).not.toHaveBeenCalled();
  });

  it('does not infer cancellation authority from an old incomplete DNS binding', async () => {
    const f = fixture();
    f.spec.environments.production = environmentSpecSchema.parse({ ...f.spec.environments.production, domain: undefined, dns: undefined });
    expect(await planHostedDns(f.ctx, { ...f, environmentName: 'production', specRevision: 1 })).toBeNull();
    expect(absence).not.toHaveBeenCalled();
    expect(dns.prepare).not.toHaveBeenCalled();
  });

  it('applies batched multi-hostname DNS plans with independent per-hostname source verification and stops cleanly on failure', async () => {
    const f = fixture();
    const zone = { provider: 'cloudflare' as const, zoneId: 'a'.repeat(32), zoneName: 'example.com', scope: { accountId: 'b'.repeat(32) } };
    const dnsSpec = { provider: 'cloudflare' as const, zone: { id: zone.zoneId, name: zone.zoneName, accountId: zone.scope.accountId } };
    f.spec.environments.production = environmentSpecSchema.parse({
      hosting: { provider: 'aws', region: 'us-east-1' },
      services: { web: { workloadKind: 'web' } },
      domain: 'example.com',
      dns: dnsSpec,
      domains: [{ domain: 'www.example.com', dns: dnsSpec }, { domain: 'env.example.com', dns: dnsSpec }],
    });
    const hostnames = ['example.com', 'www.example.com', 'env.example.com'] as const;
    const entries = hostnames.map((hostname, index) => {
      const owner = dnsModule.cloudDomainDnsOwner('aws', hostname);
      const planId = `batch-plan-${index + 1}`;
      const address = `cloudflare_dns_record.host_${index + 1}`;
      const config = { files: { 'dns.tf.json': { resource: { cloudflare_dns_record: { [`host_${index + 1}`]: { name: hostname } } } } }, resources: {} };
      const planBytes = Buffer.from(`tfplan-${hostname}`);
      const state = dnsModule.dnsEngineState(f.environment, 'cloudflare', owner);
      const planDir = path.join(directory, 'engine', state.provider, state.projectId, state.environmentId, state.partition, 'plans');
      mkdirSync(planDir, { recursive: true });
      writeFileSync(path.join(planDir, `${planId}.config.json`), JSON.stringify(config));
      writeFileSync(path.join(planDir, `${planId}.tfplan`), planBytes);
      const segment = {
        id: `opentofu:${planId}`, engine: 'opentofu' as const,
        planDigest: createHash('sha256').update(planBytes).digest('hex'),
        configurationDigest: configurationDigest(config),
        engineVersion: OPENTOFU_VERSION, providerVersions: { cloudflare: '5.18.0' },
      };
      return {
        address,
        prepared: {
          ready: false,
          actions: [{ id: `dns:${address}`, type: 'update' as const, verified: true, requiresConfirm: true,
            resource: { kind: 'domain' as const, name: `${hostname}. CNAME`, provider: 'dns-cloudflare' },
            reason: `Point ${hostname} to AWS`, metadata: { operation: 'dnsEngine', engineSegment: { ...segment, addresses: [address] } } }],
          descriptor: { version: 1 as const, planId, segment, state, zone, owner, domain: hostname,
            connectionId: 'cf-conn', zoneFingerprint: 'zone-fp', payloadEncrypted: `cipher-${index + 1}` },
        },
        source: { kind: 'cloud-domain', provider: 'aws', domain: hostname, operation: 'attach', fingerprint: `fp-${hostname}` },
      };
    });
    const saved = persistDnsPlanBatch(f.ctx, { project: f.project, environment: f.environment, environmentName: 'production', specRevision: 1,
      entries: entries.map(({ prepared, source }) => ({ prepared, source })) });
    if ('blocked' in saved) throw Error(saved.blocked.join(' '));
    expect(saved.actions).toHaveLength(3);
    expect(saved.confirmActions).toHaveLength(3);

    const storedRun = f.ctx.repos.runs.findById(saved.planRunId)!;
    expect(matchingRunEngineFiles(directory, f.project.id, storedRun.plan as Record<string, unknown>)).toBe(true);
    const secondState = entries[1]!.prepared.descriptor.state;
    const secondPlanPath = path.join(directory, 'engine', secondState.provider, secondState.projectId, secondState.environmentId, secondState.partition, 'plans', `${entries[1]!.prepared.descriptor.planId}.tfplan`);
    writeFileSync(secondPlanPath, Buffer.from('tampered'));
    expect(matchingRunEngineFiles(directory, f.project.id, storedRun.plan as Record<string, unknown>)).toBe(false);

    const verified: string[] = [];
    vi.spyOn(cloudEngines, 'cloudEngineFor').mockReturnValue({ observeDomain: vi.fn() } as unknown as ReturnType<typeof cloudEngines.cloudEngineFor>);
    vi.spyOn(cloudDomain, 'verifyCloudDomainDns').mockImplementation(async (_ctx, _params, descriptor) => {
      verified.push(descriptor.domain);
      return undefined;
    });
    const executedDomains: string[] = [];
    dns.execute.mockImplementation(async ({ descriptor, members }) => {
      executedDomains.push(descriptor.domain);
      const address = (members[0]!.metadata!.engineSegment as { addresses: string[] }).addresses[0]!;
      return { outcomes: { [address]: 'succeeded' }, diagnostics: [] };
    });
    const applied = await applyDnsPlan(f.ctx, { project: f.project, spec: f.spec, specRevision: 1, planId: saved.planRunId, confirmActions: saved.confirmActions });
    expect(applied).toMatchObject({ kind: 'executed', result: { success: true } });
    expect(verified).toEqual(['example.com', 'www.example.com', 'env.example.com']);
    expect(executedDomains).toEqual(['example.com', 'www.example.com', 'env.example.com']);

    const secondSaved = persistDnsPlanBatch(f.ctx, { project: f.project, environment: f.environment, environmentName: 'production', specRevision: 1,
      entries: entries.map(({ prepared, source }) => ({ prepared, source })) });
    if ('blocked' in secondSaved) throw Error(secondSaved.blocked.join(' '));
    verified.length = 0;
    executedDomains.length = 0;
    vi.spyOn(cloudDomain, 'verifyCloudDomainDns').mockImplementation(async (_ctx, _params, descriptor) => {
      verified.push(descriptor.domain);
      return descriptor.domain === 'www.example.com' ? 'www.example.com changed after review' : undefined;
    });
    const partial = await applyDnsPlan(f.ctx, { project: f.project, spec: f.spec, specRevision: 1, planId: secondSaved.planRunId, confirmActions: secondSaved.confirmActions });
    expect(partial).toMatchObject({ kind: 'executed', result: { success: false } });
    expect(verified).toEqual(['example.com', 'www.example.com']);
    expect(executedDomains).toEqual(['example.com']);
    if (partial.kind === 'executed') {
      expect(partial.result.receipts.map(r => r.status)).toEqual(['succeeded', 'failed', 'aborted']);
    }
  });

  it('preserves an already-verified legacy Railway domain without environment.dns when the domain action is noop', async () => {
    const f = fixture();
    const legacySpec = environmentSpecSchema.parse({
      hosting: { provider: 'fixture-imperative' },
      domain: 'app.example.com',
      services: { web: {} },
    });
    const spec = projectSpecSchema.parse({ version: 1, project: 'dns-hosting', environments: { production: legacySpec } });
    f.ctx.repos.environments.updatePlatformBindings(f.environment.id, {
      provider: 'fixture-imperative', projectId: 'rp-1', environmentId: 're-1',
      services: { web: { serviceId: 'rs-1', customDomains: ['app.example.com'] } },
      domainDns: { name: 'app.example.com', proxied: true, providerDomainId: 'rd-1', serviceName: 'web', serviceId: 'rs-1', environmentId: 're-1' },
    });
    f.observed.services[0]!.customDomainStatus!['app.example.com'] = {
      providerDomainId: 'rd-1',
      providerVerified: true,
      dnsConfigured: true,
      certificateStatus: 'CERTIFICATE_STATUS_TYPE_VALID',
      dnsRecords: [{ name: 'app.example.com', type: 'DNS_RECORD_TYPE_CNAME', value: 'web.up.railway.app.', purpose: 'DNS_RECORD_PURPOSE_TRAFFIC_ROUTE' }],
    };
    const env = f.ctx.repos.environments.findById(f.environment.id)!;
    const webService = f.ctx.repos.services.create({ projectId: f.project.id, name: 'web', buildConfig: {}, envVarSpec: {} });
    const diff = diffEnvironment({
      spec: legacySpec,
      envName: 'production',
      observed: f.observed,
      local: {
        projectExists: true,
        environmentExists: true,
        services: [webService],
        components: [],
        bindings: parseHostingBindings(env),
      },
      customDomainManagement: 'managed',
    });
    const domainAction = diff.actions.find(action => action.id === 'domain:app.example.com');
    expect(domainAction?.type).toBe('noop');

    dns.prepare.mockResolvedValue({ actions: [], ready: false, blocked: ['Choose the DNS provider and exact zone in environment.dns. Hosting does not choose DNS, and existing records are never adopted by name.'] });

    // 1. Untouched, verified legacy Railway domain without environment.dns must not block ordinary plans.
    expect(await planHostedDns(f.ctx, {
      project: f.project, spec, environmentName: 'production', specRevision: 1, observed: f.observed, actions: diff.actions,
    })).toBeNull();
    expect(dns.prepare).not.toHaveBeenCalled();

    // 2. Explicit domain adoption still routes through the DNS engine.
    expect(await planHostedDns(f.ctx, {
      project: f.project, spec, environmentName: 'production', specRevision: 1, observed: f.observed, actions: diff.actions, adoptTrafficOnly: true,
    })).toHaveProperty('blocked');
    expect(dns.prepare).toHaveBeenCalledTimes(1);

    // 3. A non-noop (unverified) domain still routes through the DNS engine.
    const unverifiedActions: PlanAction[] = diff.actions.map(action =>
      action.id === 'domain:app.example.com' ? { ...action, type: 'update' } : action);
    expect(await planHostedDns(f.ctx, {
      project: f.project, spec, environmentName: 'production', specRevision: 1, observed: f.observed, actions: unverifiedActions,
    })).toHaveProperty('blocked');
    expect(dns.prepare).toHaveBeenCalledTimes(2);

    // 4. Once environment.dns is declared, the DNS engine still runs even on noop.
    expect(await planHostedDns(f.ctx, {
      project: f.project, spec: f.spec, environmentName: 'production', specRevision: 1, observed: f.observed, actions: diff.actions,
    })).toHaveProperty('blocked');
    expect(dns.prepare).toHaveBeenCalledTimes(3);

    // 5. Maintenance stage plans omit domain actions and must not trigger DNS planning (with or without environment.dns).
    const maintenanceActions: PlanAction[] = [
      {
        id: 'maintenance:production:edge',
        type: 'update',
        resource: { kind: 'maintenance', name: 'app.example.com', provider: 'cloudflare' },
        verified: true,
        requiresConfirm: true,
        reason: 'Serve a verified maintenance response while production is paused',
        metadata: { operation: 'maintenanceEdgeEnable', environmentName: 'production', hostname: 'app.example.com' },
      },
    ];
    expect(await planHostedDns(f.ctx, {
      project: f.project, spec, environmentName: 'production', specRevision: 1, observed: f.observed, actions: maintenanceActions,
    })).toBeNull();
    expect(await planHostedDns(f.ctx, {
      project: f.project, spec: f.spec, environmentName: 'production', specRevision: 1, observed: f.observed, actions: maintenanceActions,
    })).toBeNull();
    expect(dns.prepare).toHaveBeenCalledTimes(3);
  });
});
