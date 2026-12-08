import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { RailwayAdapter } from '../../adapters/providers/railway/railway.adapter.js';
import { dnsRecordAddress } from '../../adapters/dns/tofu/dns-engine.backend.js';
import type { DnsRecordIntent } from '../../domain/ports/dns.port.js';
import * as origin from '../../domain/services/domain-target.service.js';
import * as cloudflare from '../../domain/services/cloudflare-ops.service.js';
import * as dns from '../dns-engine.js';
import * as googleOrigin from '../google-direct-origin.js';
import * as googleMapping from '../infrastructure-engine-domain.js';
import * as googleOwnership from '../gcp-domain-ownership.js';
import * as googleFrontend from '../google-https-route.js';
import * as dnsConnections from '../../adapters/dns-observation/connections.js';
import * as engineShared from '../engine-shared.js';
import { planDomainHandoff } from '../domain-handoff.js';
import { movedDomainRecordDeps } from '../moved-domain-record.js';
import { executePlanApply } from '../apply-plan.js';
import { domainHandoffBlocker } from '../../domain/services/domain-handoff-guard.js';
import { mergeRepoPlatformBindings } from '../../domain/spec/repo-bindings-file.js';
import { resolveServiceBaseUrl } from '../../domain/services/health.service.js';
import * as engine from '../infrastructure-engine.js';
import { cloudEngineFor } from '../cloud-engines.js';
import * as secrets from '../secret-rotation.js';
import type { PlanAction } from '../../domain/plan/plan.types.js';
import { exactHandoffDnsChanges, handoffReviewSchema } from '../../domain/plan/domain-handoff.js';
import { ConvergeExecutor } from '../../domain/plan/converge.executor.js';
import { CommandRegistry } from '../commands.js';
import { createCommandContext } from '../context.js';
import { registerHvMigrateTools } from '../../tools/hv-migrate.tools.js';
import { registerCoreTools } from '../../tools/core.tools.js';
import { registerLifecycleTools } from '../../tools/lifecycle.tools.js';

const hostname = 'example.com';
const route = { hostname, service: 'web', fromEnvironment: 'production' };
const source = { hosting: { provider: 'railway' }, services: { web: {} }, domain: hostname, domainProxy: true,
  dns: { provider: 'cloudflare', zone: { id: 'zone', name: hostname, accountId: 'account' }, policy: { proxy: 'on' } },
  domainTarget: { environment: 'next', service: 'web' }, maintenance: { enabled: true, mode: 'application', page: 'off' } };
const target = { hosting: { provider: 'cloudrun' }, services: { web: {} }, edgeDomain: route };
const project = { version: 1, project: 'example', environments: { production: source, next: target } };

