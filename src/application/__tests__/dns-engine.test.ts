import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { createCommandContext } from '../context.js';
import { cloudDomainDnsOwner, dnsEngineState, edgeDomainDnsHoldings, observeEdgeDomainDns, ownedCloudDnsDomains, ownedGcpDnsDomains } from '../dns-engine.js';
import type { HandoffReview } from '../../domain/plan/domain-handoff.js';
import type { OpenTofuEngine } from '../../adapters/engine/opentofu/engine.js';
import { redactEngineOutput } from '../../adapters/engine/opentofu/runner.js';
import { executeDnsEngineSegment, executeDnsOwnershipReconciliation, gcpDomainDnsOwner, hasOwnedDnsRecords, prepareDnsEnginePlan, readDnsOwnedRecords, type DesiredDnsRecord, type DnsEngineDependencies, type DnsPreparedPlan } from '../dns-engine.js';
import type { DnsObservation, DnsObservedRecord, DnsRecordType, DnsZoneIdentity, DnsZoneObservation } from '../../domain/ports/dns.port.js';
import type { EngineActionSegment, EngineConfiguration, EngineSegmentResult } from '../../domain/ports/infrastructure-engine.port.js';
import { engineSegmentOf } from '../../domain/ports/infrastructure-engine.port.js';
import type { PlanAction } from '../../domain/plan/plan.types.js';
import type { EnvironmentSpec } from '../../domain/spec/spec.schema.js';

// These are synthetic application-boundary tests. Provider wire semantics are
// independently reconstructed in dns-observation.api-contract.test.ts. The
// expected ownership decisions follow AGENTS.md: native identity, exact current
// adoption, no mutation on unknown/stale evidence, preserve unrelated values.
const name = 'app.example.com';
const gcpZone: DnsZoneIdentity = { provider: 'gcp', zoneId: 'dns-zone', zoneName: 'example.com', scope: { projectId: 'dns-project' } };
const gcpNativeId = 'projects/dns-project/managedZones/dns-zone/rrsets/app.example.com./TXT';
const cfZoneId = '023e105f4ecef8ad9ca31a8372d0c353';
const cfRecordId = '023e105f4ecef8ad9ca31a8372d0c354';
const desired: DesiredDnsRecord = { key: 'verification', name, type: 'TXT', values: ['private-verification-token'], ttl: 300 };
const segment: Omit<EngineActionSegment, 'addresses'> = { id: 'saved-dns-segment', engine: 'opentofu', planDigest: 'reviewed-plan-digest',
  configurationDigest: 'reviewed-configuration-digest', engineVersion: '1.12.2', providerVersions: { google: '8.9.0' } };

beforeEach(() => {
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(mkdtempSync(path.join(tmpdir(), 'hypervibe-dns-engine-')), 'test.db')).migrate();
});
afterEach(() => { SqliteAdapter.resetInstance(); });

function fixture(provider: 'gcp' | 'aws' | 'cloudflare' = 'gcp') {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'dns-boundary', gitRemoteUrl: 'https://github.com/fixture-owner/dns-boundary.git', defaultPlatform: 'cloudrun' });
  const environment = ctx.repos.environments.create({ projectId: project.id, name: 'fixture' });
  const identity: DnsZoneIdentity = provider === 'gcp' ? gcpZone
    : provider === 'aws' ? { provider, zoneId: 'Z123', zoneName: 'example.com', scope: { accountId: '123456789012' } }
    : { provider, zoneId: cfZoneId, zoneName: 'example.com', scope: { accountId: '023e105f4ecef8ad9ca31a8372d0c355' } };
  const zone: DnsZoneObservation = { identity, providerNativeId: provider === 'gcp' ? '123456' : cfZoneId, visibility: 'public', dnssec: 'disabled', nameservers: ['ns.example.net'] };
  const spec = { hosting: { provider: 'cloudrun' }, domain: name,
    dns: { provider, zone: { id: identity.zoneId, name: identity.zoneName, ...identity.scope }, connectionScope: 'fixture-owner/dns-boundary', policy: { proxy: 'off' } } } as EnvironmentSpec;
  const observations = new Map<string, DnsObservation<DnsObservedRecord[]>>();
  let connectionId = 'verified-dns-connection'; let actionType: PlanAction['type'] = 'create';
  let rawState: unknown = { format_version: '1.0', values: { root_module: { resources: [] } } };
  let privateProjection: unknown;
  let applyEffects = () => {};
  let applyOutcome: 'succeeded' | 'failed' = 'succeeded';
  const observeZone = vi.fn(async (): Promise<DnsObservation<DnsZoneObservation>> => ({ status: 'present', value: structuredClone(zone) }));
  const observeRecordSets = vi.fn(async (owner: string, type: DnsRecordType): Promise<DnsObservation<DnsObservedRecord[]>> =>
    structuredClone(observations.get(`${owner.toLowerCase().replace(/\.$/, '')}|${type}`) ?? { status: 'absent' }));
  const plan = vi.fn(async (params: { configuration: EngineConfiguration; planId: string }) => ({
    ok: true, segment, blockers: [], unmanagedDeletes: [],
    actions: Object.entries(params.configuration.resources).map(([address, mapping]): PlanAction => ({
      id: mapping.actionId, type: actionType, resource: { kind: 'domain', name: mapping.name, provider: `dns-${provider}` },
      verified: true, reason: 'Synthetic exact saved engine plan', metadata: { engineSegment: { ...segment, addresses: [address] } },
    })),
  }));
  const apply = vi.fn(async (params: { approvedAddresses: string[] }): Promise<EngineSegmentResult> => {
    applyEffects(); return { outcomes: Object.fromEntries(params.approvedAddresses.map(address => [address, applyOutcome])), diagnostics: [] };
  });
  const inspectState = vi.fn(async (params: { project: (value: unknown) => unknown }) => {
    privateProjection = params.project(rawState); return { ok: true, present: true, value: privateProjection };
  });
  const connect = vi.fn(async () => ({ observer: { observeZone, observeRecordSets }, auth: { env: { PRIVATE_DNS_CREDENTIAL: 'private-auth-token' }, redact: ['private-auth-token'] }, connectionId, connectionProvider: provider === 'gcp' ? 'gcp-dns' : 'cloudflare' }));
  const deps: DnsEngineDependencies = { connect: connect as DnsEngineDependencies['connect'],
    engine: async () => ({ plan, apply, inspectState }) as unknown as Awaited<ReturnType<DnsEngineDependencies['engine']>>,
    security: async () => ({ status: 'observed', basis: 'public-validating-resolver', resolver: 'dns.google', dnssec: 'not_validated',
      caa: { status: 'unrestricted', issuerCompatibility: 'not_restricted' }, guidance: 'Synthetic public DNS security evidence.' }),
  };
  const fresh = () => ctx.repos.environments.findById(environment.id)!;
  const prepare = (records: DesiredDnsRecord[] = [desired], owner = 'domain', remove = false) => prepareDnsEnginePlan({
    ctx, project, environment: fresh(), environmentSpec: spec, domain: name, records, owner, remove,
  }, deps);
  const execute = async (prepared: DnsPreparedPlan, specRevisions?: { reviewed: number; current: number }) => {
    expect(prepared.blocked).toBeUndefined(); expect(prepared.descriptor).toBeDefined();
    const addresses = prepared.actions.flatMap(action => engineSegmentOf(action)?.addresses ?? []);
    return executeDnsEngineSegment({ ctx, project, environment: fresh(), descriptor: prepared.descriptor!, segment: { ...segment, addresses }, members: prepared.actions, specRevisions }, deps);
  };
  const observe = (values: string[], nativeId = provider === 'gcp' ? gcpNativeId : `${cfZoneId}/${cfRecordId}`, type: DnsRecordType = 'TXT') => observations.set(`${name}|${type}`,
    { status: 'present', value: [{ nativeId, name: `${name}.`, type, values, ttl: 300, ...(provider === 'cloudflare' ? { proxied: false } : {}) }] });
  const engineState = (address: string, nativeId: string) => { rawState = { format_version: '1.0', values: { root_module: { resources: [
    { mode: 'managed', address, values: { id: nativeId, content: 'private-verification-token', provider_credential: 'private-auth-token' } },
  ] } } }; };
  return { ctx, project, environment, fresh, identity, zone, spec, observations, prepare, execute, observe, engineState, deps,
    reconcile: (prepared: DnsPreparedPlan) => executeDnsOwnershipReconciliation({ ctx, project, environment: fresh(), descriptor: prepared.descriptor! }, deps),
    plan, apply, inspectState, connect, observeZone, observeRecordSets, privateProjection: () => privateProjection,
    actionType: (value: PlanAction['type']) => { actionType = value; }, connection: (value: string) => { connectionId = value; },
    effects: (callback: () => void) => { applyEffects = callback; }, outcome: (value: 'succeeded' | 'failed') => { applyOutcome = value; },
    rawState: (value: unknown) => { rawState = value; } };
}

