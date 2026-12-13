import { awsDomainResource } from '../../services/aws-domain-resource.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../../adapters/db/sqlite.adapter.js';
import { ProjectRepository } from '../../../adapters/db/repositories/project.repository.js';
import { EnvironmentRepository } from '../../../adapters/db/repositories/environment.repository.js';
import { RunRepository } from '../../../adapters/db/repositories/run.repository.js';
import { ConvergeExecutor } from '../converge.executor.js';
import type { DnsZoneIdentity } from '../../ports/dns.port.js';
import { domainEngineKey } from '../../../adapters/providers/gcp/tofu/gcp-engine.backend.js';

const gcpZone: DnsZoneIdentity = { provider: 'gcp', zoneId: 'public-zone', zoneName: 'example.com', scope: { projectId: 'dns-project' } };
const cfZone: DnsZoneIdentity = { provider: 'cloudflare', zoneId: 'a'.repeat(32), zoneName: 'example.com', scope: { accountId: 'b'.repeat(32) } };
const awsZone: DnsZoneIdentity = { provider: 'aws', zoneId: 'Z12345', zoneName: 'example.com', scope: { accountId: '123456789012' } };
const azureZone: DnsZoneIdentity = { provider: 'azure', zoneId: '/subscriptions/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/resourceGroups/Dns/providers/Microsoft.Network/dnsZones/example.com',
  zoneName: 'example.com', scope: { subscriptionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', resourceGroup: 'Dns' } };
beforeEach(() => {
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(mkdtempSync(path.join(tmpdir(), 'hypervibe-dns-zone-lock-')), 'test.db')).migrate();
});
afterEach(() => SqliteAdapter.resetInstance());

function plan(label: string, zone: DnsZoneIdentity, arbitraryKeys?: string[]) {
  const projectId = new ProjectRepository().create({ name: label }).id;
  const environmentId = new EnvironmentRepository().create({ projectId, name: 'fixture' }).id;
  const segment = { id: `segment-${label}`, engine: 'opentofu', planDigest: 'saved-digest', configurationDigest: 'config-digest', engineVersion: '1.13.9', providerVersions: {} };
  const address = { gcp: 'google_dns_record_set.proof', cloudflare: 'cloudflare_dns_record.proof', aws: 'aws_route53_record.proof', azure: 'azurerm_dns_txt_record.proof' }[zone.provider];
  const action = { id: `dns:${address}`, type: 'update', resource: { kind: 'domain', name: 'example.com. TXT', provider: `dns-${zone.provider}` },
    verified: true, requiresConfirm: true, reason: 'Exact approved DNS contribution', metadata: { operation: 'dnsEngine', engineSegment: { ...segment, addresses: [address] } } };
  const document = { kind: 'hv_plan', scope: 'dns-engine', environmentName: 'fixture', specRevision: 1, observedFingerprint: null,
    actions: [action], ...(arbitraryKeys ? { lockResourceKeys: arbitraryKeys } : {}), dns: { descriptor: {
      version: 1, planId: `engine-plan-${label}`, segment, state: { provider: `dns-${zone.provider}`, projectId, environmentId, partition: 'environment' },
      zone, owner: 'domain', domain: 'app.example.com', connectionId: 'verified-connection', zoneFingerprint: 'provider-observed-scope', payloadEncrypted: 'private-plan-ciphertext',
    } } };
  const planRunId = new RunRepository().create({ projectId, environmentId, type: 'plan', plan: document }).id;
  expect(new ConvergeExecutor().loadPlan(planRunId)).not.toHaveProperty('error');
  return { planRunId, address, actionId: action.id };
}

function infrastructurePlan(label: string, zone: DnsZoneIdentity, mode: 'mapping' | 'forget' | 'service', claims: unknown = { 'app.example.com': { zone } }, additional = false) {
  const projectId = new ProjectRepository().create({ name: label }).id;
  const environmentId = new EnvironmentRepository().create({ projectId, name: 'fixture' }).id;
  const segment = { id: `segment-${label}`, engine: 'opentofu', planDigest: 'saved-digest', configurationDigest: 'config-digest', engineVersion: '1.13.9', providerVersions: {} };
  const address = mode === 'service' ? 'google_cloud_run_v2_service.web' : `google_cloud_run_domain_mapping.${domainEngineKey('app.example.com', additional)}`;
  const action = { id: mode === 'service' ? 'service:web' : mode === 'forget' ? 'domain-forget:app.example.com' : 'domain:app.example.com',
    type: mode === 'mapping' ? 'destroy' : 'update', resource: { kind: mode === 'service' ? 'service' : 'domain', name: mode === 'service' ? 'web' : 'app.example.com', provider: 'gcp' },
    verified: true, requiresConfirm: true, reason: 'Release only the exact persisted domain claim', metadata: mode === 'forget'
      ? { operation: 'gcpDomainForget', domain: 'app.example.com' } : { engineSegment: { ...segment, addresses: [address] } } };
  const planRunId = new RunRepository().create({ projectId, environmentId, type: 'plan', plan: { kind: 'hv_plan', scope: 'infrastructure-engine',
    engine: { planId: `engine-plan-${label}`, domainClaims: claims }, environmentName: 'fixture', specRevision: 1, observedFingerprint: null,
    actions: [action], lockResourceKeys: ['arbitrary-user-infrastructure-lock'] } }).id;
  return { planRunId, address, actionId: action.id };
}

function awsDomainPlan(label: string, kind: 'certificate' | 'distribution', dns = { provider: 'aws', zone: { id:'Z12345', name:'example.com', accountId:'123456789012' } },
  additional?: { domain: string; addressFor?: string }) {
  const projectId = new ProjectRepository().create({ name: label }).id;
  const environmentId = new EnvironmentRepository().create({projectId,name:'fixture'}).id;
  const domain = additional?.domain ?? 'app.example.com';
  const {actionId, name} = awsDomainResource(domain, Boolean(additional), kind);
  const address = awsDomainResource(additional?.addressFor ?? domain, Boolean(additional), kind).address;
  const engineSegment = {engine:'opentofu',id:'opentofu:' + label,addresses:[address],engineVersion:'1.13.9',providerVersions:{aws:'6.70.0'},
    planDigest:'saved-digest',configurationDigest:'config-digest'};
  const resource = { provider:'aws',kind:'domain',name };
  const review = {intent:{domain,serviceName:'web', ...(additional && { additional: true })},identity:'e'.repeat(64),retire:false,dns};
  const planRunId = new RunRepository().create({ projectId,environmentId,type:'plan',plan:{kind:'hv_plan',scope:'infrastructure-engine',
    environmentName:'fixture',specRevision:1,observedFingerprint:null,engine:{planId:label,
      ...(additional ? { domainReviews: [review] } : { domainReview: review })},
    actions:[{id:actionId,type:'create',resource,verified:true,requiresConfirm:true,reason:'Reviewed AWS domain resource',metadata:{engineSegment}}] } }).id;
  return {planRunId, actionId, address};
}

async function crossScope(first: ReturnType<typeof plan>, second: ReturnType<typeof plan>, expectConflict = true) {
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void; const started = new Promise<void>(resolve => { entered = resolve; });
  expect(new ConvergeExecutor().loadPlan(first.planRunId)).not.toHaveProperty('error');
  expect(new ConvergeExecutor().loadPlan(second.planRunId)).not.toHaveProperty('error');
  const running = new ConvergeExecutor().execute({ planRunId: first.planRunId, currentSpecRevision: 1, confirmActions: [first.actionId],
    handler: async () => { entered(); await gate; return { success: true, message: 'Fixture domain claim released.' }; },
    segmentHandler: async () => { entered(); await gate; return { outcomes: { [first.address]: 'succeeded' }, diagnostics: [] }; } });
  await started;
  const handler = vi.fn(async () => ({ success: true, message: 'Fixture domain claim released.' }));
  const segmentHandler = vi.fn(async () => ({ outcomes: { [second.address]: 'succeeded' as const }, diagnostics: [] }));
  try {
    const result = await new ConvergeExecutor().execute({ planRunId: second.planRunId, currentSpecRevision: 1, confirmActions: [second.actionId], handler, segmentHandler });
    expect(result.success).toBe(!expectConflict);
    if (expectConflict) { expect(result.conflict?.kind).toBe('resource_in_progress'); expect(handler).not.toHaveBeenCalled(); expect(segmentHandler).not.toHaveBeenCalled(); }
  } finally { release(); await running; }
}

async function competing(firstZone: DnsZoneIdentity, secondZone: DnsZoneIdentity, expectConflict: boolean) {
  const first = plan('first-app', firstZone, ['arbitrary-user-key-one']);
  const second = plan('second-app', secondZone, ['arbitrary-user-key-two']);
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void; const started = new Promise<void>(resolve => { entered = resolve; });
  const firstApply = new ConvergeExecutor().execute({ planRunId: first.planRunId, currentSpecRevision: 1, confirmActions: [first.actionId], handler: vi.fn(),
    segmentHandler: async () => { entered(); await gate; return { outcomes: { [first.address]: 'succeeded' }, diagnostics: [] }; } });
  await started;
  const secondHandler = vi.fn(async () => ({ outcomes: { [second.address]: 'succeeded' as const }, diagnostics: [] }));
  try {
    const result = await new ConvergeExecutor().execute({ planRunId: second.planRunId, currentSpecRevision: 1, confirmActions: [second.actionId], handler: vi.fn(), segmentHandler: secondHandler });
    if (expectConflict) {
      expect(result).toMatchObject({ success: false, conflict: { kind: 'resource_in_progress' }, receipts: [] });
      expect(secondHandler).not.toHaveBeenCalled();
    } else { expect(result.success).toBe(true); expect(secondHandler).toHaveBeenCalledOnce(); }
  } finally { release(); await firstApply; }
}

describe('DNS zone authority is serialized across application projects', () => {
  it.each(['certificate','distribution'] as const)('executes a saved AWS %s action with its exact DNS zone', async kind => {
    const selected = awsDomainPlan('aws-site',kind);
    const segmentHandler = vi.fn(async () => ({outcomes:{ [selected.address]: 'succeeded' as const }, diagnostics:[]}));
    const result = await new ConvergeExecutor().execute({planRunId:selected.planRunId,currentSpecRevision:1,
      confirmActions:[selected.actionId],handler:vi.fn(),segmentHandler});
    expect(result).toMatchObject({success:true}); expect(segmentHandler).toHaveBeenCalledOnce();
  });
  it('serializes a CloudFront alias change against an in-flight DNS writer in the same native zone', async () => {
    await crossScope(plan('dns-writer',awsZone),awsDomainPlan('edge-app','distribution'));
    await crossScope(awsDomainPlan('second-edge','distribution'),plan('second-writer',awsZone));
  });
  it('locks a secondary CloudFront hostname against a DNS writer and rejects a sibling resource substituted at its address', async () => {
    const selected = awsDomainPlan('additional-api', 'distribution', undefined, { domain: 'api.example.com' });
    await crossScope(plan('publisher-app', awsZone), selected);
    const mixed = awsDomainPlan('mixed-alias', 'distribution', undefined, { domain: 'api.example.com', addressFor: 'www.example.com' });
    const segmentHandler = vi.fn();
    const result = await new ConvergeExecutor().execute({ planRunId: mixed.planRunId, currentSpecRevision: 1, confirmActions: [mixed.actionId], handler: vi.fn(), segmentHandler });
    expect(result.success).toBe(false); expect(result.applyRunId).toBeUndefined(); expect(segmentHandler).not.toHaveBeenCalled();
  });
  it('rejects an AWS claim whose reviewed DNS zone does not own its hostname', async () => {
    const selected = awsDomainPlan('wrong-zone','distribution',{provider:'aws',zone:{id:'ZOTHER',name:'elsewhere.com',accountId:'123456789012'}});
    const segmentHandler = vi.fn();
    const result = await new ConvergeExecutor().execute({planRunId:selected.planRunId,currentSpecRevision:1,confirmActions:[selected.actionId],handler:vi.fn(),segmentHandler});
    expect(result.success).toBe(false); expect(result.applyRunId).toBeUndefined(); expect(segmentHandler).not.toHaveBeenCalled();
  });
  it.each([gcpZone, cfZone, awsZone, azureZone])('prevents concurrent applies in the same $provider native zone', async zone => {
    await competing(zone, { ...zone, zoneName: 'EXAMPLE.COM.' }, true);
  });
  it('canonicalizes Azure native scope casing before deriving the lock', async () => {
    await competing(azureZone, { ...azureZone, zoneId: azureZone.zoneId.toUpperCase(),
      scope: { subscriptionId: azureZone.scope.subscriptionId!.toUpperCase(), resourceGroup: 'dns' } }, true);
  });
  it('allows independent DNS zones to apply concurrently', async () => {
    await competing(gcpZone, { ...gcpZone, zoneId: 'different-zone' }, false);
  });
  it.each(['mapping', 'forget'] as const)('holds the DNS zone while GCP %s releases its claim', async mode => {
    await crossScope(infrastructurePlan('release-app', gcpZone, mode), plan('publisher-app', gcpZone));
  });
  it.each(['gcp-domain', 'gcp-domain-94e85b34a33dab09e6b2'])('executes a saved mapping claim with its reviewed owner %s', async owner => {
    const selected = infrastructurePlan('owned-mapping', gcpZone, 'mapping', { 'app.example.com': { zone: gcpZone, owner } }, owner !== 'gcp-domain');
    const segmentHandler = vi.fn(async () => ({ outcomes: { [selected.address]: 'succeeded' as const }, diagnostics: [] }));
    const result = await new ConvergeExecutor().execute({ planRunId: selected.planRunId, currentSpecRevision: 1,
      confirmActions: [selected.actionId], handler: vi.fn(), segmentHandler });
    expect(result).toMatchObject({ success: true });
    expect(segmentHandler).toHaveBeenCalledOnce();
  });
  it.each(['mapping', 'forget'] as const)('blocks GCP %s release while a DNS apply owns the zone', async mode => {
    await crossScope(plan('publisher-app', gcpZone), infrastructurePlan('release-app', gcpZone, mode));
  });
  it('does not lock a zone merely because an unrelated hosting plan retains a domain claim', async () => {
    await crossScope(infrastructurePlan('hosting-app', gcpZone, 'service'), plan('publisher-app', gcpZone), false);
  });
  it.each([undefined, { 'app.example.com': { zone: gcpZone, owner: 'gcp-domain-00000000000000000000' } },
    { 'app.example.com': { zone: { ...gcpZone, scope: {} } } },
    { 'app.example.com': { zone: { ...gcpZone, scope: { projectId: 'dns-project', unexpected: 'untrusted' } } } }])('rejects missing or malformed exact domain-claim zone evidence before reserving or executing', async claims => {
    const selected = infrastructurePlan('release-app', gcpZone, 'mapping', claims === undefined ? {} : claims);
    const handler = vi.fn(); const segmentHandler = vi.fn();
    const result = await new ConvergeExecutor().execute({ planRunId: selected.planRunId, currentSpecRevision: 1, confirmActions: [selected.actionId], handler, segmentHandler });
    expect(result.success).toBe(false); expect(result.applyRunId).toBeUndefined();
    expect(handler).not.toHaveBeenCalled(); expect(segmentHandler).not.toHaveBeenCalled();
  });

  it('locks every DNS zone covered by a batched dns-engine plan and rejects malformed batches', async () => {
    const projectId = new ProjectRepository().create({ name: 'batched-app' }).id;
    const environmentId = new EnvironmentRepository().create({ projectId, name: 'prod' }).id;
    const makeEntry = (label: string, zone: DnsZoneIdentity, owner: string, domain: string) => {
      const segment = { id: `opentofu:batch-${label}`, engine: 'opentofu' as const, planDigest: `digest-${label}`, configurationDigest: `cfg-${label}`, engineVersion: '1.13.9', providerVersions: {} };
      const address = zone.provider === 'cloudflare' ? `cloudflare_dns_record.${label}` : `aws_route53_record.${label}`;
      return {
        action: { id: `dns:${address}`, type: 'update' as const, resource: { kind: 'domain' as const, name: `${domain}. CNAME`, provider: `dns-${zone.provider}` },
          verified: true, requiresConfirm: true, reason: `Update ${domain}`, metadata: { operation: 'dnsEngine', engineSegment: { ...segment, addresses: [address] } } },
        entry: { descriptor: { version: 1 as const, planId: `batch-${label}`, segment,
          state: { provider: `dns-${zone.provider}` as const, projectId, environmentId: `${environmentId}--${owner}`, partition: 'environment' as const },
          zone, owner, domain, connectionId: `conn-${label}`, zoneFingerprint: `fp-${label}`, payloadEncrypted: `cipher-${label}` } },
        address,
      };
    };
    const first = makeEntry('one', cfZone, 'aws-domain-1', 'example.com');
    const second = makeEntry('two', awsZone, 'aws-domain-2', 'www.example.org');
    const batchRunId = new RunRepository().create({ projectId, environmentId, type: 'plan', plan: {
      kind: 'hv_plan', scope: 'dns-engine', environmentName: 'prod', specRevision: 1, observedFingerprint: null,
      actions: [first.action, second.action], dns: { entries: [first.entry, second.entry] },
    } }).id;
    expect(new ConvergeExecutor().loadPlan(batchRunId)).not.toHaveProperty('error');
    const competingSecondZone = plan('other-aws-writer', awsZone);
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void; const started = new Promise<void>(resolve => { entered = resolve; });
    const running = new ConvergeExecutor().execute({ planRunId: batchRunId, currentSpecRevision: 1,
      confirmActions: [first.action.id, second.action.id], handler: vi.fn(),
      segmentHandler: async (segment) => {
        if (segment.id === first.entry.descriptor.segment.id) { entered(); await gate; return { outcomes: { [first.address]: 'succeeded' }, diagnostics: [] }; }
        return { outcomes: { [second.address]: 'succeeded' }, diagnostics: [] };
      } });
    await started;
    const blockedHandler = vi.fn();
    try {
      const blocked = await new ConvergeExecutor().execute({ planRunId: competingSecondZone.planRunId, currentSpecRevision: 1,
        confirmActions: [competingSecondZone.actionId], handler: vi.fn(), segmentHandler: blockedHandler });
      expect(blocked).toMatchObject({ success: false, conflict: { kind: 'resource_in_progress' }, receipts: [] });
      expect(blockedHandler).not.toHaveBeenCalled();
    } finally { release(); expect((await running).success).toBe(true); }

    const duplicateDomain = new RunRepository().create({ projectId, environmentId, type: 'plan', plan: {
      kind: 'hv_plan', scope: 'dns-engine', environmentName: 'prod', specRevision: 1, observedFingerprint: null,
      actions: [first.action, second.action], dns: { entries: [first.entry, { ...second.entry, descriptor: { ...second.entry.descriptor, domain: 'example.com' } }] },
    } }).id;
    expect(new ConvergeExecutor().loadPlan(duplicateDomain)).toHaveProperty('error');

    const unreferencedEntry = new RunRepository().create({ projectId, environmentId, type: 'plan', plan: {
      kind: 'hv_plan', scope: 'dns-engine', environmentName: 'prod', specRevision: 1, observedFingerprint: null,
      actions: [first.action], dns: { entries: [first.entry, second.entry] },
    } }).id;
    expect(new ConvergeExecutor().loadPlan(unreferencedEntry)).toHaveProperty('error');
  });

  it('loads and executes a shared-state dns-engine plan with projectStateDigest and rejects malformed or mismatched digests', async () => {
    const projectId = new ProjectRepository().create({ name: 'shared-dns-app' }).id;
    const environmentId = new EnvironmentRepository().create({ projectId, name: 'staging' }).id;
    const digest = 'a'.repeat(64);
    const address = 'cloudflare_dns_record.traffic';
    const save = (descriptorDigest: string | undefined, actionDigest: string | undefined) => {
      const base = { id: 'opentofu:shared-release', engine: 'opentofu' as const, planDigest: 'saved-digest', configurationDigest: 'config-digest', engineVersion: '1.13.9', providerVersions: { cloudflare: '5.19.1' } };
      const descriptorSegment = descriptorDigest === undefined ? base : { ...base, projectStateDigest: descriptorDigest };
      const actionSegment = actionDigest === undefined ? { ...base, addresses: [address] } : { ...base, projectStateDigest: actionDigest, addresses: [address] };
      const action = { id: `dns:${address}`, type: 'destroy' as const, resource: { kind: 'domain' as const, name: 'staging.example.com', provider: 'dns-cloudflare' },
        verified: true, requiresConfirm: true, reason: 'Stop forwarding staging.example.com', metadata: { operation: 'dnsEngine', engineSegment: actionSegment } };
      return new RunRepository().create({ projectId, environmentId, type: 'plan', plan: {
        kind: 'hv_plan', scope: 'dns-engine', environmentName: 'staging', specRevision: 1, observedFingerprint: null, actions: [action],
        dns: { descriptor: { version: 1, planId: 'shared-release', segment: descriptorSegment,
          state: { provider: 'dns-cloudflare', projectId, environmentId, partition: 'environment' },
          zone: cfZone, owner: 'edge-domain', domain: 'staging.example.com', connectionId: 'verified-connection',
          zoneFingerprint: 'provider-observed-scope', payloadEncrypted: 'private-plan-ciphertext' } },
      } }).id;
    };

    const validPlanId = save(digest, digest);
    const loaded = new ConvergeExecutor().loadPlan(validPlanId);
    expect(loaded).not.toHaveProperty('error');
    const seenSegments: Array<{ projectStateDigest?: string }> = [];
    const applied = await new ConvergeExecutor().execute({
      planRunId: validPlanId, currentSpecRevision: 1, confirmActions: [`dns:${address}`], handler: vi.fn(),
      segmentHandler: async segment => { seenSegments.push(segment); return { outcomes: { [address]: 'succeeded' }, diagnostics: [] }; },
    });
    expect(applied.success).toBe(true);
    expect(seenSegments).toEqual([expect.objectContaining({ projectStateDigest: digest })]);

    expect(new ConvergeExecutor().loadPlan(save('not-a-sha256', 'not-a-sha256'))).toHaveProperty('error');
    expect(new ConvergeExecutor().loadPlan(save(digest, 'b'.repeat(64)))).toHaveProperty('error');
    expect(new ConvergeExecutor().loadPlan(save(digest, undefined))).toHaveProperty('error');
  });
});