describe('retaining a live hostname when retiring its old hosting environment', () => {
  let dir: string;
  beforeEach(() => {
    SqliteAdapter.resetInstance();
    dir = mkdtempSync(path.join(tmpdir(), 'hv-domain-handoff-'));
    SqliteAdapter.getInstance(path.join(dir, 'test.db')).migrate();
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); SqliteAdapter.resetInstance(); rmSync(dir, { recursive: true, force: true }); });
  it('accepts a target-owned Worker in the reviewed spec before and after removing the old environment', () => {
    for (const environments of [project.environments, { next: target }]) {
      const parsed = projectSpecSchema.safeParse({ ...project, environments });
      expect(parsed.success && parsed.data.environments.next).toMatchObject({ edgeDomain: route });
    }
  });

  it('exposes a separate handoff plan through the shared CLI and MCP command', () => {
    const commands = new CommandRegistry();
    registerCoreTools(commands, createCommandContext());
    expect(commands.get('hv_plan')?.inputSchema.safeParse({ env: 'next', scope: 'domain-handoff' }).success).toBe(true);
  });

  function fixture(hostname = route.hostname) {
    const ctx = createCommandContext();
    const app = ctx.repos.projects.create({ name: project.project, defaultPlatform: 'railway' });
    const saved = new SpecStore().replace(app, { ...project, environments: {
      production: { ...source, domain: hostname }, next: { ...target, edgeDomain: { ...route, hostname } },
    } });
    const zone = { provider: 'cloudflare' as const, zoneId: 'zone', zoneName: source.dns.zone.name, scope: { accountId: 'account' } };
    const native = 'next-a1.run.app';
    const original = '123.up.railway.app';
    const edge = { hostname, accountId: 'account', zoneId: 'zone', routeId: 'route', scriptName: 'forwarder', contentHash: 'hash',
      origin: `https://${native}`, targetFingerprint: '1'.repeat(64) };
    const snapshot = { serviceId: 'web-id', environmentId: 'rail-env', workloadKind: 'web' as const, wasRunning: true };
    const attachment = { name: hostname, providerDomainId: 'attachment-id', serviceId: 'web-id', environmentId: 'rail-env', serviceName: 'web', records: [], proxied: true };
    const sourceEnv = ctx.repos.environments.create({ projectId: app.id, name: 'production', platformBindings: {
      provider: 'railway', projectId: 'rail-project', environmentId: 'rail-env', domainDns: attachment, services: { web: { serviceId: 'web-id', customDomains: [hostname] } },
      maintenance: { state: 'active', mode: 'application', edge, workloads: { web: snapshot } }, dnsEngine: { fixture: 'private-state-receipt' },
    } });
    const targetEnv = ctx.repos.environments.create({ projectId: app.id, name: 'next', platformBindings: { provider: 'cloudrun' } });
    const mutable = { running: false, present: true, marker: true, endpoint: 200, routeTo: original, proof: true, unknown: false, scopedReadUnknown: false, replacedAttachment: false, lostAck: false, refuseRoute: false, requiredCname: original, targetChanged: false, targetUnreadable: false, latestReady: true,
      cloudflareMissing: false, proxied: true, modifiedAt: new Date(0).toISOString(), edge: 'present' as 'present' | 'changed' | 'unreadable' | 'gone', script: true, failAfterRouteRemoval: false, cname: true,
      requiredProofName: `_railway-verify.${hostname}` };
    const railwayInstance = { activeDeployments: [] as { id: string }[] | undefined };
    const railway = new RailwayAdapter();
    Object.assign(railway, { client: { request: async (query: string, variables: unknown) => {
      expect(String(query)).toContain('activeDeployments');
      expect(variables).toEqual({ environmentId: 'rail-env', serviceId: 'web-id' });
      return { serviceInstance: { activeDeployments: mutable.running ? [{ id: 'latest' }] : railwayInstance.activeDeployments, latestDeployment: { id: 'latest', status: mutable.running ? 'SUCCESS' : 'CANCELLED' } } };
    } } });
    const trafficIntent: DnsRecordIntent = { name: hostname, key: 'hosting-domain:traffic.0', type: 'CNAME', values: [native], ttl: 1, proxied: true,
      authority: { kind: 'managed', nativeId: 'zone/record', preserveValues: [] } };
    const proofIntent: DnsRecordIntent = { name: mutable.requiredProofName, key: 'hosting-domain:verification.0', type: 'TXT',
      values: ['private-verification'], ttl: 300, authority: { kind: 'managed', nativeId: 'zone/proof', preserveValues: [] } };
    const trafficAddress = dnsRecordAddress(zone, trafficIntent);
    const proofAddress = dnsRecordAddress(zone, proofIntent);
    const proof = { id: 'zone/proof', name: proofIntent.name, type: 'TXT' as const, purpose: 'verification', value: 'private-verification', address: proofAddress, key: 'proof' };
    const writes: string[] = [];
    vi.spyOn(origin, 'observeEngineDomainIdentity').mockImplementation(async () => mutable.targetUnreadable
      ? { unknown: 'Unable to read Cloud Run.' }
      : { latestRevisionReady: mutable.latestReady, target: { ...edge, targetFingerprint: mutable.targetChanged ? '2'.repeat(64) : edge.targetFingerprint } });
    const removeMaintenanceEdge = vi.fn(async (binding: unknown) => {
      expect(binding).toEqual(edge);
      if (mutable.edge === 'changed') return { success: false, message: 'not removed', error: 'The bound Cloudflare route identity changed.' };
      if (mutable.edge === 'unreadable') return { success: false, message: 'not removed', error: 'Cloudflare could not be read.' };
      writes.push('remove-worker-route');
      mutable.edge = 'gone';
      if (mutable.failAfterRouteRemoval) { mutable.failAfterRouteRemoval = false; return { success: false, message: 'not removed', error: 'Cloudflare did not answer.' }; }
      mutable.script = false;
      return { success: true, message: 'removed' };
    });
    vi.spyOn(cloudflare, 'getCloudflareAdapter').mockImplementation(() => (mutable.cloudflareMissing ? { error: 'No Cloudflare connection found.' } : { adapter: {
      verifyTrafficScript: vi.fn(async () => mutable.script && mutable.edge === 'present'),
      inspectRetiredForwarder: vi.fn(async () => mutable.script ? 'owned' : 'absent'),
      deleteRetiredForwarder: vi.fn(async () => { mutable.script = false; writes.push('remove-unused-script'); }),
      withdrawTrafficRoute: vi.fn(async () => { mutable.edge = 'gone'; writes.push('withdraw-route'); return { success: true, message: 'withdrawn' }; }),
      prepareTrafficEdge: vi.fn(async () => { if (mutable.edge !== 'present') throw new Error('The exact retained maintenance route is missing, changed or shadowed.'); }),
      ensureTrafficEdge: vi.fn(), ensureMaintenanceEdge: vi.fn(), removeMaintenanceEdge,
      observeMaintenanceEdge: vi.fn(async () => ({ state: mutable.edge === 'gone' ? 'inactive' : 'unknown', markerVerified: false, hostname })),
      observeTrafficEdge: vi.fn(async () => ({ state: mutable.marker ? 'active' : 'unknown', markerVerified: mutable.marker, hostname })) } }) as never);
    vi.spyOn(dns, 'edgeDomainDnsHoldings').mockImplementation(environment =>
      environment.platformBindings['dnsEngine_edge-domain'] === undefined ? 'missing' : mutable.cname ? 'records' : 'empty');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: mutable.endpoint, headers: mutable.endpoint === 302 ? { Location: '/login' } : {} })));
    const detachCustomDomain = vi.fn(async (params: unknown) => {
      expect(params).toEqual({ projectId: 'rail-project', environmentId: 'rail-env', serviceId: 'web-id', customDomainId: 'attachment-id', domain: hostname });
      expect(mutable.routeTo).toBe(native);
      expect(mutable.proof).toBe(true);
      writes.push('detach');
      mutable.present = false;
      return { success: !mutable.lostAck };
    });
    vi.spyOn(ctx.adapterFactory, 'getProviderAdapter').mockResolvedValue({ success: true, adapter: {
      name: 'railway', observe: async () => ({ provider: 'railway', projectId: 'rail-project', environmentId: 'rail-env', projectExists: true,
        completeness: { project: 'complete', environment: 'complete', services: mutable.unknown ? 'unknown' : 'complete' },
        services: [{ name: 'web', externalId: 'web-id', workloadKind: 'web', url: 'https://source.up.railway.app', customDomains: mutable.present ? [hostname] : [],
          customDomainStatus: mutable.present ? { [hostname]: { providerDomainId: mutable.replacedAttachment ? 'new-claim' : 'attachment-id',
            dnsRecords: [{ name: hostname, type: 'CNAME', value: mutable.requiredCname, purpose: 'TRAFFIC' }, { ...proof, name: mutable.requiredProofName }] } } : {} }] }),
      getCustomDomainStatus: async () => {
        if (mutable.scopedReadUnknown) throw new Error('The exact service instance omitted domains.');
        return mutable.present ? { id: mutable.replacedAttachment ? 'new-claim' : 'attachment-id', domain: hostname } : null;
      },
      observeMaintenanceWorkload: railway.observeMaintenanceWorkload.bind(railway), suspendMaintenanceWorkload: vi.fn(), resumeMaintenanceWorkload: vi.fn(),
      detachCustomDomain,
    } } as never);
    vi.spyOn(dns, 'observeEdgeDomainDns').mockImplementation(async (_ctx, _project, env, _hostname, transferred) => {
      expect(env.id).toBe(transferred ? targetEnv.id : sourceEnv.id);
      expect(env.platformBindings[transferred ? 'dnsEngine_edge-domain' : 'dnsEngine']).toMatchObject({ fixture: 'private-state-receipt' });
      return { zone, connectionId: 'dns-connection', traffic: { id: 'zone/record', key: 'traffic', name: hostname, type: 'CNAME' as const,
        value: mutable.routeTo, proxied: mutable.proxied, modifiedAt: mutable.modifiedAt, address: trafficAddress }, verification: mutable.proof ? [proof] : [], pending: false };
    });
    const baseSegment = { engine: 'opentofu' as const, id: 'saved', planDigest: 'plan-digest', configurationDigest: 'config-digest',
      engineVersion: '1.12.2', providerVersions: { cloudflare: '5.19.1' } };
    const segmentFor = (env: { platformBindings: Record<string, unknown> }, owner: string) => {
      const shared = env.platformBindings.edgeDomainShared as { dnsLineage?: string } | undefined;
      return owner === 'edge-domain' && shared?.dnsLineage ? { ...baseSegment, projectStateDigest: 'c'.repeat(64) } : baseSegment;
    };
    vi.spyOn(dns, 'prepareDnsEnginePlan').mockImplementation(async input => {
      const segment = segmentFor(input.environment, input.owner);
      if (input.handoff?.stage === 'direct' || input.handoff?.stage === 'restore-worker') {
        const proxied = input.handoff.stage === 'restore-worker';
        expect(input.records[0]).toMatchObject({ key: 'traffic', type: 'CNAME', ttl: 1, proxied,
          values: [proxied ? native : input.handoff.googleHost] });
        const action: PlanAction = { id: 'dns:' + trafficAddress, type: 'update', verified: true, requiresConfirm: true,
          resource: { provider: 'dns-cloudflare', kind: 'domain', name: hostname }, reason: 'update one CNAME', metadata: { operation: 'dnsEngine', engineSegment: { ...segment, addresses: [trafficAddress] } } };
        return { actions: [action], ready: false, descriptor: { version: 1, planId: 'direct-dns-plan', segment, zone, owner: 'edge-domain',
          state: { provider: 'dns-cloudflare', projectId: app.id, environmentId: sourceEnv.id, partition: 'environment' },
          domain: hostname, connectionId: 'dns-connection', zoneFingerprint: 'dns-zone', payloadEncrypted: ctx.secretStore.encryptObject({
            records: [{ ...trafficIntent, values: input.records[0]!.values, proxied }], retired: [] }) } };
      }
      if (input.remove) {
        expect(input).toMatchObject({ owner: 'edge-domain', domain: hostname, records: [], environment: { id: targetEnv.id } });
        const action: PlanAction = { id: `dns:${trafficAddress}`, type: 'destroy', verified: true, requiresConfirm: true,
          resource: { provider: 'dns-cloudflare', kind: 'domain', name: hostname },
          reason: 'fixture', metadata: { operation: 'dnsEngine', engineSegment: { ...segment, addresses: [trafficAddress] } } };
        return { actions: [action], ready: false, descriptor: { version: 1, planId: 'saved-release-plan', segment,
          state: { provider: 'dns-cloudflare', projectId: app.id, environmentId: sourceEnv.id, partition: 'environment' }, zone, owner: 'edge-domain',
          domain: hostname, connectionId: 'dns-connection', zoneFingerprint: 'dns-zone', payloadEncrypted: ctx.secretStore.encryptObject({ records: [], retired: [trafficIntent] }) } };
      }
      const destination = input.records[0]?.values[0];
      expect(destination === native || destination === original).toBe(true);
      expect(input.records).toEqual([{ key: 'traffic', name: hostname, type: 'CNAME', values: [destination], ttl: 1, proxied: true }]);
      expect(input.retainExistingTypes).toEqual(mutable.present ? ['TXT'] : undefined);
      const address = mutable.present ? trafficAddress : proofAddress;
      const action: PlanAction = { id: `dns:${address}`, type: mutable.present ? 'update' : 'destroy', verified: true, requiresConfirm: true,
        resource: { provider: 'dns-cloudflare', kind: 'domain', name: mutable.present ? hostname : proof.name },
        reason: 'fixture', metadata: { operation: 'dnsEngine', engineSegment: { ...segment, addresses: [address] } } };
      return { actions: [action], ready: false, descriptor: { version: 1, planId: 'saved-plan', segment,
        state: { provider: 'dns-cloudflare', projectId: app.id, environmentId: sourceEnv.id, partition: 'environment' }, zone, owner: 'hosting-domain',
        domain: hostname, connectionId: 'dns-connection', zoneFingerprint: 'dns-zone', payloadEncrypted: ctx.secretStore.encryptObject({
          records: mutable.present ? [{ ...trafficIntent, values: [destination] }, proofIntent] : [trafficIntent], retired: mutable.present ? [] : [proofIntent],
        }) } };
    });
    vi.spyOn(dns, 'executeDnsEngineSegment').mockImplementation(async ({ segment, descriptor }) => {
      const [address] = segment.addresses;
      if (descriptor.planId === 'direct-dns-plan') {
        const payload = ctx.secretStore.decryptObject<{ records: DnsRecordIntent[] }>(descriptor.payloadEncrypted);
        mutable.routeTo = payload.records[0]!.values[0]!; mutable.proxied = Boolean(payload.records[0]!.proxied); mutable.modifiedAt = new Date().toISOString();
        writes.push('switch-cname-in-place');
      } else if (descriptor.owner === 'edge-domain') { expect(address).toBe(trafficAddress); writes.push('remove-cname'); mutable.cname = false; }
      else if (address === trafficAddress) {
        if (mutable.refuseRoute) return { outcomes: { [address]: 'not_started' }, diagnostics: ['DNS apply rejected'] };
        const payload = ctx.secretStore.decryptObject<{ records: DnsRecordIntent[] }>(descriptor.payloadEncrypted);
        mutable.routeTo = payload.records.find(record => record.type === 'CNAME')!.values[0]!;
        writes.push(mutable.routeTo === original ? 'restore-cname-value' : 'replace-cname-value');
      }
      else { expect(address).toBe(proofAddress); expect(mutable.present).toBe(false); writes.push('remove-source-proof'); mutable.proof = false; }
      return { outcomes: { [address!]: 'succeeded' }, diagnostics: [] };
    });
    const params = { project: app, spec: saved.spec, environmentName: 'next', specRevision: saved.revision };
    const plan = async (allowPendingCertificate = false, retireForwarder = false) => {
      const p = await planDomainHandoff(ctx, params, allowPendingCertificate, retireForwarder);
      if ('blocked' in p) throw new Error(p.blocked.join(' '));
      return p;
    };
    const apply = async (p: Awaited<ReturnType<typeof plan>>, confirm = p.confirmActions) =>
      executePlanApply(ctx, { ...params, planId: p.planRunId, confirmActions: confirm });
    const commands = new CommandRegistry();
    registerHvMigrateTools(commands, ctx);
    const report = () => commands.execute('hv_migrate', { project: app.id, from: 'production', to: 'next', retirementStatus: true });
    return { ctx, params, writes, sourceEnv, targetEnv, mutable, railwayInstance, plan, apply, report, detachCustomDomain, native, trafficAddress, proofAddress };
  }

  it('matches a Railway verification record named relative to the adopted DNS zone', async () => {
    const f = fixture('staging.example.com');
    f.mutable.requiredProofName = '_railway-verify.staging';

    await expect(f.plan()).resolves.toMatchObject({ actions: [{ id: `dns:${f.trafficAddress}`, type: 'update' }] });

    f.mutable.requiredProofName = '_railway-verify.unrelated';
    await expect(f.plan()).rejects.toThrow(/domain requirements do not identify/);
    f.mutable.requiredProofName = '_railway-verify.staging.';
    await expect(f.plan()).rejects.toThrow(/domain requirements do not identify/);
    expect(f.writes).toEqual([]);
  });

  async function expectTargetRepairPlan(f: ReturnType<typeof fixture>, commands: CommandRegistry) {
    const preview = vi.spyOn(cloudEngineFor(f.params.spec, 'next')!, 'plan').mockResolvedValue({
      planRunId: 'repair-preview', specRevision: f.params.specRevision, environmentName: 'next', actions: [], confirmActions: [], warnings: [],
    });
    expect(await commands.execute('hv_plan', { project: f.params.project.id, env: 'next', scope: 'infrastructure' }))
      .toMatchObject({ ok: true, data: { planId: 'repair-preview' } });
    expect(preview).toHaveBeenCalledOnce();
  }

  async function retirementAfterHandoff() {
    const f = fixture();
    for (let i = 0; i < 4; i++) expect(await f.apply(await f.plan())).toMatchObject({ result: { success: true } });
    return f;
  }

  it.each([{ active: [{ id: 'older-active' }] }, { active: undefined }])('requires confirmed suspension before planning the hostname handoff (%j)', async ({ active }) => {
    const f = fixture();
    f.railwayInstance.activeDeployments = active;
    await expect(f.plan()).rejects.toThrow(/remain paused/);
    expect(f.writes).toEqual([]);
  });

  it('keeps the source when an older deployment still runs after its replacement was cancelled', async () => {
    const f = await retirementAfterHandoff();
    f.railwayInstance.activeDeployments = [{ id: 'older-running-deployment' }];
    expect(await f.report()).toMatchObject({ ok: true, data: { decision: 'keep_source', workloads: [{ name: 'web', state: 'running' }] } });
    f.railwayInstance.activeDeployments = undefined;
    expect(await f.report()).toMatchObject({ data: { decision: 'unverified', workloads: [{ name: 'web', state: 'unknown' }] } });
    f.railwayInstance.activeDeployments = [];
    expect(await f.report()).toMatchObject({ data: { decision: 'review_external_dependencies', workloads: [{ name: 'web', state: 'suspended' }] } });
  });

  it('identifies configured SendGrid inbound and delivery callbacks on the source hostname', async () => {
    const f = fixture();
    const email = { enabled: true, inbound: { hostname: 'mail.example.com', service: 'web' }, deliveryEvents: { service: 'web' } };
    new SpecStore().replace(f.params.project, { ...project, environments: {
      production: { ...source, email }, next: target,
    } });
    const result = await f.report();
    expect(result).toMatchObject({ ok: true, data: { decision: 'keep_source', callbacks: [
      { environment: 'production', name: 'inbound parse', configuredRoute: 'source' },
      { environment: 'production', name: 'delivery events', configuredRoute: 'source' },
    ] } });
    expect(JSON.stringify(result.data)).not.toContain('/webhooks/sendgrid');
  });

  it('keeps the source for a configured SendGrid callback until its destination has moved', async () => {
    const f = await retirementAfterHandoff();
    const production = { hosting: source.hosting, services: source.services };
    const email = { enabled: true, deliveryEvents: { service: 'web' } };
    f.ctx.repos.environments.updatePlatformBindings(f.sourceEnv.id, { services: { web: { serviceId: 'web-id', url: 'https://source.up.railway.app' } } });
    f.ctx.repos.environments.updatePlatformBindings(f.targetEnv.id, { services: { web: { serviceId: 'next-web', url: `https://${f.native}` } } });
    const store = new SpecStore();
    store.replace(f.params.project, { ...project, environments: { production: { ...production, email }, next: target } });
    expect(await f.report()).toMatchObject({ data: { decision: 'keep_source', callbacks: [{ configuredRoute: 'source' }] } });
    store.replace(f.params.project, { ...project, environments: { production, next: { ...target, email } } });
    expect(await f.report()).toMatchObject({ data: { decision: 'review_external_dependencies', callbacks: [{ configuredRoute: 'target' }] } });
  });

  it('assesses retirement separately from forwarding, running workloads and external writers', async () => {
    const f = fixture();
    const report = f.report;
    expect(await report()).toMatchObject({ ok: true, data: { decision: 'keep_source', routing: { owner: 'source' } } });
    expect(f.writes).toEqual([]);
    for (let i = 0; i < 4; i++) expect(await f.apply(await f.plan())).toMatchObject({ result: { success: true } });
    const priorWrites = [...f.writes];
    f.mutable.running = true;
    expect(await report()).toMatchObject({ data: { decision: 'keep_source', routing: { owner: 'target' },
      workloads: [{ name: 'web', state: 'running' }] } });
    f.mutable.running = false;
    expect(await report()).toMatchObject({ data: { decision: 'review_external_dependencies',
      routing: { owner: 'target' }, workloads: [{ name: 'web', state: 'suspended' }], remainingCosts: { amount: null } } });
    const intent = new SpecStore().get(f.params.project)!.spec;
    new SpecStore().replace(f.params.project, { ...intent, environments: { ...intent.environments,
      next: { ...intent.environments.next, envVars: { STRIPE_WEBHOOK_URL: 'https://source.up.railway.app/pay?private=test-value' } } } });
    const hook = await report();
    expect(hook).toMatchObject({ data: { decision: 'keep_source', callbacks: [{ configuredRoute: 'source' }] } });
    expect(JSON.stringify(hook)).not.toContain('test-value');
    new SpecStore().replace(f.params.project, intent);
    f.mutable.unknown = true;
    expect(await report()).toMatchObject({ data: { decision: 'unverified' } });
    expect(f.writes).toEqual(priorWrites);
  });

  it('preserves the route across reviewed DNS, an interrupted source release, verification cleanup, ownership transfer and source retirement', async () => {
    const f = fixture();
    const commands = new CommandRegistry();
    registerCoreTools(commands, f.ctx);
    const published = await commands.execute('hv_plan', { project: f.params.project.name, env: 'next', scope: 'domain-handoff' });
    expect(published).toMatchObject({ ok: true, data: { confirmActions: [`dns:${f.trafficAddress}`] } });
    expect((await f.plan()).confirmActions).toEqual([`dns:${f.trafficAddress}`]);
    expect(await f.apply(await f.plan(), [])).toMatchObject({ result: { success: false } });
    expect(f.writes).toEqual([]);
    expect(await f.apply(await f.plan())).toMatchObject({ result: { success: true } });
    const release = await f.plan();
    const persisted = f.ctx.repos.runs.findById(release.planRunId)?.plan;
    const review = handoffReviewSchema.parse(persisted && 'handoff' in persisted ? persisted.handoff : undefined);
    const record = { id: 'record', name: hostname, type: 'CNAME', zone_id: 'zone', ttl: 1, proxied: true, content: 'old.up.railway.app' };
    const cname = { address: review.recordAddress, type: 'cloudflare_dns_record', mode: 'managed',
      change: { actions: ['update'], before: record, after: { ...record, content: f.native } } };
    const verification = { id: 'proof', name: '_railway-verify.example.com', type: 'TXT', zone_id: 'zone', content: 'private' };
    const proof = { address: review.verification[0]!.address, type: 'cloudflare_dns_record', mode: 'managed',
      change: { actions: ['no-op'], before: verification, after: verification } };
    const planShape = (traffic: unknown, txt: unknown) => ({ resource_changes: [traffic, txt] });
    const dnsFirst = { stage: 'direct' as const, googleHost: 'ghs.googlehosted.com' };
    const forwarded = { ...record, settings: {}, tags: [], content: f.native };
    const directChange = { actions: ['update'], before: forwarded, after: { ...forwarded, content: dnsFirst.googleHost, proxied: false } };
    const switching = (after_unknown: unknown) => ({ resource_changes: [{ ...cname, change: { ...directChange, after_unknown } }] });
    // OpenTofu retains the shape of known collections in its after_unknown mask.
    expect(exactHandoffDnsChanges(switching({ tags: [], settings: {}, modified_on: true }), review, dnsFirst)).toBe(true);
    expect(exactHandoffDnsChanges(switching({ tags: [true] }), review, dnsFirst)).toBe(false);
    expect(exactHandoffDnsChanges(switching({ settings: { flatten_cname: true } }), review, dnsFirst)).toBe(false);

    expect(exactHandoffDnsChanges(planShape(cname, proof), review, { stage: 'route' })).toBe(true);
    expect(exactHandoffDnsChanges(planShape({ ...cname, change: { ...cname.change, after: { ...cname.change.after, content: 'different-origin.example.net' } } }, proof), review, { stage: 'route' })).toBe(false);
    expect(exactHandoffDnsChanges(planShape({ ...cname, change: { ...cname.change, after: { ...cname.change.after, proxied: false } } }, proof), review, { stage: 'route' })).toBe(false);
    expect(exactHandoffDnsChanges(planShape({ ...cname, change: { ...cname.change, actions: ['delete','create'] } }, proof), review, { stage: 'route' })).toBe(false);
    expect(exactHandoffDnsChanges(planShape(cname, { ...proof, change: { ...proof.change, actions: ['delete'], after: null } }), review, { stage: 'route' })).toBe(false);
    const retained = (content: string) => ({ ...cname, change: { actions: ['no-op'], before: { ...record, content }, after: { ...record, content } } });
    const removed = { ...proof, change: { ...proof.change, actions: ['delete'], after: null } };
    expect(exactHandoffDnsChanges(planShape(retained(f.native), removed), review, { stage: 'cleanup' })).toBe(true);
    expect(exactHandoffDnsChanges(planShape(retained('different-origin.example.net'), removed), review, { stage: 'cleanup' })).toBe(false);
    const alteredSpec = structuredClone(f.params.spec);
    delete alteredSpec.environments.next!.edgeDomain;
    expect(domainHandoffBlocker(alteredSpec, 'next', f.ctx.repos.environments.findById(f.targetEnv.id), true)).toMatch(/transfer/i);
    f.mutable.marker = false;
    expect(await f.apply(release)).toMatchObject({ result: { success: false } });
    expect(f.detachCustomDomain).not.toHaveBeenCalled();
    f.mutable.marker = true;
    f.mutable.endpoint = 302;
    f.mutable.lostAck = true;
    expect(await f.apply(await f.plan())).toMatchObject({ result: { success: false } });
    expect(f.mutable.present).toBe(false);
    expect(f.mutable.proof).toBe(true);
    f.mutable.scopedReadUnknown = true;
    await expect(f.plan()).rejects.toThrow();
    expect(f.mutable.proof).toBe(true);
    f.mutable.scopedReadUnknown = false;
    const cleanup = await f.plan();
    expect(cleanup.confirmActions).toEqual([`dns:${f.proofAddress}`]);
    expect(await f.apply(cleanup)).toMatchObject({ result: { success: true } });
    expect(await f.apply(await f.plan())).toMatchObject({ result: { success: true } });
    const recipient = f.ctx.repos.environments.findById(f.targetEnv.id)!;
    const donor = f.ctx.repos.environments.findById(f.sourceEnv.id)!;
    expect(recipient.platformBindings.edgeDomain).toMatchObject({ sourceId: f.sourceEnv.id, targetId: f.targetEnv.id, recordId: 'zone/record' });
    expect(donor.platformBindings).not.toHaveProperty('dnsEngine');
    expect(donor.platformBindings).not.toHaveProperty('maintenance');
    expect(mergeRepoPlatformBindings(donor.platformBindings, { ...f.sourceEnv.platformBindings, dnsEngine: { domain: hostname } })).not.toHaveProperty('domainDns');
    expect(domainHandoffBlocker(f.params.spec, 'production', donor)).toMatch(/remove/i);
    expect(domainHandoffBlocker(f.params.spec, 'next', recipient, true)).toMatch(/owns/i);
    registerLifecycleTools(commands, f.ctx);
    const destroy = (input: Record<string, unknown>) => commands.execute('hv_destroy', { project: f.params.project.name, ...input, confirm: true });
    expect(await destroy({ scope: 'environment', env: 'next' })).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    expect(await destroy({ scope: 'project' })).toMatchObject({ ok: false });
    expect(await destroy({ scope: 'service', name: 'web' })).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    expect(await destroy({ scope: 'environment', env: 'production' })).toMatchObject({ ok: true });
    delete f.params.spec.environments.production;
    expect((await f.plan()).actions).toMatchObject([{ type: 'noop', resource: { name: hostname } }]);
    new SpecStore().replace(f.params.project, f.params.spec);
    vi.spyOn(engine, 'engineWorkerStatus').mockResolvedValue({ workers: [], warnings: [] });
    vi.spyOn(secrets, 'secretAges').mockResolvedValue({ blocked: 'No secret ages in this fixture.' });
    const status = () => commands.execute('hv_status', { project: f.params.project.name, env: 'next' });
    expect(await status()).toMatchObject({ ok: true, data: { edgeDomain: { state: 'serving', publicUrl: 'https://example.com', nativeOrigin: `https://${f.native}`,
      worker: 'forwarder', note: expect.stringMatching(/Cloudflare Worker named forwarder forwards example\.com to next and is in use\. Do not delete it/) } } });
    expect(resolveServiceBaseUrl(recipient, 'web')).toBe('https://example.com');
    expect(resolveServiceBaseUrl(recipient, 'worker')).toBeNull();
    f.mutable.marker = false;
    expect(await status()).toMatchObject({ ok: true, data: { edgeDomain: { state: 'unverified', publicUrl: 'https://example.com' } } });
    expect(f.writes).toEqual(['replace-cname-value', 'detach', 'remove-source-proof']);
  });

  it.each([true, false])('recovers with the Worker still forwarding when the first DNS update was rejected=%s', async refused => {
    const f = fixture();
    f.mutable.refuseRoute = refused;
    expect(await f.apply(await f.plan())).toMatchObject({ result: { success: !refused } });
    const commands = new CommandRegistry();
    registerCoreTools(commands, f.ctx);
    const current = () => f.ctx.repos.environments.findById(f.targetEnv.id)!;
    expect(current().platformBindings.domainHandoffIncoming).toBeDefined();
    f.mutable.endpoint = 503;
    f.mutable.targetUnreadable = true;
    delete f.params.spec.environments.next!.edgeDomain;
    f.params.specRevision = new SpecStore().replace(f.params.project, f.params.spec).revision;
    f.mutable.refuseRoute = false;
    const review = () => commands.execute('hv_plan', { project: f.params.project.id, env: 'next', scope: 'domain-handoff' });
    const apply = async (expected: string) => {
      const result = await review();
      expect(result).toMatchObject({ ok: true, data: { confirmActions: [expected] } });
      const plan = result.data as { planId: string; confirmActions: string[] };
      const applied = await commands.execute('hv_apply', { project: f.params.project.id, planId: plan.planId, confirmActions: plan.confirmActions });
      expect(applied).toMatchObject({ ok: true, data: { applied: true } });
    };
    if (!refused) await apply(`dns:${f.trafficAddress}`);
    await apply(`domain-handoff:cancel:${hostname}`);
    const donor = f.ctx.repos.environments.findById(f.sourceEnv.id)!;
    expect(donor.platformBindings).toMatchObject(f.sourceEnv.platformBindings);
    expect(donor.platformBindings).not.toHaveProperty('domainHandoffRoute');
    expect(current().platformBindings).toEqual(f.targetEnv.platformBindings);
    expect(domainHandoffBlocker(f.params.spec, 'next', current())).toBeUndefined();
    const teardown = await commands.execute('hv_plan', { project: f.params.project.id, env: 'next', scope: 'teardown' });
    expect(teardown).toMatchObject({ ok: false, error: { details: { blocked: [expect.stringMatching(/target for public traffic/)] } } });
    await expectTargetRepairPlan(f, commands);
    expect(f.mutable.routeTo).toBe('123.up.railway.app');
    expect(f.writes).toEqual(refused ? [] : ['replace-cname-value', 'restore-cname-value']);
  });

  it('rechecks the attachment, CNAME and Worker before restoring DNS or releasing the transfer locks', async () => {
    const f = fixture();
    expect(await f.apply(await f.plan())).toMatchObject({ result: { success: true } });
    delete f.params.spec.environments.next!.edgeDomain;
    f.params.specRevision = new SpecStore().replace(f.params.project, f.params.spec).revision;
    const restore = await f.plan();
    f.mutable.requiredCname = 'new.up.railway.app';
    expect(await f.apply(restore)).toMatchObject({ result: { success: false } });
    f.mutable.requiredCname = '123.up.railway.app';
    f.mutable.replacedAttachment = true;
    expect(await f.apply(restore)).toMatchObject({ result: { success: false } });
    f.mutable.replacedAttachment = false;
    expect(f.writes).toEqual(['replace-cname-value']);
    expect(await f.apply(await f.plan())).toMatchObject({ result: { success: true } });
    const cancel = await f.plan();
    expect(await f.apply(cancel, [])).toMatchObject({ result: { success: false } });
    f.mutable.marker = false;
    expect(await f.apply(cancel)).toMatchObject({ result: { success: false } });
    f.mutable.marker = true;
    f.mutable.routeTo = f.native;
    expect(await f.apply(cancel)).toMatchObject({ result: { success: false } });
    expect(f.ctx.repos.environments.findById(f.targetEnv.id)!.platformBindings.domainHandoffIncoming).toBeDefined();
    expect(f.ctx.repos.environments.findById(f.sourceEnv.id)!.platformBindings.domainHandoffRoute).toBeDefined();
    expect(f.writes).toEqual(['replace-cname-value', 'restore-cname-value']);
  });

  it('requires forward recovery after a submitted release even if its acknowledgement or observation is lost', async () => {
    const f = fixture();
    f.mutable.routeTo = f.native;
    f.mutable.lostAck = true;
    expect(await f.apply(await f.plan())).toMatchObject({ result: { success: false } });
    const intent = f.params.spec.environments.next!.edgeDomain;
    delete f.params.spec.environments.next!.edgeDomain;
    for (const seenAttached of [false, true]) {
      f.mutable.present = seenAttached;
      await expect(f.plan()).rejects.toThrow(/release has already been requested/);
    }
    expect(f.ctx.repos.environments.findById(f.targetEnv.id)!.platformBindings.domainHandoffIncoming).toBeDefined();
    f.mutable.present = false;
    f.params.spec.environments.next!.edgeDomain = intent;
    expect((await f.plan()).confirmActions).toEqual([`dns:${f.proofAddress}`]);
    expect(f.writes).toEqual(['detach']);
  });

  it('finishes ownership after a confirmed release when the same target needs repair, and reports health separately', async () => {
    const f = fixture();
    const commands = new CommandRegistry();
    registerCoreTools(commands, f.ctx);
    const request = { project: f.params.project.id, env: 'next', scope: 'domain-handoff' };
    const plan = () => commands.execute('hv_plan', request);
    const apply = async (expected: string) => {
      const result = await plan();
      expect(result).toMatchObject({ ok: true, data: { confirmActions: [expected] } });
      const { planId, confirmActions } = result.data as { planId: string; confirmActions: string[] };
      return commands.execute('hv_apply', { project: request.project, planId, confirmActions });
    };
    await apply(`dns:${f.trafficAddress}`);
    f.mutable.endpoint = 503;
    expect(await plan()).toMatchObject({ ok: false });
    expect(f.detachCustomDomain).not.toHaveBeenCalled();
    f.mutable.endpoint = 200;
    f.mutable.lostAck = true;
    await apply(`domain-handoff:detach:${hostname}`);
    expect(f.mutable.present).toBe(false);
    f.mutable.latestReady = false;
    f.mutable.endpoint = 503;
    f.mutable.scopedReadUnknown = true;
    expect(await plan()).toMatchObject({ ok: false });
    f.mutable.scopedReadUnknown = false;
    expect(await apply(`dns:${f.proofAddress}`)).toMatchObject({ data: { applied: true } });
    const claim = await f.plan();
    for (const failure of ['targetUnreadable', 'targetChanged'] as const) {
      f.mutable[failure] = true;
      expect(await f.apply(claim)).toMatchObject({ result: { success: false } });
      f.mutable[failure] = false;
    }
    expect(f.ctx.repos.environments.findById(f.targetEnv.id)!.platformBindings.edgeDomain).toBeUndefined();
    expect(await apply(`domain-handoff:claim:${hostname}`)).toMatchObject({ data: { applied: true } });
    const target = f.ctx.repos.environments.findById(f.targetEnv.id)!;
    expect(target.platformBindings.edgeDomain).toMatchObject({ recordId: 'zone/record' });
    expect(domainHandoffBlocker(f.params.spec, 'next', target)).toBeUndefined();
    vi.spyOn(engine, 'engineWorkerStatus').mockResolvedValue({ workers: [], warnings: [] });
    vi.spyOn(secrets, 'secretAges').mockResolvedValue({ blocked: 'No secret ages in this fixture.' });
    expect(await commands.execute('hv_status', { project: request.project, env: 'next' })).toMatchObject({
      data: { edgeDomain: { state: 'unverified', owner: 'target', publicUrl: 'https://example.com' } },
    });
    expect(await f.report()).toMatchObject({ data: { decision: 'unverified', routing: { owner: 'target' } } });
    await expectTargetRepairPlan(f, commands);
    expect(f.writes).toEqual(['replace-cname-value', 'detach', 'remove-source-proof']);
    f.mutable.latestReady = true;
    f.mutable.endpoint = 200;
    expect((await f.plan()).actions).toMatchObject([{ type: 'noop' }]);
  });

  it('blocks changed attachment, incomplete inventories and unhealthy public responses before any source mutation', async () => {
    const f = fixture();
    f.mutable.routeTo = f.native;
    const approved = await f.plan();
    f.mutable.replacedAttachment = true;
    expect(await f.apply(approved)).toMatchObject({ result: { success: false } });
    f.mutable.replacedAttachment = false;
    f.mutable.unknown = true;
    await expect(f.plan()).rejects.toThrow(/inventory/i);
    f.mutable.unknown = false;
    f.mutable.endpoint = 503;
    await expect(f.plan()).rejects.toThrow(/health/i);
    expect(f.writes).toEqual([]);
  });

  it('refuses a saved DNS intention for a different origin even when the record ID and action still match', async () => {
    const f = fixture();
    const plan = await f.plan();
    const loaded = new ConvergeExecutor().loadPlan(plan.planRunId);
    if ('error' in loaded) throw new Error(loaded.error);
    const document = loaded.document;
    const dns = document.dns;
    if (!dns || !('descriptor' in dns)) throw new Error('Expected single DNS descriptor');
    const payload = f.ctx.secretStore.decryptObject<{ records: DnsRecordIntent[]; retired: DnsRecordIntent[] }>(dns.descriptor.payloadEncrypted);
    payload.records[0]!.values = ['different-origin.example.net'];
    f.ctx.repos.runs.updatePlan(plan.planRunId, { ...document, dns: { ...dns, descriptor: { ...dns.descriptor, payloadEncrypted: f.ctx.secretStore.encryptObject(payload) } } });
    expect(await f.apply(plan)).toMatchObject({ result: { success: false } });
    expect(f.writes).toEqual([]);
  });

  it('preserves both owners and their exact service when source absence is uncertain after a lost release reply', async () => {
    const f = fixture();
    f.mutable.routeTo = f.native; f.mutable.lostAck = true;
    expect(await f.apply(await f.plan())).toMatchObject({ result: { success: false } });
    f.mutable.scopedReadUnknown = true;
    await expect(f.plan()).rejects.toThrow();
    const commands = new CommandRegistry(); registerLifecycleTools(commands, f.ctx);
    f.ctx.repos.services.create({ projectId: f.params.project.id, name: 'web' });
    f.ctx.repos.services.create({ projectId: f.params.project.id, name: 'unrelated' });
    for (const input of [{ scope: 'project' }, { scope: 'environment', env: 'production' }, { scope: 'environment', env: 'next' }, { scope: 'service', name: 'web' }]) {
      expect(await commands.execute('hv_destroy', { project: f.params.project.name, ...input })).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    }
    expect(await commands.execute('hv_destroy', { project: f.params.project.name, scope: 'service', name: 'unrelated', confirm: true })).toMatchObject({ ok: true });
    expect(f.writes).toEqual(['detach']);
  });
  describe('stopping the forwarding of a moved hostname', () => {
    async function moved() {
      const f = await retirementAfterHandoff();
      const commands = new CommandRegistry();
      registerCoreTools(commands, f.ctx);
      const target = () => f.ctx.repos.environments.findById(f.targetEnv.id)!;
      const donor = () => f.ctx.repos.environments.findById(f.sourceEnv.id)!;
      const review = () => commands.execute('hv_plan', { project: f.params.project.id, env: 'next', scope: 'domain-handoff' });
      const teardown = () => commands.execute('hv_plan', { project: f.params.project.id, env: 'next', scope: 'teardown' });
      const removeFromSpec = () => {
        delete f.params.spec.environments.next!.edgeDomain;
        f.params.specRevision = new SpecStore().replace(f.params.project, f.params.spec).revision;
      };
      const step = async (expected: string, success = true) => {
        const result = await review();
        expect(result).toMatchObject({ ok: true, data: { confirmActions: [expected] } });
        const plan = result.data as { planId: string; confirmActions: string[]; actions: PlanAction[] };
        const applied = await commands.execute('hv_apply', { project: f.params.project.id, planId: plan.planId, confirmActions: plan.confirmActions });
        if (success) expect(applied).toMatchObject({ ok: true, data: { applied: true } });
        else expect(applied).not.toMatchObject({ data: { applied: true } });
        return plan.actions;
      };
      f.writes.length = 0;
      return { f, commands, target, donor, review, teardown, removeFromSpec, step };
    }
    const releaseStep = `domain-handoff:release:${hostname}`;

    it('keeps the live DNS and Worker when the owner asks Cloud Run to serve that same hostname directly', async () => {
      const { f, target, review } = await moved();
      const next = f.params.spec.environments.next!;
      delete next.edgeDomain;
      next.domain = hostname;
      next.domainService = 'web';
      next.dns = { provider: 'cloudflare', zone: { id: 'zone', name: hostname, accountId: 'account' }, policy: { proxy: 'off' } };
      // The old source has already released this address. Its own spec can be retired.
      delete f.params.spec.environments.production;
      f.params.specRevision = new SpecStore().replace(f.params.project, f.params.spec).revision;
      const result = await review();
      expect(result).toMatchObject({ ok: false });
      expect(JSON.stringify(result)).not.toContain('step 1 of 2');
      expect(f.writes).toEqual([]);
      expect(target().platformBindings.edgeDomain).toBeDefined();
      expect(domainHandoffBlocker(f.params.spec, 'next', target())).toBeUndefined();
      expect(domainHandoffBlocker(f.params.spec, 'next', target(), true)).toMatch(/hostname|forward/i);
    });

    it.each([
      { dnsFirst: false, rollback: false, balancer: false }, { dnsFirst: false, rollback: true, balancer: false },
      { dnsFirst: true, rollback: false, balancer: false }, { dnsFirst: true, rollback: true, balancer: false },
      { dnsFirst: false, rollback: false, balancer: true }, { dnsFirst: false, rollback: true, balancer: true },
    ])('switches the DNS record and keeps the Worker until HTTPS is verified (DNS first $dnsFirst, rollback $rollback, load balancer $balancer)', async ({ dnsFirst, rollback, balancer }) => {
      const { f, target } = await moved();
      const env = f.params.spec.environments.next!;
      delete env.edgeDomain;
      delete f.params.spec.environments.production;
      env.domain = hostname;
      env.dns = { provider: 'cloudflare', zone: { id: 'zone', name: hostname, accountId: 'account' }, policy: { proxy: 'off' } };
      const additional = balancer || (dnsFirst && rollback);
      if (balancer) env.googleHttpsLoadBalancer = { hostname, service: 'web', dns: env.dns, redirectHttp: true };
      if (additional) {
        env.domains = [{ domain: hostname, service: 'web', dns: env.dns }];
        env.domain = 'other.example.com';
      }
      f.params.specRevision = new SpecStore().replace(f.params.project, f.params.spec).revision;
      vi.spyOn(engine, 'resolveEngineContext').mockResolvedValue({ environment: target(), adapter: {}, gcpProjectId: 'demo-project', region: 'us-central1' } as engine.EngineContext);
      const mapping = { state: 'present' as const, domain: hostname, uid: 'mapping-1', namespace: 'demo-project', serviceName: 'web-next', ready: false, certificate: 'pending',
        sourceFingerprint: 'mapped-native-identity', dnsRecords: [{ name: hostname, key: 'gcp_domain_a', type: 'A' as const, values: ['216.239.32.21'], ttl: 300, proxied: false }] };
      vi.spyOn(googleMapping, 'observeDomainMapping').mockResolvedValue(mapping);
      const redirect = vi.spyOn(googleOrigin, 'verifyDirectHttpRedirect').mockResolvedValue(true);
      if (balancer) {
        vi.spyOn(engineShared, 'openTofuEngine').mockResolvedValue({} as Awaited<ReturnType<typeof engineShared.openTofuEngine>>);
        vi.spyOn(googleFrontend, 'observeGoogleHttps').mockImplementation(async (_ctx, _selected, _path, _engine, _probe, host) => ({
          phase: mapping.ready ? 'serve' : 'certificate',
          records: mapping.ready ? [{ key: 'traffic', purpose: 'traffic', type: 'A', ttl: 300, proxied: false, name: host!, values: ['216.239.32.21'] }] : [],
          publicReady: false, httpReady: mapping.ready, fingerprint: 'observed-load-balancer',
        }));
      }
      vi.spyOn(googleOwnership, 'verifyGcpDomainEngineOwnership').mockResolvedValue({ ready: true });
      vi.spyOn(googleOrigin, 'directAddresses').mockResolvedValue(['216.239.32.21']);
      const probe = vi.spyOn(googleOrigin, 'verifyDirectHttps').mockResolvedValue(true);
      vi.spyOn(googleMapping, 'domainHttpsReady').mockResolvedValue(true);
      await expect(f.plan()).rejects.toThrow(/certificate/);
      expect(f.writes).toEqual([]);
      if (dnsFirst) {
        await expect(f.plan(true)).rejects.toThrow(/non-production/);
        env.production = false;
        f.params.specRevision = new SpecStore().replace(f.params.project, f.params.spec).revision;
        await expect(f.plan(true)).rejects.toThrow(/certificate/i);
        Object.assign(mapping, { waitingForCertificate: true });
      } else mapping.ready = true;
      if (balancer) {
        redirect.mockResolvedValueOnce(false);
        await expect(f.plan()).rejects.toThrow(/HTTP-to-HTTPS redirect/);
        expect(f.writes).toEqual([]);
      }
      const plan = await f.plan(dnsFirst);
      expect(plan.confirmActions).toEqual(['dns:' + f.trafficAddress]);
      if (balancer) expect(plan.actions.find(action => action.requiresConfirm)?.reason).toMatch(/restore the Worker/i);
      if (dnsFirst) {
        const warning = plan.actions.find(action => action.requiresConfirm)?.reason;
        expect(warning).toMatch(/HTTPS.*unavailable/);
        expect(warning).toContain(additional ? 'remove the example.com entry from domains' : 'remove the primary domain and its DNS settings');
        Object.assign(mapping, { waitingForCertificate: false });
      } else probe.mockResolvedValue(false);
      expect(await f.apply(plan)).toMatchObject({ result: { success: false } });
      expect(f.writes).toEqual([]);
      Object.assign(mapping, { waitingForCertificate: dnsFirst });
      probe.mockResolvedValue(!dnsFirst);
      expect(await f.apply(await f.plan(dnsFirst))).toMatchObject({ result: { success: true } });
      expect(f.writes).toEqual(['switch-cname-in-place']);
      if (balancer) expect(f.mutable.routeTo).toMatch(/^hv-lb-[a-f0-9]{12}\.example\.com$/);
      const checkRetirement = async () => {
        const original = { hostname, service: 'web', zone: { provider: 'cloudflare' as const, zoneName: hostname, zoneId: 'zone', scope: { accountId: 'account' } } };
        const ctx = { environment: target() } as engine.EngineContext;
        for (const removingDns of [true, false]) {
          await expect(googleFrontend.verifyFrontendRelease(f.ctx, f.params, ctx, original, removingDns)).rejects.toThrow(/public hostname still points/);
        }
      };
      if (balancer) {
        vi.spyOn(dnsConnections, 'resolveDnsConnection').mockResolvedValue({ observer: {
          observeZone: async () => ({ status: 'present', value: { visibility: 'public' } }),
          observeRecordSets: async () => ({ status: 'present', value: [{ values: [f.mutable.routeTo] }] }),
        } } as unknown as Awaited<ReturnType<typeof dnsConnections.resolveDnsConnection>>);
        await checkRetirement();
      }
      if (dnsFirst) {
        await expect(f.plan(true)).rejects.toThrow(/certificate/i);
        expect(f.mutable.script).toBe(true);
        if (!rollback) {
          mapping.ready = true;
          probe.mockResolvedValue(true);
          await expect(f.plan()).rejects.toThrow(/five-minute/);
        }
      } else await expect(f.plan()).rejects.toThrow(/five-minute/);
      expect(f.mutable.script).toBe(true);
      expect(f.mutable.cname).toBe(true);
      f.mutable.modifiedAt = new Date(Date.now() - 310_000).toISOString();
      if (rollback) {
        env.edgeDomain = { ...route };
        expect(projectSpecSchema.safeParse(f.params.spec).success).toBe(false);
        if (balancer) delete env.googleHttpsLoadBalancer;
        if (additional) env.domains = env.domains!.filter(item => item.domain !== hostname);
        else {
          delete env.domain;
          delete env.dns;
        }
        const restored = projectSpecSchema.parse(f.params.spec);
        f.params.specRevision = new SpecStore().replace(f.params.project, restored).revision;
        f.mutable.script = false;
        await expect(f.plan()).rejects.toThrow(/script/);
        f.mutable.script = true;
        expect(await f.apply(await f.plan())).toMatchObject({ result: { success: true } });
        expect(f.mutable.proxied).toBe(true);
        expect(f.mutable.routeTo).toBe(f.native);
        await expect(f.plan()).rejects.toThrow(/five minutes/);
        f.mutable.modifiedAt = new Date(Date.now() - 310_000).toISOString();
        expect(await f.apply(await f.plan())).toMatchObject({ result: { success: true } });
        expect(target().platformBindings.directDomainSwitch).toBeUndefined();
        expect(target().platformBindings.edgeDomain).toBeDefined();
        expect(f.writes).not.toContain('withdraw-route');
        return;
      }
      const withdraw = await f.plan();
      expect(withdraw.confirmActions).toEqual(['domain-handoff:withdraw:' + hostname]);
      expect(await f.apply(withdraw)).toMatchObject({ result: { success: true } });
      expect(f.writes).toEqual(['switch-cname-in-place', 'withdraw-route']);
      if (balancer) await checkRetirement();
      expect(target().platformBindings.directDomain).toBeDefined();
      expect(target().platformBindings.edgeDomain).toBeUndefined();
      const complete = await f.plan();
      expect(complete.confirmActions).toEqual([]);
      expect(complete.actions[0]?.reason).toContain('directly');
      expect(await f.apply(complete)).toMatchObject({ result: { success: true } });
      const cleanup = await f.plan(false, true);
      expect(cleanup.confirmActions).toEqual(['domain-handoff:retire-forwarder:' + hostname]);
      expect(await f.apply(cleanup)).toMatchObject({ result: { success: true } });
      expect(f.writes.at(-1)).toBe('remove-unused-script');
      expect(target().platformBindings.directDomain).toBeDefined();
      expect((await f.plan(false, true)).confirmActions).toEqual([]);
    });

    it('refuses to tear down an environment that still forwards a moved hostname and names the way out', async () => {
      const { f, target, teardown } = await moved();
      expect(await teardown()).toMatchObject({ ok: false, error: { details: { blocked: [
        expect.stringMatching(/forwards example\.com.*remove edgeDomain.*hv_plan scope="domain-handoff"/s)] } } });
      expect(target().platformBindings).toHaveProperty('edgeDomain');
      expect(f.writes).toEqual([]);
    });

    it('removes the DNS record, then the Worker and route, and only then forgets the hostname', async () => {
      const { f, target, donor, teardown, removeFromSpec, step, commands } = await moved();
      expect(donor().platformBindings).toHaveProperty('edgeDomainReleased');
      removeFromSpec();
      // Every other plan stays blocked and names the exact next step.
      expect(await teardown()).toMatchObject({ ok: false, error: { details: { blocked: [
        expect.stringMatching(/still forwards example\.com.*hv_plan scope="domain-handoff"/s)] } } });
      vi.spyOn(engine, 'engineWorkerStatus').mockResolvedValue({ workers: [], warnings: [] });
      vi.spyOn(secrets, 'secretAges').mockResolvedValue({ blocked: 'No secret ages in this fixture.' });
      expect(await commands.execute('hv_status', { project: f.params.project.name, env: 'next' })).toMatchObject({ ok: true,
        data: { edgeDomain: { state: 'unverified', worker: 'forwarder', reason: expect.stringMatching(/hv_plan scope="domain-handoff"/) } } });

      const [dnsAction] = await step(`dns:${f.trafficAddress}`);
      expect(dnsAction).toMatchObject({ type: 'destroy', requiresConfirm: true,
        reason: expect.stringMatching(/Stop forwarding example\.com.*DNS record.*stops working/s) });
      expect(f.writes).toEqual(['remove-cname']);
      expect(target().platformBindings).toHaveProperty('edgeDomain');
      expect(await teardown()).toMatchObject({ ok: false });

      const [edgeAction] = await step(releaseStep);
      expect(edgeAction).toMatchObject({ type: 'destroy', requiresConfirm: true,
        reason: expect.stringMatching(/Cloudflare Worker forwarder and the route.*next/s) });
      expect(f.writes).toEqual(['remove-cname', 'remove-worker-route']);
      expect(f.mutable).toMatchObject({ edge: 'gone', script: false });
      expect(target().platformBindings).not.toHaveProperty('edgeDomain');
      expect(target().platformBindings).not.toHaveProperty('dnsEngine_edge-domain');
      expect(donor().platformBindings).not.toHaveProperty('edgeDomainReleased');

      // The old source still names this target in the spec; that is its own, separate reason.
      const retired = structuredClone(f.params.spec);
      delete retired.environments.production;
      expect(domainHandoffBlocker(retired, 'next', target(), true)).toBeUndefined();
      expect(await commands.execute('hv_plan', { project: f.params.project.id, env: 'next', scope: 'domain-handoff' })).toMatchObject({ ok: false });
    });

    it('shares each step with teammates when the environment keeps its records in the project store', async () => {
      const { f, target, removeFromSpec, step, review } = await moved();
      const shared = { value: undefined as any, generation: 0 };
      vi.spyOn(movedDomainRecordDeps, 'store').mockResolvedValue({
        read: async () => shared.value === undefined ? { status: 'absent' } : { status: 'present', value: structuredClone(shared.value), generation: String(shared.generation) },
        write: async (value, generation) => {
          if (generation !== String(shared.generation)) return { ok: false, reason: 'changed' };
          shared.value = structuredClone(value);
          return { ok: true, generation: String(++shared.generation) };
        },
      });
      vi.spyOn(movedDomainRecordDeps, 'publishDnsState').mockResolvedValue({ lineage: '0f0e0d0c-0b0a-0908-0706-050403020100' });
      // The record was made before sharing existed: the next plan publishes it and says so.
      expect(await review()).toMatchObject({ ok: true, warnings: [expect.stringMatching(/now saved in the project's shared cloud storage/)] });
      expect(shared.value).toMatchObject({ record: { edgeDomain: { hostname }, released: { hostname } } });
      expect(await review()).not.toHaveProperty('warnings');
      removeFromSpec();
      await step(`dns:${f.trafficAddress}`);
      expect(vi.mocked(dns.executeDnsEngineSegment)).toHaveBeenLastCalledWith(expect.objectContaining({
        segment: expect.objectContaining({ projectStateDigest: 'c'.repeat(64) }),
      }));
      expect(shared.value).toMatchObject({ record: { edgeDomain: { hostname } } });
      await step(releaseStep);
      expect(shared.value).toEqual({ version: 1, environment: f.targetEnv.id, record: null });
      expect(target().platformBindings).not.toHaveProperty('edgeDomainShared');
      expect(f.writes).toEqual(['remove-cname', 'remove-worker-route']);
    });

    it('keeps forwarding when the owner puts edgeDomain back before applying anything', async () => {
      const { f, review, removeFromSpec } = await moved();
      removeFromSpec();
      expect(await review()).toMatchObject({ ok: true, data: { confirmActions: [`dns:${f.trafficAddress}`] } });
      f.params.spec.environments.next!.edgeDomain = route;
      f.params.specRevision = new SpecStore().replace(f.params.project, f.params.spec).revision;
      expect(await review()).toMatchObject({ ok: true, data: { confirmActions: [], actions: [{ type: 'noop' }] } });
      expect(f.writes).toEqual([]);
    });

    it.each(['changed', 'unreadable', 'no-access'] as const)('stops and keeps its record when the Cloudflare route is %s', async problem => {
      const { f, target, donor, review, removeFromSpec, step, commands } = await moved();
      removeFromSpec();
      await step(`dns:${f.trafficAddress}`);
      const saved = (await review()).data as { planId: string; confirmActions: string[] };
      expect(saved.confirmActions).toEqual([releaseStep]);
      const before = { target: target().platformBindings, donor: donor().platformBindings };
      if (problem === 'no-access') f.mutable.cloudflareMissing = true;
      else f.mutable.edge = problem;
      const applied = await commands.execute('hv_apply', { project: f.params.project.id, planId: saved.planId, confirmActions: saved.confirmActions });
      expect(applied).not.toMatchObject({ data: { applied: true } });
      expect(await review()).toMatchObject({ ok: false, error: { details: { blocked: [expect.stringMatching(/Nothing was removed/)] } } });
      expect(f.writes).toEqual(['remove-cname']);
      expect(f.mutable.script).toBe(true);
      expect(target().platformBindings).toEqual(before.target);
      expect(donor().platformBindings).toEqual(before.donor);
    });

    it('finishes on a second try after Cloudflare removed the route but not the Worker', async () => {
      const { f, target, donor, removeFromSpec, step } = await moved();
      removeFromSpec();
      await step(`dns:${f.trafficAddress}`);
      f.mutable.failAfterRouteRemoval = true;
      await step(releaseStep, false);
      expect(f.mutable).toMatchObject({ edge: 'gone', script: true });
      expect(target().platformBindings).toHaveProperty('edgeDomain');
      expect(target().platformBindings).toHaveProperty('dnsEngine_edge-domain');
      expect(donor().platformBindings).toHaveProperty('edgeDomainReleased');
      await step(releaseStep);
      expect(f.mutable.script).toBe(false);
      expect(target().platformBindings).not.toHaveProperty('edgeDomain');
      expect(target().platformBindings).not.toHaveProperty('dnsEngine_edge-domain');
      expect(donor().platformBindings).not.toHaveProperty('edgeDomainReleased');
      expect(f.writes).toEqual(['remove-cname', 'remove-worker-route', 'remove-worker-route']);
    });

    it('keeps the old environment’s marker when that environment has started its own DNS records since the move', async () => {
      const { f, target, donor, removeFromSpec, step } = await moved();
      f.ctx.repos.environments.updatePlatformBindings(f.sourceEnv.id, { dnsEngine: { fixture: 'records-started-after-the-move' } });
      removeFromSpec();
      await step(`dns:${f.trafficAddress}`);
      await step(releaseStep);
      expect(target().platformBindings).not.toHaveProperty('edgeDomain');
      expect(donor().platformBindings).toHaveProperty('edgeDomainReleased');
    });
  });
});