describe('DNS shared application authority', () => {
  const traffic = { key: 'route', name, type: 'A' as const, purpose: 'traffic' as const, values: ['192.0.2.8'], ttl: 300 };
  it('returns only an exact public traffic record for a fresh custom hostname, then separately reviews the saved DNS choice', async () => {
    const f = fixture('cloudflare'); f.spec.hosting.provider = 'aws'; delete f.spec.dns!.policy;
    const owner = cloudDomainDnsOwner('aws', name);
    const route = { ...traffic, type: 'CNAME' as const, values: ['d123example.cloudfront.net'] };
    const id = cfZoneId + '/' + cfRecordId;
    f.observe(['old.example.net'], id, 'CNAME');
    const draft = await f.prepare([route], owner);
    expect(draft).toMatchObject({ ready:false, actions:[], suggestedDns:{
      ...f.spec.dns, policy:{proxy:'off'}, adoptRecords:[{id, name, type:'CNAME', values:['old.example.net']}],
    } });
    expect(f.plan).not.toHaveBeenCalled();
    f.spec.dns = draft.suggestedDns!;
    f.actionType('update');
    expect((await f.prepare([route], owner)).actions[0]).toMatchObject({ requiresConfirm:true,
      reason: expect.stringContaining('from old.example.net to d123example.cloudfront.net') });
    f.observe(['changed.example.net'], id, 'CNAME');
    expect((await f.prepare([route], owner)).suggestedDns).toBeUndefined();
    f.spec.dns!.adoptRecords![0]!.id = 'wrong-id';
    expect((await f.prepare([route], owner)).suggestedDns).toBeUndefined();
    f.spec.dns!.adoptRecords = [{ id: 'existing-proof', name: '_verify.example.com', type: 'TXT', values: ['previous-verification-material'] }];
    const otherSelection = await f.prepare([route], owner);
    expect(JSON.stringify(otherSelection)).not.toContain('previous-verification-material');
    delete f.spec.dns!.adoptRecords;
    f.observe(['192.0.2.9'], 'second', 'A');
    expect((await f.prepare([route], owner)).suggestedDns).toBeUndefined();
  });
  it('preserves the existing apex A route when Azure needs a certificate and effective CAA allows only Let’s Encrypt', async () => {
    const f = fixture();
    const domain = 'example.com';
    const id = 'projects/dns-project/managedZones/dns-zone/rrsets/example.com./A';
    const old = { nativeId: id, name: domain, type: 'A' as const, values: ['192.0.2.20'], ttl: 300 };
    f.observations.set(domain + '|A', { status: 'present', value: [old] });
    f.spec.hosting.provider = 'azure';
    f.spec.domain = domain;
    f.spec.dns!.adoptRecords = [{ id, name: domain, type: 'A', values: old.values }];
    f.actionType('update');
    const { inspectDomainSecurity } = await import('../../domain/services/domain-security.service.js');
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const u = new URL(String(input)), name = u.searchParams.get('name')!, type = Number(u.searchParams.get('type'));
      return Response.json({ Status: 0, TC: false, AD: false, CD: false, Question: [{ name, type }],
        Answer: type === 257 && name === domain ? [{ name, type, data: '0 issue "letsencrypt.org"' }] : [] });
    });
    try {
      const plan = await prepareDnsEnginePlan({ ctx: f.ctx, project: f.project, environment: f.fresh(), environmentSpec: f.spec,
        domain, owner: cloudDomainDnsOwner('azure', domain), requiredCertificateIssuer: 'digicert.com',
        records: [{ key: 'azure_traffic', name: domain, type: 'A', values: ['20.1.2.3'], ttl: 300, purpose: 'traffic' }],
      }, { ...f.deps, security: inspectDomainSecurity });
      expect(plan.blocked?.join(' ')).toMatch(/CAA.*digicert.com/i);
      expect(plan.actions).toEqual([]);
      expect(f.plan).not.toHaveBeenCalled();
    } finally { fetch.mockRestore(); }
  });

  it('plans a single A route takeover only with the exact existing record and current addresses for review', async () => {
    const f = fixture();
    const nativeId = gcpNativeId.replace(/TXT$/, 'A');
    f.observe(['192.0.2.1', '192.0.2.2'], nativeId, 'A');
    expect((await f.prepare([traffic])).blocked).toBeDefined();
    f.spec.dns!.adoptRecords = [{ id: nativeId, name, type: 'A', values: ['192.0.2.1', '192.0.2.2'] }];
    f.actionType('update');
    const planned = await f.prepare([traffic]);
    expect(planned.blocked).toBeUndefined();
    const resource = (f.plan.mock.lastCall![0].configuration.files['dns.tf.json'] as { resource: { google_dns_record_set: Record<string, unknown> } }).resource.google_dns_record_set;
    expect(Object.values(resource)).toMatchObject([{ rrdatas: ['192.0.2.8'] }]);
    expect(planned.actions[0]!.reason).toContain('192.0.2.1, 192.0.2.2');
    expect(planned.actions[0]!.reason).toContain('192.0.2.8');
    f.observe(['192.0.2.3'], nativeId, 'A');
    expect(Object.values((await f.execute(planned)).outcomes)).toEqual(['not_started']);
    expect(f.apply).not.toHaveBeenCalled();
  });
  it('blocks an A traffic cutover when a second address family or another Cloudflare record serves the hostname', async () => {
    const f = fixture('cloudflare');
    f.observe(['2001:db8::a'], undefined, 'AAAA');
    expect((await f.prepare([traffic])).blocked).toBeDefined();
    f.observations.clear();
    f.observe(['192.0.2.7'], undefined, 'A');
    expect((await f.prepare([traffic])).blocked).toBeDefined();
  });
  it('keeps an apply pending if another address family starts serving the hostname during the write', async () => {
    const f = fixture();
    const planned = await f.prepare([traffic]);
    const nativeId = gcpNativeId.replace(/TXT$/, 'A');
    f.engineState(engineSegmentOf(planned.actions[0])!.addresses[0], nativeId);
    f.effects(() => {
      f.observe(traffic.values, nativeId, 'A');
      f.observe(['2001:db8::9'], gcpNativeId.replace(/TXT$/, 'AAAA'), 'AAAA');
    });
    expect(Object.values((await f.execute(planned)).outcomes)).toEqual(['unknown']);
  });
  it('discovers an interrupted CloudFront alias apply in its own DNS slot and blocks outside route changes during recovery', async () => {
    const f = fixture('aws');
    const owner = cloudDomainDnsOwner('aws', name);
    expect(cloudDomainDnsOwner('aws', `${name.toUpperCase()}.`)).toBe(owner);
    expect(cloudDomainDnsOwner('azure', name)).not.toBe(owner);
    expect(dnsEngineState(f.fresh(), 'aws', owner)).not.toEqual(dnsEngineState(f.fresh(), 'aws'));
    const record = { ...traffic, values: ['d123456example.cloudfront.net'], ttl: 60,
      route53Alias: { hostedZoneId: 'Z2FDTNDATAQYW2', evaluateTargetHealth: false } };
    f.spec.dns!.ttl = 600;
    const planned = await f.prepare([record], owner);
    expect(planned.blocked).toBeUndefined();
    const address = engineSegmentOf(planned.actions[0])!.addresses[0];
    const nativeId = 'Z123_app.example.com_A';
    f.engineState(address, nativeId);
    f.effects(() => f.observe(['192.0.2.5'], nativeId, 'A'));
    expect(Object.values((await f.execute(planned)).outcomes)).toEqual(['unknown']);
    expect(ownedCloudDnsDomains(f.fresh(), 'aws')).toEqual([name]);
    expect(ownedGcpDnsDomains(f.fresh())).toEqual([]);
    expect(ownedCloudDnsDomains(f.fresh(), 'azure')).toEqual([]);
    expect((await f.prepare([], owner, true)).blocked?.join(' ')).toMatch(/interrupted traffic/);
    f.observations.set(`${name}|A`, { status: 'present', value: [{ ...record, nativeId }] });
    f.actionType('noop');
    const retry = await f.prepare([record], owner);
    expect(retry.blocked).toBeUndefined();
    expect(retry.actions[0]?.metadata?.operation).toBe('dnsOwnershipReconcile');
    expect(await f.reconcile(retry)).toMatchObject({ success: true });
    f.observe(['192.0.2.5'], nativeId, 'A');
    expect((await f.prepare([], owner, true)).blocked?.join(' ')).toMatch(/before removing/);
  });
  it('requires explicit DNS-only policy before switching an existing proxied hostname to a cloud origin', async () => {
    const f = fixture('cloudflare'); f.spec.hosting.provider = 'aws'; delete f.spec.dns!.policy;
    const route = { ...traffic, type: 'CNAME' as const, values: ['d123456example.cloudfront.net'] };
    const live = { ...route, values: ['old.example.net'], nativeId: `${cfZoneId}/${cfRecordId}`, ttl: 1, proxied: true };
    const owner = cloudDomainDnsOwner('aws', name);
    f.spec.dns!.adoptRecords = [{ name, type: live.type, id: live.nativeId, values: live.values }];
    f.observations.set(`${name}|CNAME`, { status: 'present', value: [live] });
    f.actionType('update');
    expect((await f.prepare([route], owner)).blocked?.join(' ')).toMatch(/proxy/i);
    f.spec.dns!.policy = { proxy: 'off' };
    const planned = await f.prepare([route], owner);
    expect(planned.blocked).toBeUndefined();
    expect(planned.actions[0]?.reason).toContain('proxy changes from on to off');
  });
  it('preserves a reviewed Cloudflare traffic proxy when its DNS-only certificate proof is also present', async () => {
    const f = fixture('cloudflare'); f.spec.hosting.provider = 'ecs'; delete f.spec.dns!.policy;
    const proof = { key: 'proof', name: '_acm.example.com', type: 'CNAME' as const, values: ['_proof.acm-validations.aws'], ttl: 300, purpose: 'verification' as const };
    const route = { ...traffic, type: 'CNAME' as const, values: ['d123456example.cloudfront.net'] };
    const existing = [{ ...proof, nativeId: `${cfZoneId}/${'d'.repeat(32)}`, proxied: false },
      { ...route, nativeId: `${cfZoneId}/${cfRecordId}`, ttl: 1, proxied: true }];
    f.spec.dns!.adoptRecords = existing.map(record => ({ name: record.name, type: record.type, id: record.nativeId, values: record.values }));
    for (const record of existing) f.observations.set(`${record.name}|CNAME`, { status: 'present', value: [record] });
    f.actionType('update');
    const prepared = await f.prepare([proof, route]);
    expect(prepared.blocked).toBeUndefined();
    const resource = (f.plan.mock.lastCall![0].configuration.files['dns.tf.json'] as { resource: { cloudflare_dns_record: Record<string, unknown> } }).resource.cloudflare_dns_record;
    expect(Object.values(resource)).toEqual(expect.arrayContaining([expect.objectContaining({ name: proof.name, proxied: false }), expect.objectContaining({ name, proxied: true })]));
  });
  it('preserves the exact adopted Google CNAME and TTL and refuses provider changes in the saved import', async () => {
    const f = fixture('cloudflare');
    f.actionType('update'); // The engine maps a no-op import to a reviewed ownership action.
    const alias = 'ghs.googlehosted.com';
    const nativeId = cfZoneId + '/' + cfRecordId;
    const record = { key: 'gcp_domain_cname', name, type: 'CNAME' as const, purpose: 'traffic' as const, values: [alias], ttl: 300, proxied: false };
    const live = { nativeId, name, type: 'CNAME' as const, values: [alias], ttl: 1, proxied: false };
    f.observations.set(name + '|CNAME', { status: 'present', value: [live] });
    const unrelated = { nativeId: cfZoneId + '/verification', name, type: 'TXT' as const, values: ['unrelated-proof'], ttl: 3600 };
    f.observations.set(name + '|TXT', { status: 'present', value: [unrelated] });
    f.spec.dns!.adoptRecords = [{ id: cfRecordId, name, type: 'CNAME', values: [alias] }];
    const prepare = (id: string) => prepareDnsEnginePlan({ ctx: f.ctx, project: f.project, environment: f.fresh(), environmentSpec: f.spec,
      owner: 'gcp-domain', domain: name, records: [record], adoptOnly: { mode: 'plan', providerDomainId: 'mapping-uid', retainedAliasId: id } }, f.deps);
    expect((await prepare('different-record')).blocked?.join(' ')).toContain('changed');
    expect(f.plan).not.toHaveBeenCalled();
    const prepared = await prepare(cfRecordId);
    expect(prepared.blocked).toBeUndefined();
    const checked = f.plan.mock.lastCall![0] as Parameters<OpenTofuEngine['plan']>[0];
    const address = Object.keys(checked.configuration.resources)[0]!;
    const imported = { importing: { id: nativeId }, actions: ['no-op'] };
    expect(checked.verifyPlannedChanges!({ resource_changes: [{ address, mode: 'managed', change: imported }] })).toBe(true);
    expect(checked.verifyPlannedChanges!({ resource_changes: [{ address, mode: 'managed', change: { ...imported, actions: ['update'] } }] })).toBe(false);
    expect(JSON.stringify(checked.configuration.files)).toContain('"ttl":1');
    expect(JSON.stringify(checked.configuration.files)).not.toContain('unrelated-proof');
    expect(f.observations.get(name + '|TXT')).toEqual({ status: 'present', value: [unrelated] });
    f.observations.set(name + '|CNAME', { status: 'present', value: [{ ...live, proxied: true }] });
    expect((await prepare(cfRecordId)).blocked).toBeDefined();
    expect(f.apply).not.toHaveBeenCalled();
  });

  it.each([false, true])('keeps an imported Google alias untouched in a later email plan (existing TXT: %s)', async (withTxt) => {
    const f = fixture('cloudflare');
    const alias = 'ghs.googlehosted.com';
    const nativeId = cfZoneId + '/' + cfRecordId;
    const record: DesiredDnsRecord = { key: 'gcp_domain_cname', name, type: 'CNAME', purpose: 'traffic', values: [alias], ttl: 300, proxied: false };
    const live = { nativeId, name, type: 'CNAME' as const, values: [alias], ttl: 1, proxied: false };
    f.observations.set(name + '|CNAME', { status: 'present', value: [live] });
    if (withTxt) f.observe(['existing-verification'], cfZoneId + '/other-record');
    f.spec.dns!.adoptRecords = [{ id: cfRecordId, name, type: 'CNAME', values: [alias] }];
    f.actionType('update');
    const imported = await prepareDnsEnginePlan({ ctx: f.ctx, project: f.project, environment: f.fresh(), environmentSpec: f.spec,
      owner: 'gcp-domain', domain: name, records: [record], adoptOnly: { mode: 'plan', providerDomainId: 'mapping-uid', retainedAliasId: cfRecordId } }, f.deps);
    const address = engineSegmentOf(imported.actions[0]!)!.addresses[0]!;
    f.engineState(address, cfRecordId);
    expect((await f.execute(imported)).outcomes[address]).toBe('succeeded');

    const emailPlan = () => f.prepare([{ ...desired, name: 'mail.example.com' }], 'email');
    f.actionType('noop');
    const email = await emailPlan();
    expect(email.blocked).toBeUndefined();
    const file = f.plan.mock.lastCall![0].configuration.files['dns.tf.json'] as { resource: { cloudflare_dns_record: Record<string, { name: string; ttl: number }> } };
    expect(Object.values(file.resource.cloudflare_dns_record).find(item => item.name === name)?.ttl).toBe(1);

    f.actionType('update');
    expect((await emailPlan()).blocked).toBeDefined();
    f.observations.set(name + '|CNAME', { status: 'absent' });
    f.actionType('noop');
    expect((await emailPlan()).blocked).toBeDefined();
  });

  it('keeps ACM validation DNS-only when the Cloudflare traffic policy enables its proxy', async () => {
    const f = fixture('cloudflare');
    f.spec.hosting.provider = 'ecs'; f.spec.dns!.policy = { proxy: 'on' };
    const proof = { key: 'ownership', name: '_proof.example.com', type: 'CNAME' as const, purpose: 'verification' as const,
      values: ['_proof.acm-validations.aws'], ttl: 300 };
    const planned = await f.prepare([proof]);
    expect(planned.blocked).toBeUndefined();
    const resource = (f.plan.mock.lastCall![0].configuration.files['dns.tf.json'] as { resource: { cloudflare_dns_record: Record<string, unknown> } }).resource.cloudflare_dns_record;
    expect(Object.values(resource)).toMatchObject([{ proxied: false }]);
  });

  async function adoptedHandoffRecord() {
    const f = fixture('cloudflare');
    f.spec.hosting.provider = 'railway'; f.spec.dns!.policy = { proxy: 'on' };
    const hostname = 'verified-origin.run.app';
    const record = { name, key: 'traffic', type: 'CNAME' as const, values: [hostname], proxied: true, ttl: 1 };
    const planned = await f.prepare([record], 'hosting-domain');
    const address = engineSegmentOf(planned.actions[0])!.addresses[0]!;
    const nativeId = `${cfZoneId}/${cfRecordId}`;
    f.engineState(address, cfRecordId);
    const live = { name, type: 'CNAME' as const, nativeId, values: [hostname], proxied: true, ttl: 1 };
    f.effects(() => f.observations.set(`${name}|CNAME`, { status: 'present', value: [live] }));
    await f.execute(planned);
    const inspect = (environment: ReturnType<typeof f.fresh>, transferred: boolean) =>
      observeEdgeDomainDns(f.ctx, f.project, environment, name, transferred, f.deps);
    expect(await inspect(f.fresh(), false)).toMatchObject({ traffic: { key: 'traffic', value: hostname, id: nativeId, address } });
    const nextHost = 'public-next.run.app';
    const review: HandoffReview = { hostname: name, projectId: f.project.id, sourceId: f.environment.id, sourceEnvironment: f.environment.name,
      targetEnvironment: 'next', targetId: 'next', sourceProvider: 'railway', providerProjectId: 'rail-project', providerEnvironmentId: 'rail-env',
      sourceService: 'web', sourceServiceId: 'rail-web', attachmentId: 'domain-id', targetService: 'web', dnsConnectionId: 'dns-connection',
      recordId: nativeId, recordAddress: address, verification: [], zone: { provider: 'cloudflare', zoneId: cfZoneId, zoneName: 'example.com', scope: { accountId: f.identity.scope.accountId! } },
      edge: { hostname: name, accountId: f.identity.scope.accountId!, zoneId: cfZoneId, routeId: 'route', scriptName: 'worker', contentHash: 'hash',
        origin: `https://${nextHost}`, targetFingerprint: 'f'.repeat(64) } };
    return { f, record, address, nativeId, live, inspect, nextHost, review, hostname };
  }

  it.each([false, true])('reconciles interrupted handoff DNS after observing a switched record=%s', async switched => {
    const { f, record, address, nativeId, live, inspect, nextHost, review, hostname } = await adoptedHandoffRecord();
    const options = () => ({ ctx: f.ctx, project: f.project, environment: f.fresh(), environmentSpec: f.spec, owner: 'hosting-domain', domain: name });
    const observed = (value: string) => f.observations.set(`${name}|CNAME`, { status: 'present', value: [{ ...live, values: [value] }] });
    f.actionType('update');
    const route = await prepareDnsEnginePlan({ ...options(), records: [{ ...record, values: [nextHost] }], handoff: { review, stage: 'route' } }, f.deps);
    f.effects(() => observed(switched ? nextHost : hostname));
    f.outcome('failed');
    await f.execute(route);
    expect(await inspect(f.fresh(), false)).toMatchObject({ pending: true, traffic: { value: switched ? nextHost : hostname, id: nativeId } });
    f.actionType(switched ? 'update' : 'noop');
    const restore = await prepareDnsEnginePlan({ ...options(), records: [record], retainExistingTypes: ['TXT'],
      handoff: { review, stage: 'restore', sourceHost: hostname } }, f.deps);
    if (switched) {
      const planned = f.plan.mock.lastCall?.[0] as Parameters<OpenTofuEngine['plan']>[0];
      const before = { name, type: 'CNAME', zone_id: cfZoneId, id: cfRecordId, ttl: 1, proxied: true, content: nextHost };
      const accepts = (content: string) => planned.verifyPlannedChanges!(JSON.parse(redactEngineOutput(JSON.stringify({
        resource_changes: [{ address, type: 'cloudflare_dns_record', mode: 'managed', change: { actions: ['update'], before, after: { ...before, content } } }],
      }), planned.auth.redact)));
      expect(accepts(hostname)).toBe(true);
      expect(accepts('unreviewed.example.net')).toBe(false);
      f.outcome('succeeded');
      f.effects(() => observed(hostname));
      await f.execute(restore);
    } else {
      expect(restore.actions).toMatchObject([{ metadata: { operation: 'dnsOwnershipReconcile' } }]);
      expect(await executeDnsOwnershipReconciliation({ ...options(), descriptor: restore.descriptor! }, f.deps)).toMatchObject({ success: true });
    }
    expect(await inspect(f.fresh(), false)).toMatchObject({ pending: false, traffic: { value: hostname, id: nativeId, address } });
  });

  it('switches the original Cloudflare CNAME in its transferred state, keeping its ID and verifying the frozen change in both directions', async () => {
    const { f, address, live, nextHost, review, record, hostname } = await adoptedHandoffRecord();
    const target = f.ctx.repos.environments.create({ projectId: f.project.id, name: 'next' });
    const sourceState = f.fresh().platformBindings.dnsEngine;
    f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { dnsEngine: undefined, edgeDomainReleased: { targetId: target.id, hostname: name } });
    const binding = { ...review, targetId: target.id, edge: { ...review.edge, origin: 'https://' + hostname } };
    f.ctx.repos.environments.updatePlatformBindings(target.id, { 'dnsEngine_edge-domain': sourceState, edgeDomain: binding });
    f.actionType('update');
    let existingHost = hostname;
    for (const stage of ['direct', 'restore-worker'] as const) {
      const forward = stage === 'restore-worker';
      const publicHost = forward ? hostname : nextHost;
      const environment = f.ctx.repos.environments.findById(target.id)!;
      const spec = { ...f.spec, hosting: { provider: 'cloudrun' }, domainProxy: forward, dns: { ...f.spec.dns!, policy: { proxy: forward ? 'on' as const : 'off' as const } } };
      const prepared = await prepareDnsEnginePlan({ ctx: f.ctx, project: f.project, environment, environmentSpec: spec,
        owner: 'edge-domain', domain: name, records: [{ ...record, values: [publicHost], proxied: forward }],
        handoff: { review: binding, stage, googleHost: nextHost } }, f.deps);
      expect(prepared.blocked).toBeUndefined();
      expect(prepared.actions.map(action => [action.type, action.requiresConfirm])).toEqual([['update', true]]);
      const planned = f.plan.mock.lastCall?.[0] as Parameters<OpenTofuEngine['plan']>[0];
      const before = { name, type: 'CNAME', zone_id: cfZoneId, id: cfRecordId, ttl: 1, proxied: !forward, content: existingHost };
      const allowed = (actions: string[], dest: string, proxied: boolean) => planned.verifyPlannedChanges!(JSON.parse(redactEngineOutput(JSON.stringify({
        resource_changes: [{ address, type: 'cloudflare_dns_record', mode: 'managed', change: { actions, before, after: { ...before, content: dest, proxied } } }],
      }), planned.auth.redact)));
      expect(allowed(['update'], publicHost, forward)).toBe(true);
      expect(allowed(['delete','create'], publicHost, forward)).toBe(false);
      expect(allowed(['update'], 'foreign.example.net', forward)).toBe(false);
      expect(allowed(['update'], publicHost, !forward)).toBe(false);
      f.effects(() => f.observations.set(name + '|CNAME', { status: 'present', value: [{ ...live, proxied: forward, values: [publicHost] }] }));
      const applied = await executeDnsEngineSegment({ ctx: f.ctx, project: f.project, environment, descriptor: prepared.descriptor!,
        segment: { ...prepared.descriptor!.segment, addresses: [address] }, members: prepared.actions }, f.deps);
      expect(applied.outcomes[address]).toBe('succeeded');
      const dns = await observeEdgeDomainDns(f.ctx, f.project, f.ctx.repos.environments.findById(target.id)!, name, true, f.deps, 'direct');
      expect(dns).toMatchObject({ pending: false, traffic: { address, value: publicHost, proxied: forward } });
      existingHost = publicHost;
    }
  });

  it('follows the original private state after a route transfer and requires the same proxied Cloudflare native ID', async () => {
    const { f, record, address, nativeId, live, inspect, nextHost, review, hostname } = await adoptedHandoffRecord();
    f.actionType('update');
    await prepareDnsEnginePlan({ ctx: f.ctx, project: f.project, environment: f.fresh(), environmentSpec: f.spec,
      owner: 'hosting-domain', domain: name, records: [{ ...record, values: [nextHost] }], handoff: { review, stage: 'route' } }, f.deps);
    const plannedInput = f.plan.mock.lastCall?.[0] as Parameters<OpenTofuEngine['plan']>[0];
    const before = { name, type: 'CNAME', zone_id: cfZoneId, id: cfRecordId, ttl: 1, proxied: true, content: hostname };
    const inspectRedacted = (content: string) => {
      const shown = { resource_changes: [{ address, mode: 'managed', type: 'cloudflare_dns_record',
        change: { actions: ['update'], before, after: { ...before, content } } }] };
      return plannedInput.verifyPlannedChanges!(JSON.parse(redactEngineOutput(JSON.stringify(shown), plannedInput.auth.redact)));
    };
    expect(plannedInput.auth.redact).toContain('private-auth-token');
    expect(inspectRedacted(nextHost)).toBe(true);
    expect(inspectRedacted('wrong-origin.run.app')).toBe(false);
    const target = f.ctx.repos.environments.create({ projectId: f.project.id, name: 'next' });
    const sourceState = f.fresh().platformBindings.dnsEngine;
    f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { dnsEngine: undefined, edgeDomainReleased: { targetId: target.id, hostname: name } });
    const transferred = f.ctx.repos.environments.updatePlatformBindings(target.id, { 'dnsEngine_edge-domain': sourceState,
      edgeDomain: { projectId: f.project.id, targetId: target.id, sourceId: f.environment.id } })!;
    expect(await inspect(transferred, true)).toMatchObject({ traffic: { id: nativeId, address } });
    expect(f.inspectState.mock.lastCall?.[0]).toMatchObject({ state: { projectId: f.project.id, environmentId: f.environment.id } });
    expect(dnsEngineState(f.fresh(), 'cloudflare').environmentId).not.toBe(f.environment.id);
    // Stopping the forwarding retires every record the moved state holds, whatever consumer name they were created under.
    expect(edgeDomainDnsHoldings(transferred)).toBe('records');
    f.actionType('destroy');
    const removal = await prepareDnsEnginePlan({ ctx: f.ctx, project: f.project, environment: transferred, environmentSpec: f.spec,
      owner: 'edge-domain', domain: name, records: [], remove: true }, f.deps);
    expect(removal.blocked).toBeUndefined();
    const releasePayload = f.ctx.secretStore.decryptObject<{ records: unknown[]; retired: Array<{ name: string; type: string; authority: { nativeId: string } }> }>(removal.descriptor!.payloadEncrypted);
    expect(releasePayload.records).toEqual([]);
    expect(releasePayload.retired).toMatchObject([{ name, type: 'CNAME', authority: { nativeId } }]);
    expect(removal.descriptor).toMatchObject({ owner: 'edge-domain', state: { environmentId: f.environment.id } });
    expect(removal.actions).toMatchObject([{ type: 'destroy', requiresConfirm: true, metadata: { engineSegment: { addresses: [address] } } }]);
    f.observations.set(`${name}|CNAME`, { status: 'present', value: [{ ...live, proxied: false }] });
    await expect(inspect(transferred, true)).rejects.toThrow(/identity|proxy/);
    f.observations.set(`${name}|CNAME`, { status: 'present', value: [live] });
    f.engineState(address, 'recreated');
    await expect(inspect(transferred, true)).rejects.toThrow();
    expect(f.apply).toHaveBeenCalledOnce();
  });
  it('isolates a second Google domain’s DNS state and refuses to claim an RRset already owned by the primary domain', async () => {
    const f = fixture();
    const primary = await f.prepare([desired], 'gcp-domain');
    const owner = 'gcp-domain-12345678901234567890';
    const extra = await f.prepare([desired], owner);
    expect(extra.descriptor?.state.environmentId).not.toEqual(primary.descriptor?.state.environmentId);
    const address = engineSegmentOf(primary.actions[0])!.addresses[0];
    f.engineState(address, gcpNativeId); f.effects(() => f.observe(desired.values));
    await f.execute(primary);
    // Changing the primary hostname must not let its plan take over the old hostname's record contribution.
    expect(gcpDomainDnsOwner(f.fresh(), 'other.example.com', 'other.example.com')).toMatch(/^gcp-domain-[a-f0-9]{20}$/);
    const beforeDns = { ...f.environment, platformBindings: { engine: { domainClaims: { [name]: { zone: f.identity } } } } };
    expect(gcpDomainDnsOwner(beforeDns, name, 'other.example.com')).toBe('gcp-domain');
    expect(gcpDomainDnsOwner(beforeDns, 'other.example.com', 'other.example.com')).not.toBe('gcp-domain');
    expect(hasOwnedDnsRecords(f.fresh(), 'gcp-domain')).toBe(true);
    expect(hasOwnedDnsRecords(f.fresh(), owner)).toBe(false);
    expect((await f.prepare([desired], owner)).blocked).toBeDefined();
  });
  it.each(['before-write', 'after-write'] as const)('recovers an interrupted Cloudflare update with the authorized %s singleton', async stage => {
    const f = fixture('cloudflare'); const first = await f.prepare(); const address = engineSegmentOf(first.actions[0])!.addresses[0];
    f.engineState(address, cfRecordId); f.effects(() => f.observe(desired.values));
    expect(Object.values((await f.execute(first)).outcomes)).toEqual(['succeeded']);
    const changed = { ...desired, values: ['reviewed-next-verification-value'] };
    f.actionType('update'); const update = await f.prepare([changed]);
    f.effects(() => f.observe(stage === 'after-write' ? changed.values : desired.values));
    f.inspectState.mockRejectedValueOnce(Error('Interrupted ownership capture'));
    expect(Object.values((await f.execute(update)).outcomes)).toEqual(['unknown']);
    f.actionType(stage === 'after-write' ? 'noop' : 'update');
    const recovered = await f.prepare([changed]);
    expect(recovered.blocked).toBeUndefined();
    expect(recovered.actions[0]?.metadata?.operation).toBe(stage === 'after-write' ? 'dnsOwnershipReconcile' : 'dnsEngine');
    expect(f.apply).toHaveBeenCalledTimes(2); // Recovery planning is read-only.
  });
  it('blocks an interrupted Cloudflare update whose live value matches neither reviewed state', async () => {
    const f = fixture('cloudflare'); const first = await f.prepare(); const address = engineSegmentOf(first.actions[0])!.addresses[0];
    f.engineState(address, cfRecordId); f.effects(() => f.observe(desired.values)); await f.execute(first);
    const changed = { ...desired, values: ['reviewed-next-verification-value'] };
    f.actionType('update'); const update = await f.prepare([changed]);
    f.effects(() => f.observe(['externally-changed-verification-value']));
    f.inspectState.mockRejectedValueOnce(Error('Interrupted ownership capture')); await f.execute(update);
    f.plan.mockClear(); const recovered = await f.prepare([changed]);
    expect(recovered.blocked).toBeDefined(); expect(f.plan).not.toHaveBeenCalled();
  });
  it('blocks fresh planning when a Google zone is recreated with the same API name', async () => {
    const f = fixture(); const first = await f.prepare(); const address = engineSegmentOf(first.actions[0])!.addresses[0];
    f.engineState(address, gcpNativeId); f.effects(() => f.observe(['private-verification-token'])); await f.execute(first);
    f.actionType('update'); f.zone.providerNativeId = 'replacement-zone-native-id';
    expect((await f.prepare()).blocked?.join(' ')).toMatch(/zone.*identity|zone.*recreated/i);
  });
  it('recovers interrupted ownership capture from private engine state without recreating DNS', async () => {
    const f = fixture(); const first = await f.prepare(); const address = engineSegmentOf(first.actions[0])!.addresses[0];
    f.engineState(address, gcpNativeId); f.effects(() => f.observe(['private-verification-token']));
    f.inspectState.mockRejectedValueOnce(Error('interrupted state read'));
    expect(await f.execute(first)).toMatchObject({ outcomes: { [address]: 'unknown' } });
    f.actionType('noop'); const recovery = await f.prepare();
    expect(recovery.blocked).toBeUndefined();
    expect(recovery.actions).toEqual([expect.objectContaining({ metadata: { operation: 'dnsOwnershipReconcile', domain: name } })]);
    f.apply.mockClear(); expect(await f.reconcile(recovery)).toMatchObject({ success: true });
    expect(f.apply).not.toHaveBeenCalled(); expect(readDnsOwnedRecords(f.ctx, f.fresh())).toHaveLength(1);
    expect(f.fresh().platformBindings.dnsEngine).not.toHaveProperty('attempt');
  });
  it('refuses competing RRset ownership in another project even with matching live values', async () => {
    const f = fixture(); const first = await f.prepare(); const address = engineSegmentOf(first.actions[0])!.addresses[0];
    f.engineState(address, gcpNativeId); f.effects(() => f.observe(['private-verification-token'])); await f.execute(first);
    const otherProject = f.ctx.repos.projects.create({ name: 'competing-project', defaultPlatform: 'cloudrun' });
    f.ctx.repos.environments.create({ projectId: otherProject.id, name: 'fixture', platformBindings: f.fresh().platformBindings });
    f.plan.mockClear();
    expect((await f.prepare()).blocked?.join(' ')).toContain('Another Hypervibe environment');
    expect(f.plan).not.toHaveBeenCalled();
  });
  it('rechecks competing ownership before the saved segment applies', async () => {
    const f = fixture(); const first = await f.prepare(); const address = engineSegmentOf(first.actions[0])!.addresses[0];
    f.engineState(address, gcpNativeId); f.effects(() => f.observe(['private-verification-token'])); await f.execute(first);
    f.actionType('update'); const next = await f.prepare();
    const otherProject = f.ctx.repos.projects.create({ name: 'competing-project', defaultPlatform: 'cloudrun' });
    f.ctx.repos.environments.create({ projectId: otherProject.id, name: 'fixture', platformBindings: f.fresh().platformBindings });
    f.apply.mockClear();
    expect(await f.execute(next)).toMatchObject({ outcomes: { [address]: 'not_started' }, diagnostics: [expect.stringContaining('Another Hypervibe environment')] });
    expect(f.apply).not.toHaveBeenCalled();
  });
  it('reconciles already absent owned DNS with an explicit observation step and zero engine writes', async () => {
    const f = fixture(); const first = await f.prepare(); const address = engineSegmentOf(first.actions[0])!.addresses[0];
    f.engineState(address, gcpNativeId); f.effects(() => f.observe(['private-verification-token'])); await f.execute(first);
    f.actionType('noop'); f.observations.set(`${name}|TXT`, { status: 'absent' });
    const removed = await f.prepare([], 'domain', true);
    expect(removed.ready).toBe(false);
    expect(removed.actions).toEqual([expect.objectContaining({ type: 'update', metadata: { operation: 'dnsOwnershipReconcile', domain: name } })]);
    f.apply.mockClear();
    expect(await f.reconcile(removed)).toMatchObject({ success: true });
    expect(f.apply).not.toHaveBeenCalled();
    expect(hasOwnedDnsRecords(f.fresh(), 'domain')).toBe(false);
    expect(readDnsOwnedRecords(f.ctx, f.fresh())).toEqual([]);
  });
  it('blocks read-only cleanup when the resource reappears after review', async () => {
    const f = fixture(); const first = await f.prepare(); const address = engineSegmentOf(first.actions[0])!.addresses[0];
    f.engineState(address, gcpNativeId); f.effects(() => f.observe(['private-verification-token'])); await f.execute(first);
    f.actionType('noop'); f.observations.set(`${name}|TXT`, { status: 'absent' });
    const removed = await f.prepare([], 'domain', true); f.observe(['new-owner-value']);
    f.apply.mockClear();
    expect(await f.reconcile(removed)).toMatchObject({ success: false, status: 'blocked' });
    expect(f.apply).not.toHaveBeenCalled(); expect(hasOwnedDnsRecords(f.fresh(), 'domain')).toBe(true);
  });
  it('redacts private DNS values from provider failure diagnostics', async () => {
    const f = fixture();
    f.plan.mockResolvedValueOnce({ ok: false, error: 'invalid TXT private-verification-token', stage: 'plan' } as never);
    const planned = await f.prepare();
    expect(planned.blocked).toBeDefined();
    expect(JSON.stringify(planned)).not.toContain('private-verification-token');
  });
  it('blocks an unowned authoritative RRset instead of replacing a lookalike', async () => {
    const f = fixture(); f.observe(['unrelated-owner-value']);
    const result = await f.prepare();
    expect(result.blocked?.join(' ')).toContain('not owned'); expect(f.plan).not.toHaveBeenCalled(); expect(f.apply).not.toHaveBeenCalled();
  });
  it('imports only the exact selected current RRset and preserves every unrelated value', async () => {
    const f = fixture(); f.actionType('update'); f.observe(['unrelated-owner-value', 'private-verification-token']);
    f.spec.dns!.adoptRecords = [{ id: gcpNativeId, name, type: 'TXT', values: ['private-verification-token', 'unrelated-owner-value'] }];
    const result = await f.prepare(); expect(result.blocked).toBeUndefined(); expect(result.actions[0].requiresConfirm).toBe(true);
    const configuration = f.plan.mock.calls[0][0].configuration;
    expect(Object.values(configuration.imports!)).toEqual([gcpNativeId]);
    const serialized = JSON.stringify(configuration.files);
    expect(serialized).toContain('unrelated-owner-value'); expect(serialized).toContain('private-verification-token');
    expect(JSON.stringify(result)).not.toContain('private-verification-token'); expect(JSON.stringify(result)).not.toContain('private-auth-token');
  });
  it('rejects changed adoption values before asking the engine to plan', async () => {
    const f = fixture(); f.observe(['new-value']);
    f.spec.dns!.adoptRecords = [{ id: gcpNativeId, name, type: 'TXT', values: ['reviewed-old-value'] }];
    expect((await f.prepare()).blocked?.join(' ')).toContain('changed'); expect(f.plan).not.toHaveBeenCalled();
  });
  it('does not mistake another native record with identical contents for the selected adoption', async () => {
    const f = fixture('cloudflare'); f.observe(['private-verification-token']);
    f.spec.dns!.adoptRecords = [{ id: `${cfZoneId}/023e105f4ecef8ad9ca31a8372d0c356`, name, type: 'TXT', values: ['private-verification-token'] }];
    expect((await f.prepare()).blocked?.join(' ')).toContain('not owned'); expect(f.plan).not.toHaveBeenCalled();
  });
  // A hostname can hold only one CNAME, so an existing one pointing elsewhere is a conflict, not a sibling.
  const cname: DesiredDnsRecord = { key: 'target', name, type: 'CNAME', values: ['new-host.example.net'], ttl: 300 };
  it('preserves a flattened Cloudflare apex CNAME and unmanaged sibling TXT during exact import', async () => {
    const f = fixture('cloudflare');
    f.identity.zoneName = name;
    f.spec.dns!.zone.name = name;
    f.spec.hosting.provider = 'railway';
    delete f.spec.dns!.policy;
    f.spec.dns!.adoptRecords = [{ id: cfRecordId, name, type: 'CNAME', values: cname.values }];
    f.actionType('update');
    f.observations.set(`${name}|CNAME`, { status: 'present', value: [{
      nativeId: `${cfZoneId}/${cfRecordId}`, name, type: 'CNAME', values: cname.values, ttl: 1, proxied: true,
    }] });
    f.observe(['v=spf1 -all'], `${cfZoneId}/023e105f4ecef8ad9ca31a8372d0c356`);
    const result = await f.prepare([cname], 'hosting-domain');
    expect(result.blocked).toBeUndefined();
    const configuration = f.plan.mock.lastCall![0].configuration;
    expect(Object.values(configuration.imports ?? {})).toEqual([`${cfZoneId}/${cfRecordId}`]);
    expect(JSON.stringify(configuration.files)).toContain('"proxied":true');
    expect(JSON.stringify(configuration.files)).not.toContain('v=spf1');
    f.observe(['192.0.2.1'], `${cfZoneId}/023e105f4ecef8ad9ca31a8372d0c357`, 'A');
    expect((await f.prepare([cname], 'hosting-domain')).blocked?.join(' ')).toContain('Existing A records');
  });
  it.each(['cloudflare', 'gcp'] as const)('blocks a %s CNAME that already points somewhere else instead of planning a create', async (provider) => {
    const f = fixture(provider);
    f.observe(['old-host.example.org'], provider === 'gcp' ? gcpNativeId.replace('/TXT', '/CNAME') : undefined, 'CNAME');
    const result = await f.prepare([cname]);
    expect(result.blocked?.join(' ')).toMatch(/already has a CNAME.*dns\.adoptRecords/); expect(f.plan).not.toHaveBeenCalled();
  });
  it.each([`${cfZoneId}/${cfRecordId}`, cfRecordId])('takes over the exact selected CNAME (%s) and changes its target in place', async (id) => {
    const f = fixture('cloudflare'); f.actionType('update'); f.observe(['old-host.example.org'], undefined, 'CNAME');
    f.spec.dns!.adoptRecords = [{ id, name, type: 'CNAME', values: ['old-host.example.org'] }];
    const result = await f.prepare([cname]);
    expect(result.blocked).toBeUndefined(); expect(result.actions[0].requiresConfirm).toBe(true);
    const configuration = f.plan.mock.calls[0][0].configuration;
    expect(Object.values(configuration.imports!)).toEqual([`${cfZoneId}/${cfRecordId}`]);
    const serialized = JSON.stringify(configuration.files);
    expect(serialized).toContain('new-host.example.net'); expect(serialized).not.toContain('old-host.example.org');
  });
  it('does not take over a CNAME whose target changed since it was reviewed', async () => {
    const f = fixture('cloudflare'); f.observe(['someone-elses-host.example.org'], undefined, 'CNAME');
    f.spec.dns!.adoptRecords = [{ id: cfRecordId, name, type: 'CNAME', values: ['old-host.example.org'] }];
    expect((await f.prepare([cname])).blocked?.join(' ')).toContain('changed'); expect(f.plan).not.toHaveBeenCalled();
  });
  it('never treats a replacement Cloudflare ID with the same CNAME target as the reviewed source import', async () => {
    const f = fixture('cloudflare'), replacement = 'f'.repeat(32);
    f.actionType('update'); f.observe(cname.values, undefined, 'CNAME');
    f.spec.dns!.adoptRecords = [{ id: cfRecordId, name, type: 'CNAME', values: cname.values }];
    const plan = await f.prepare([cname], 'hosting-domain');
    const address = engineSegmentOf(plan.actions[0])!.addresses[0]!;
    f.engineState(address, replacement);
    f.effects(() => f.observe(cname.values, `${cfZoneId}/${replacement}`, 'CNAME'));
    const receipt = await f.execute(plan);
    expect(receipt.outcomes[address]).not.toBe('succeeded');
    expect(readDnsOwnedRecords(f.ctx, f.fresh(), 'hosting-domain').map(record => record.nativeId)).not.toContain(`${cfZoneId}/${replacement}`);
    expect((await f.prepare([cname], 'hosting-domain')).blocked).toBeDefined();
  });
  it('blocks an unknown record read instead of planning creation', async () => {
    const f = fixture(); f.observations.set(`${name}|TXT`, { status: 'unknown', reason: 'DNS provider access is unknown.' });
    expect((await f.prepare()).blocked).toBeDefined(); expect(f.plan).not.toHaveBeenCalled();
  });
  it.each(['zone', 'record', 'connection'] as const)('refuses an apply after the reviewed %s changes', async changed => {
    const f = fixture(); const prepared = await f.prepare();
    if (changed === 'zone') f.zone.providerNativeId = 'new-numeric-zone-id';
    if (changed === 'record') f.observe(['concurrent-record']);
    if (changed === 'connection') f.connection('different-verified-connection');
    const result = await f.execute(prepared);
    expect(Object.values(result.outcomes)).toEqual(['not_started']); expect(f.apply).not.toHaveBeenCalled();
    expect(f.fresh().platformBindings.dnsEngine).toBeUndefined();
  });
  it('preserves exact identity recovery after a partial engine apply', async () => {
    const f = fixture(); const prepared = await f.prepare(); const address = engineSegmentOf(prepared.actions[0])!.addresses[0];
    f.engineState(address, gcpNativeId); f.outcome('failed'); f.effects(() => f.observe(['private-verification-token']));
    const result = await f.execute(prepared);
    expect(Object.values(result.outcomes)).toEqual(['failed']);
    expect(readDnsOwnedRecords(f.ctx, f.fresh())).toEqual([{ nativeId: gcpNativeId, name, type: 'TXT', address, owner: 'domain' }]);
    expect(f.fresh().platformBindings.dnsEngine).toHaveProperty('attempt');
    expect(JSON.stringify(f.privateProjection())).toBe(JSON.stringify({ [address]: gcpNativeId }));
    expect(JSON.stringify(result)).not.toContain('private-auth-token'); expect(JSON.stringify(f.fresh().platformBindings)).not.toContain('private-verification-token');
  });
  it('preserves a sibling value added by another owner before retiring the managed RRset contribution', async () => {
    const f = fixture(); const first = await f.prepare(); const address = engineSegmentOf(first.actions[0])!.addresses[0];
    f.engineState(address, gcpNativeId); f.effects(() => f.observe(['private-verification-token']));
    expect(Object.values((await f.execute(first)).outcomes)).toEqual(['succeeded']);
    // RRset deletion removes all values. Current native observation must therefore
    // preserve this externally added value even when the last managed owner leaves.
    f.observe(['private-verification-token', 'later-unrelated-owner-value']);
    f.actionType('update'); const removed = await f.prepare([], 'domain', true);
    expect(removed.blocked).toBeUndefined();
    const configuration = f.plan.mock.calls.at(-1)![0].configuration;
    expect(JSON.stringify(configuration.files)).toContain('later-unrelated-owner-value');
    expect(JSON.stringify(configuration.files)).not.toContain('private-verification-token');
    f.apply.mockClear();
    const stopped = await f.execute(removed, { reviewed: 1, current: 2 });
    expect(stopped.diagnostics.join(' ')).toContain('retire');
    expect(f.apply).not.toHaveBeenCalled();
  });
  it('blocks retirement when a managed Cloudflare record changed outside the workflow', async () => {
    const f = fixture('cloudflare'); const first = await f.prepare(); const address = engineSegmentOf(first.actions[0])!.addresses[0];
    f.engineState(address, cfRecordId); f.effects(() => f.observe(['private-verification-token']));
    expect(Object.values((await f.execute(first)).outcomes)).toEqual(['succeeded']);
    f.observe(['later-unrelated-owner-value']); f.plan.mockClear(); f.actionType('destroy');
    const removed = await f.prepare([], 'domain', true);
    expect(removed.blocked?.join(' ')).toContain('changed outside');
    expect(f.plan).not.toHaveBeenCalled();
  });
  it('rejects Cloudflare state identities that explicitly name another zone', async () => {
    const f = fixture('cloudflare'); const prepared = await f.prepare(); const address = engineSegmentOf(prepared.actions[0])!.addresses[0];
    f.engineState(address, `023e105f4ecef8ad9ca31a8372d0c399/${cfRecordId}`); f.effects(() => f.observe(['private-verification-token']));
    const result = await f.execute(prepared);
    expect(Object.values(result.outcomes)).toEqual(['unknown']);
    expect(readDnsOwnedRecords(f.ctx, f.fresh())).toEqual([]);
  });
  it('does not accept a secret or arbitrary text in a native state identity', async () => {
    const f = fixture('cloudflare'); const prepared = await f.prepare(); const address = engineSegmentOf(prepared.actions[0])!.addresses[0];
    f.engineState(address, 'private-auth-token'); f.effects(() => f.observe(['private-verification-token'], `${cfZoneId}/private-auth-token`));
    const result = await f.execute(prepared);
    expect(Object.values(result.outcomes)).toEqual(['unknown']);
    expect(JSON.stringify(readDnsOwnedRecords(f.ctx, f.fresh()))).not.toContain('private-auth-token');
  });
  it('verifies a shared authoritative TXT RRset against the complete desired value set', async () => {
    const f = fixture(); const prepared = await f.prepare([desired, { ...desired, key: 'second-verification', values: ['second-owner-token'] }]);
    const address = engineSegmentOf(prepared.actions[0])!.addresses[0]; f.engineState(address, gcpNativeId);
    f.effects(() => f.observe(['private-verification-token', 'second-owner-token']));
    const result = await f.execute(prepared);
    expect(Object.values(result.outcomes)).toEqual(['succeeded']);
    expect(readDnsOwnedRecords(f.ctx, f.fresh())).toHaveLength(2);
  });
  it('requires the approved TTL to converge rather than checking only record values', async () => {
    const f = fixture(); f.spec.dns!.ttl = 600; const prepared = await f.prepare();
    const address = engineSegmentOf(prepared.actions[0])!.addresses[0]; f.engineState(address, gcpNativeId);
    f.effects(() => f.observe(['private-verification-token'])); // Provider still reports TTL 300.
    const result = await f.execute(prepared);
    expect(Object.values(result.outcomes)).toEqual(['unknown']);
    expect(f.fresh().platformBindings.dnsEngine).toHaveProperty('attempt');
  });
  it('accepts provider-canonical CNAME target casing and the absolute-name trailing dot', async () => {
    const f = fixture();
    const first = await f.prepare([{ key: 'traffic', name, type: 'CNAME', values: ['Target.Example.NET'], ttl: 300 }]);
    const address = engineSegmentOf(first.actions[0])!.addresses[0];
    const nativeId = 'projects/dns-project/managedZones/dns-zone/rrsets/app.example.com./CNAME';
    f.engineState(address, nativeId); f.effects(() => f.observe(['target.example.net.'], nativeId, 'CNAME'));
    const result = await f.execute(first);
    expect(Object.values(result.outcomes)).toEqual(['succeeded']);
    expect(f.fresh().platformBindings.dnsEngine).not.toHaveProperty('attempt');
  });
  it('requires Cloudflare proxy state to converge to the reviewed DNS-only policy', async () => {
    const f = fixture('cloudflare'); const prepared = await f.prepare([{ key: 'traffic', name, type: 'A', values: ['192.0.2.1'], ttl: 300 }]);
    const address = engineSegmentOf(prepared.actions[0])!.addresses[0]; f.engineState(address, cfRecordId);
    f.effects(() => f.observations.set(`${name}|A`, { status: 'present', value: [{ nativeId: `${cfZoneId}/${cfRecordId}`, name, type: 'A', values: ['192.0.2.1'], ttl: 300, proxied: true }] }));
    const result = await f.execute(prepared);
    expect(Object.values(result.outcomes)).toEqual(['unknown']);
    expect(f.fresh().platformBindings.dnsEngine).toHaveProperty('attempt');
  });
  it('rejects missing engine state structure during cleanup instead of calling it empty', async () => {
    const f = fixture(); const first = await f.prepare(); const address = engineSegmentOf(first.actions[0])!.addresses[0];
    f.engineState(address, gcpNativeId); f.effects(() => f.observe(['private-verification-token'])); await f.execute(first);
    f.actionType('destroy'); const removed = await f.prepare([], 'domain', true);
    f.rawState({}); f.effects(() => { f.observations.set(`${name}|TXT`, { status: 'absent' }); });
    const result = await f.execute(removed);
    expect(Object.values(result.outcomes)).toEqual(['unknown']);
    expect(f.fresh().platformBindings.dnsEngine).toHaveProperty('attempt');
  });
  it('reads retired dnsEngine_* slots by exact key so primary dnsEngine does not self-collide on retirement', async () => {
    const f = fixture('cloudflare');
    const cname = { key: 'gcp_domain_cname', name, type: 'CNAME' as const, purpose: 'traffic' as const, values: ['ghs.googlehosted.com'], ttl: 300, proxied: false };
    const first = await f.prepare([cname], 'gcp-domain');
    const address = engineSegmentOf(first.actions[0])!.addresses[0];
    const nativeId = `${cfZoneId}/${cfRecordId}`;
    f.engineState(address, nativeId);
    f.effects(() => f.observe(['ghs.googlehosted.com'], nativeId, 'CNAME'));
    expect(Object.values((await f.execute(first)).outcomes)).toEqual(['succeeded']);

    // Attach a retired dnsEngine_test-inbound-email slot on the same environment in the same zone.
    const retiredRecordId = `${cfZoneId}/${'a'.repeat(32)}`;
    const primaryBinding = f.fresh().platformBindings.dnsEngine as Record<string, unknown>;
    f.ctx.repos.environments.updatePlatformBindings(f.environment.id, {
      'dnsEngine_test-inbound-email': {
        ...primaryBinding,
        domain: 'inbox.example.com',
        ownedOwners: ['test-inbound-email'],
        ownerDomains: { 'test-inbound-email': 'inbox.example.com' },
        recordsEncrypted: f.ctx.secretStore.encryptObject([{
          owner: 'test-inbound-email',
          address: 'cloudflare_dns_record.record_retired_mx',
          intent: {
            key: 'test-inbound-email:mx.0', name: 'inbox.example.com', type: 'MX', values: ['10 mx.example.net'], ttl: 300,
            authority: { kind: 'managed', nativeId: retiredRecordId, preserveValues: [] },
          },
        }]),
        ownersEncrypted: f.ctx.secretStore.encryptObject({
          'test-inbound-email': [{ key: 'test-inbound-email:mx.0', name: 'inbox.example.com', type: 'MX', values: ['10 mx.example.net'], ttl: 300 }],
        }),
      },
    });

    // readDnsOwnedRecords reads each slot once by its exact key instead of aliasing back to dnsEngine.
    const ownedRecords = readDnsOwnedRecords(f.ctx, f.fresh());
    expect(ownedRecords).toHaveLength(2);
    expect(ownedRecords.map(r => `${r.owner}:${r.name}:${r.type}`).sort()).toEqual([
      `gcp-domain:${name}:CNAME`,
      'test-inbound-email:inbox.example.com:MX',
    ]);

    // Retiring the primary gcp-domain record must succeed instead of self-colliding with dnsEngine.
    f.actionType('destroy');
    const retired = await f.prepare([], 'gcp-domain', true);
    expect(retired.blocked).toBeUndefined();
    expect(retired.actions.some(action => action.type === 'destroy')).toBe(true);

    // Records actually owned by the retired slot remain protected against competing adoption.
    f.actionType('create');
    f.observations.set('inbox.example.com|MX', {
      status: 'present',
      value: [{ nativeId: retiredRecordId, name: 'inbox.example.com.', type: 'MX', values: ['10 mx.example.net'], ttl: 300 }],
    });
    f.spec.dns!.adoptRecords = [{ id: retiredRecordId, name: 'inbox.example.com', type: 'MX', values: ['10 mx.example.net'] }];
    const colliding = await f.prepare([{ key: 'mx', name: 'inbox.example.com', type: 'MX', values: ['10 mx.example.net'], ttl: 300 }], 'gcp-domain');
    expect(colliding.blocked?.[0]).toContain('Another Hypervibe environment owns or is recovering this exact DNS record set');
  });
});
