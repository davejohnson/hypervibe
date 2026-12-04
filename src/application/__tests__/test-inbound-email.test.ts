import { planTestInboundRetirement, applyTestInboundRetirement } from '../test-inbound-retirement.js';
import { exactTestInboundMxCreate } from '../dns-engine.js';
import { retainedGoogleCallbackOwner } from '../engine-workload-bindings.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import * as targetOrigin from '../../domain/services/domain-target.service.js';
import * as engineShared from '../engine-shared.js';
import { type EngineConfiguration, type EngineStateIdentity } from '../../domain/ports/infrastructure-engine.port.js';
import * as reviewService from '../local-review-service.js';
import { registerHvDevxTools } from '../../tools/hv-devx.tools.js';
import { registerCoreTools } from '../../tools/core.tools.js';
import { CommandRegistry } from '../commands.js';
import { createCommandContext } from '../context.js';
import { mergeRepoPlatformBindings, publicPlatformBindings } from '../../domain/spec/repo-bindings-file.js';
import { planRunDocumentSchema } from '../../domain/plan/converge.executor.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { planTestInbound, applyTestInbound, testInboundStatus } from '../test-inbound-email.js';
import { observeTestInbound } from '../test-inbound-email-observation.js';
import { engineStatePaths, ensureEngineStateDirectories, configurationDigest, fileDigest } from '../../adapters/engine/opentofu/workspace.js';
import { OPENTOFU_VERSION } from '../../adapters/engine/opentofu/versions.js';
import { LocalReviewCatalog } from '../../adapters/storage/local-review-catalog.js';
import { reviewDetail } from '../../presentation/local-review.js';
import { applyDnsPlan } from '../dns-hosting.js';

const hostname = 'signup.staging.example.com', oldHostname = 'old.staging.example.com';
const zoneId = 'a'.repeat(32), accountId = 'b'.repeat(32), recordId = 'c'.repeat(32);
const parent = 'staging.example.com', callback = 'https://service-f0123456789a.a.run.app/mail';
const keeperHostname = 'keeper.staging.example.com', keeperCallback = 'https://keeper-f0123456789b.a.run.app/mail';
const routeData = { hostname, url: callback, spam_check: true, send_raw: false };
let directory: string;
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-new-test-inbound-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'hypervibe.db')).migrate();
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); SqliteAdapter.resetInstance(); rmSync(directory, { recursive: true, force: true }); });

function fixture() {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'test-inbound', defaultPlatform: 'cloudrun' });
  const source = { production: false, domain: parent, dns: { provider: 'cloudflare', zone: { id: zoneId, name: 'example.com', accountId } },
    email: { enabled: true, inbound: { hostname: oldHostname, service: 'web' } }, hosting: { provider: 'railway' }, services: { web: {} } };
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: { owner: source, next: {
    production: false, hosting: { provider: 'cloudrun' }, services: { web: {} }, inboundTestEmail: { hostname, fromEnvironment: 'owner', service: 'web', path: '/mail' },
  } } });
  new ProjectSpecRepository().insert(project.id, 1, spec);
  const params = { project, spec, environmentName: 'next', specRevision: 1 };
  ctx.repos.environments.create({ projectId: project.id, name: 'owner', platformBindings: {
    email: { authorization: { domain: parent, mode: 'domain', externalId: '123', verified: true }, dns: { zoneId }, inbound: { hostname: oldHostname, url: 'https://old.example.com/mail' } },
  } });
  const target = ctx.repos.environments.create({ projectId: project.id, name: 'next' });
  for (const [provider, scope, credentials] of [['sendgrid',parent,{ apiKey: 'fixture' }], ['cloudflare','example.com',{ apiToken: 'fixture' }]] as const) {
    const connection = ctx.repos.connections.create({ provider, scope, credentialsEncrypted: ctx.secretStore.encryptObject(credentials) });
    ctx.repos.connections.updateStatus(connection.id, 'verified');
  }
  const google = vi.spyOn(targetOrigin, 'observeEngineDomainOrigin').mockResolvedValue({ state: 'ready', target: { origin: 'https://service-f0123456789a.a.run.app', targetFingerprint: 'identity' } });
  type Route = typeof routeData & { security_policy?: string };
  let route: Route | null = null, response = 201, publicMx = false, exactFails = false, parentVerified = true;
  let listedRoute: Record<string, unknown>[] | undefined;
  let zoneAccount = accountId;
  let conflict: Record<string, unknown>[] = [], records: Record<string, unknown>[] = [];
  let keeperRoute: typeof routeData | null = null, keeperDns = false, retiring = false, lostDelete = false, account = 1234;
  const keeperRecord = { id: 'd'.repeat(32), name: keeperHostname, content: 'mx.sendgrid.net', priority: 10, type: 'MX', ttl: 300 };
  const oldRoute = { ...routeData, hostname: oldHostname, url: 'https://old.example.com/mail' };
  const writes: string[] = [];
  const transport = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const request = init?.method ?? 'GET';
    if (request !== 'GET') {
      writes.push(request + ' ' + url.pathname);
      if (retiring && request === 'DELETE' && url.hostname === 'api.sendgrid.com' && url.pathname === '/v3/user/webhooks/parse/settings/' + hostname) {
        route = null;
        if (lostDelete) throw Error('lost delete acknowledgement');
        return new Response(null, { status: 204 });
      }
      if (url.hostname !== 'api.sendgrid.com' || request !== 'POST' || url.pathname !== '/v3/user/webhooks/parse/settings') throw Error('unapproved mutation');
      const submitted = JSON.parse(String(init?.body));
      if (submitted.hostname === keeperHostname) {
        expect(submitted).toEqual({ ...routeData, hostname: keeperHostname, url: keeperCallback });
        keeperRoute = submitted;
        return Response.json(keeperRoute, { status: 201 });
      }
      expect(submitted).toEqual(routeData);
      if (response === 0) { route = routeData; throw Error('lost response'); }
      if (response === 201) route = routeData;
      return Response.json(response === 201 ? route : {}, { status: response });
    }
    if (url.hostname === 'api.sendgrid.com') {
      if (url.pathname === '/v3/user/username') return Response.json({ user_id: account });
      if (url.pathname === '/v3/user/webhooks/parse/settings/' + keeperHostname) return Response.json(keeperRoute ?? {}, { status: keeperRoute ? 200 : 404 });
      if (url.pathname === '/v3/whitelabel/domains/123') return Response.json({ id: 123, domain: parent, valid: parentVerified });
      if (url.pathname === '/v3/user/webhooks/parse/settings') return Response.json({ result: [oldRoute, ...(keeperRoute ? [keeperRoute] : []), ...(listedRoute ?? (route ? [route] : []))] });
      if (url.pathname === '/v3/user/webhooks/parse/settings/' + hostname) return Response.json(route ?? {}, { status: exactFails ? 403 : route ? 200 : 404 });
    }
    if (url.hostname === 'dns.google') {
      const name = url.searchParams.get('name')!, type = Number(url.searchParams.get('type'));
      const answers = type === 2 ? [{ name, type, data: 'ns.example.net.' }] : type === 15 && (name.replace(/\.$/, '') === keeperHostname ? keeperDns : publicMx) ? [{ name, type, data: '10 mx.sendgrid.net.' }] : [];
      return Response.json({ Question: [{ name, type }], AD: false, CD: false, TC: false, Status: answers.length || type !== 15 ? 0 : 3, Answer: answers });
    }
    if (url.hostname === 'api.cloudflare.com') {
      const wrap = (result: unknown) => Response.json({ success: true, result, result_info: { page: 1, per_page: 100, total_count: Array.isArray(result) ? result.length : 1, total_pages: 1 } });
      if (url.pathname.endsWith('/dnssec')) return wrap({ status: 'disabled' });
      if (url.pathname.endsWith('/' + zoneId)) return wrap({ id: zoneId, name: 'example.com', account: { id: zoneAccount }, name_servers: ['ns.example.net'] });
      if (url.pathname.endsWith('/dns_records')) {
        const data = [...records, ...(keeperDns ? [keeperRecord] : []), ...conflict, { id: 'old', type: 'MX', name: oldHostname, content: 'mx.sendgrid.net', priority: 10, ttl: 300 }];
        return wrap(data.filter(r => (!url.searchParams.has('type') || r.type === url.searchParams.get('type'))
          && (!url.searchParams.has('name') || r.name === url.searchParams.get('name'))));
      }
    }
    throw new Error('Unexpected fixture URL ' + url.pathname);
  });
  vi.stubGlobal('fetch', transport);
  const writesBefore = () => [...writes];
  const commands = new CommandRegistry(); registerCoreTools(commands, ctx);
  const plan = () => planTestInbound(ctx, params);
  let plannedAddress = '', isKeeper = false;
  let saved = false;
  let loseDnsReceipt = false;
  let dnsDidNotStart = false;
  let planningBlocker: string | undefined;
  const tofu = { plan: vi.fn(async ({ configuration, state, planId }: { configuration: EngineConfiguration; state: EngineStateIdentity; planId: string }) => {
    const paths = engineStatePaths(state, directory);
    ensureEngineStateDirectories(paths);
    const planFile = path.join(paths.plans, planId + '.tfplan');
    writeFileSync(planFile, 'fixture saved MX plan', { mode: 0o600 });
    writeFileSync(path.join(paths.plans, planId + '.config.json'), JSON.stringify(configuration), { mode: 0o600 });
    const segment = { id: 'opentofu:' + planId, engine: 'opentofu', planDigest: fileDigest(planFile),
      configurationDigest: configurationDigest(configuration), engineVersion: OPENTOFU_VERSION, providerVersions: { cloudflare: '5.0.0' } };
    const actions = Object.entries(configuration.resources).map(([address, mapping]) => {
      plannedAddress = address;
      isKeeper = mapping.name.startsWith(keeperHostname + '.');
      return { id: mapping.actionId, resource: { kind: 'domain', provider: 'dns-cloudflare', name: mapping.name }, type: (isKeeper ? keeperDns : saved) ? retiring && !isKeeper && records.length ? 'destroy' : 'noop' : 'create',
        verified: true, reason: 'Synthetic saved engine plan', metadata: { engineSegment: { ...segment, addresses: [address] } } };
    });
    return { ok: true, segment, unmanagedDeletes: [], blockers: planningBlocker ? [planningBlocker] : [], actions };
  }), apply: vi.fn(async () => {
    if (dnsDidNotStart) return { outcomes: { [plannedAddress]: 'not_started' }, diagnostics: ['fixture saved plan expired before execution'] };
    if (isKeeper) {
      keeperDns = true;
      return { outcomes: { [plannedAddress]: 'succeeded' }, diagnostics: [] };
    }
    if (retiring) {
      records = [];
      publicMx = false;
      return { outcomes: { [plannedAddress]: loseDnsReceipt ? 'failed' : 'succeeded' }, diagnostics: [] };
    }
    saved = true;
    records = [{ id: recordId, name: hostname, content: 'mx.sendgrid.net', priority: 10, type: 'MX', ttl: 300 }];
    return { outcomes: { [plannedAddress]: loseDnsReceipt ? 'failed' : 'succeeded' }, diagnostics: [] };
  }), inspectState: vi.fn(async () => ({ ok: true, present: isKeeper ? keeperDns : saved, value: isKeeper && keeperDns ? { [plannedAddress]: keeperRecord.id } : saved && records.length ? { [plannedAddress]: recordId } : {} })) };
  vi.spyOn(engineShared, 'openTofuEngine').mockResolvedValue(tofu as never);
  async function first() {
    await observeTestInbound(ctx, params);
    const result = await plan();
    expect(result, JSON.stringify(result)).toMatchObject({ state: 'route_creation' });
    if (!('planRunId' in result) || !result.planRunId) throw new Error('missing plan');
    return { ...params, planId: result.planRunId, confirmActions: result.confirmActions };
  }
  async function lostRouteResponse() {
    response = 0;
    expect((await applyTestInbound(ctx, await first())).success).toBe(false);
  }
  async function mxPlan() {
    const reviewed = await plan();
    if (!('planRunId' in reviewed) || !reviewed.planRunId) throw Error('Expected a saved MX plan: ' + JSON.stringify(reviewed));
    return { ...params, planId: reviewed.planRunId, confirmActions: reviewed.confirmActions };
  }
  const approve = (planId: string) => {
    const catalog = new LocalReviewCatalog(directory);
    catalog.approve(planId, catalog.get(planId)!.approval!.digest);
  };
  return { ctx, params, target, google, commands, plan, first, tofu, writesBefore, lostRouteResponse, mxPlan, approve,
    retire: () => { retiring = true; }, loseDelete: () => { lostDelete = true; }, switchAccount: () => { account++; },
    setListed: (rows: Record<string, unknown>[]) => { listedRoute = rows; }, changeZoneAccount: () => { zoneAccount = 'e'.repeat(32); },
    setRoute: (value: Route | null) => { route = value; },
    setResponse: (value: number) => { response = value; }, blockEnginePlan: (value: string) => { planningBlocker = value; }, loseDnsReceipt: () => { loseDnsReceipt = true; }, dnsNotStarted: () => { dnsDidNotStart = true; },
    loseEngineState: () => { saved = false; },
    changeMxId: () => { records[0]!.id = 'd'.repeat(32); }, unknown: () => { exactFails = true; }, unverifyParent: () => { parentVerified = false; },
    conflict: (name: string, type: string, content = 'other.example.net') => { conflict = [{ id: 'foreign', name, type, content }]; }, propagate: () => { publicMx = true; } };
}

describe('create-only disposable inbox', () => {
  it('requires precise approval, only creates once, and provides a separately reviewable MX', async () => {
    const f = fixture();
    const command = await f.commands.execute('hv_plan', { project: f.params.project.name, env: 'next', scope: 'test-inbound-email' });
    expect(command, JSON.stringify(command)).toMatchObject({ ok: true, data: { state: 'route_creation', actions: [{ reason: expect.stringContaining(callback) }] } });
    const first = await f.first();
    const reviewedRoute = readFileSync(f.ctx.repos.runs.planReport(first.planId)!.htmlPath, 'utf8');
    expect(reviewedRoute).toContain(hostname);
    expect(reviewedRoute).toContain(callback);
    expect(reviewedRoute).not.toContain(oldHostname);
    expect((await applyTestInbound(f.ctx, { ...first, confirmActions: [] })).success).toBe(false);
    expect(f.writesBefore()).toEqual([]);
    expect((await applyTestInbound(f.ctx, await f.first())).success).toBe(true);
    expect(f.writesBefore()).toEqual(['POST /v3/user/webhooks/parse/settings']);
    const dnsPlan = await f.plan();
    expect(dnsPlan, JSON.stringify(dnsPlan)).toMatchObject({ state: 'mx_creation', actions: [{ type: 'create', reason: expect.stringContaining('MX 10 mx.sendgrid.net') }] });
    expect(f.tofu.apply).not.toHaveBeenCalled();
    if (!('planRunId' in dnsPlan) || !dnsPlan.planRunId) throw new Error('missing DNS review');
    const reviewedMx = readFileSync(f.ctx.repos.runs.planReport(dnsPlan.planRunId)!.htmlPath, 'utf8');
    expect(reviewedMx).toContain('MX 10 mx.sendgrid.net');
    expect(reviewedMx).toContain(callback);
    expect(reviewedMx).not.toContain(oldHostname);
    const produced = await applyDnsPlan(f.ctx, { ...f.params, planId: dnsPlan.planRunId, confirmActions: dnsPlan.confirmActions });
    expect(produced, JSON.stringify(produced)).toMatchObject({ kind: 'executed', result: { success: true } });
    expect(await testInboundStatus(f.ctx, f.params)).toMatchObject({ state: 'dns_propagation' });
    f.propagate();
    expect(await f.plan()).toMatchObject({ state: 'configured', actions: [] });
    expect(await testInboundStatus(f.ctx, f.params)).toMatchObject({ state: 'configured', routeProvenance: 'creation_acknowledged', mxOwnership: 'confirmed', applicationDelivery: 'unverified' });
    expect(f.writesBefore()).toHaveLength(1);
    // Retirement of the donor's hosting declaration must not orphan a verified independent route.
    delete f.params.spec.environments.owner;
    expect(projectSpecSchema.safeParse(f.params.spec).success).toBe(true);
    expect(await f.plan()).toMatchObject({ state: 'configured' });
    expect(await testInboundStatus(f.ctx, f.params)).toMatchObject({ state: 'configured' });
    f.changeMxId();
    expect(await testInboundStatus(f.ctx, f.params)).toMatchObject({ state: 'unverified', reason: expect.stringContaining('native identity') });
  });
  it('can review the exact submitted receiver after the donor hosting declaration was removed', async () => {
    const f = fixture();
    await f.lostRouteResponse();
    delete f.params.spec.environments.owner;
    expect(await f.plan()).toMatchObject({ state: 'mx_creation', actions: [{ type: 'create' }] });
    f.changeZoneAccount();
    expect(await f.plan()).toHaveProperty('blocked');
    expect(f.tofu.apply).not.toHaveBeenCalled();
  });
  it.each(['existing', 'unknown', 'reauthorize', 'wildcard', 'delegated', 'implicit', 'route appeared'])('fails closed for %s without a mutation', async scenario => {
    const f = fixture();
    const reviewed = await f.first();
    if (scenario === 'unknown') f.unknown();
    if (scenario === 'reauthorize') f.unverifyParent();
    if (scenario === 'wildcard') f.conflict('*.staging.example.com', 'MX');
    if (scenario === 'delegated') f.conflict('staging.example.com', 'NS');
    if (scenario === 'implicit') f.conflict(hostname, 'A');
    if (scenario === 'existing' || scenario === 'route appeared') f.setRoute({ ...routeData, url: scenario === 'existing' ? callback : 'https://foreign.example.com' });
    expect((await applyTestInbound(f.ctx, reviewed)).success).toBe(false);
    expect(f.writesBefore()).toEqual([]);
    expect(f.tofu.apply).not.toHaveBeenCalled();
  });
  it('pins Google native identity and ownership labels across revisions', () => {
    const name = 'projects/demo/locations/us-central1/services/web';
    const binding = { resourceUid: 'original', environmentLabel: 'staging' };
    const value = { name, uid: 'original', labels: { 'hv-service': 'web', 'managed-by': 'hypervibe', 'hv-environment': 'staging' } };
    expect(retainedGoogleCallbackOwner(binding, value, name, 'web')).toBe(true);
    expect(retainedGoogleCallbackOwner(binding, { ...value, labels: { 'managed-by': 'hypervibe', 'hv-service': 'web' } }, name, 'web')).toBe(true);
    expect(retainedGoogleCallbackOwner(binding, { ...value, uid: 'replacement' }, name, 'web')).toBe(false);
    expect(retainedGoogleCallbackOwner(binding, { ...value, name: 'another-service' }, name, 'web')).toBe(false);
    expect(retainedGoogleCallbackOwner(binding, { ...value, labels: { ...value.labels, 'hv-environment': 'production' } }, name, 'web')).toBe(false);
    expect(retainedGoogleCallbackOwner({ ...binding, releaseIdentityUnknown: true }, value, name, 'web')).toBe(false);
  });
  it('rejects a saved OpenTofu update, import, unknown MX target, or extra resource before execution', () => {
    const zone = { provider: 'cloudflare' as const, zoneId, zoneName: 'example.com', scope: { accountId } };
    const address = 'cloudflare_dns_record.record_abc';
    const after = { zone_id: zoneId, name: hostname, type: 'MX', content: 'mx.sendgrid.net.', priority: 10, ttl: 300 };
    const row = { mode: 'managed', type: 'cloudflare_dns_record', address, change: { before: null, after, actions: ['create'] } };
    const admit = (rows: unknown[]) => exactTestInboundMxCreate({ resource_changes: rows }, zone, hostname, address);
    expect(admit([row])).toBe(true);
    expect(admit([row, row])).toBe(false);
    for (const edit of [{ actions: ['update'] }, { importing: { id: 'other' } }, { after_unknown: { content: true } },
      { after: { ...after, content: 'other.example.com' } }, { after: { ...after, zone_id: 'other' } }]) {
      expect(admit([{ ...row, change: { ...row.change, ...edit } }])).toBe(false);
    }
  });
  it('keeps ambiguous receipts local and refuses repository-supplied ownership', () => {
    const f = fixture();
    const pending = { testInboundEmail: { state: 'submitted' }, 'dnsEngine_test-inbound-email': { version: 1 } };
    const incoming = { testInboundEmail: { state: 'created' } };
    expect(() => mergeRepoPlatformBindings(pending, incoming)).toThrow();
    expect(() => mergeRepoPlatformBindings({}, { 'dnsEngine_test-inbound-email': {} })).toThrow();
    expect(mergeRepoPlatformBindings(pending, {})).toMatchObject(pending);
    expect(publicPlatformBindings({ ...f.target, platformBindings: pending }, undefined)).toEqual({});
  });
  it('refuses an MX action stripped of confirmation or changed to update in a saved review', async () => {
    const f = fixture();
    expect((await applyTestInbound(f.ctx, await f.first())).success).toBe(true);
    const plan = await f.plan();
    if (!('planRunId' in plan) || !plan.planRunId) throw new Error('missing DNS plan');
    const doc = f.ctx.repos.runs.findById(plan.planRunId)!.plan as { actions: Record<string, unknown>[] };
    expect(planRunDocumentSchema.safeParse(doc).success).toBe(true);
    for (const change of [{ requiresConfirm: false }, { type: 'update' }]) {
      expect(planRunDocumentSchema.safeParse({ ...doc, actions: [{ ...doc.actions[0], ...change }] }).success).toBe(false);
    }
  });
  it('recovers an interrupted MX write using the exact native ID from saved private engine state', async () => {
    const f = fixture();
    expect((await applyTestInbound(f.ctx, await f.first())).success).toBe(true);
    const plan = await f.plan();
    if (!('planRunId' in plan) || !plan.planRunId) throw new Error('missing DNS plan');
    f.loseDnsReceipt();
    expect(await applyDnsPlan(f.ctx, { ...f.params, planId: plan.planRunId, confirmActions: plan.confirmActions })).toMatchObject({ kind: 'executed', result: { success: false } });
    const recovery = await f.plan();
    expect(recovery, JSON.stringify(recovery)).toMatchObject({ state: 'mx_recovery' });
    if (!('planRunId' in recovery) || !recovery.planRunId) throw new Error('missing DNS recovery');
    expect(await applyDnsPlan(f.ctx, { ...f.params, planId: recovery.planRunId, confirmActions: recovery.confirmActions })).toMatchObject({ kind: 'executed', result: { success: true } });
    expect(f.tofu.apply).toHaveBeenCalledTimes(1);
  });
  it('can replan after OpenTofu confirms the MX apply never started', async () => {
    const f = fixture();
    expect((await applyTestInbound(f.ctx, await f.first())).success).toBe(true);
    const first = await f.plan();
    if (!('planRunId' in first) || !first.planRunId) throw new Error('missing MX plan');
    f.dnsNotStarted();
    expect(await applyDnsPlan(f.ctx, { ...f.params, planId: first.planRunId, confirmActions: first.confirmActions })).toMatchObject({ kind: 'executed', result: { success: false } });
    expect(await f.plan()).toMatchObject({ state: 'mx_creation' });
  });
  it('preserves pending DNS ownership if private engine state disappears after the recovery review', async () => {
    const f = fixture();
    expect((await applyTestInbound(f.ctx, await f.first())).success).toBe(true);
    const first = await f.plan();
    if (!('planRunId' in first) || !first.planRunId) throw new Error('missing MX plan');
    f.loseDnsReceipt();
    await applyDnsPlan(f.ctx, { ...f.params, planId: first.planRunId, confirmActions: first.confirmActions });
    const recover = await f.plan();
    if (!('planRunId' in recover) || !recover.planRunId) throw new Error('missing recovery');
    f.loseEngineState();
    expect(await applyDnsPlan(f.ctx, { ...f.params, planId: recover.planRunId, confirmActions: recover.confirmActions })).toMatchObject({ kind: 'executed', result: { success: false } });
    expect(f.ctx.repos.environments.findById(f.target.id)!.platformBindings['dnsEngine_test-inbound-email']).toHaveProperty('attempt');
  });
  it('rechecks the exact route before an approved DNS plan executes', async () => {
    const f = fixture();
    expect((await applyTestInbound(f.ctx, await f.first())).success).toBe(true);
    const plan = await f.plan();
    if (!('planRunId' in plan) || !plan.planRunId) throw new Error('missing DNS plan');
    f.setRoute({ ...routeData, url: 'https://foreign.example.com' });
    expect(await applyDnsPlan(f.ctx, { ...f.params, planId: plan.planRunId, confirmActions: plan.confirmActions })).toMatchObject({ kind: 'executed', result: { success: false } });
    expect(f.tofu.apply).not.toHaveBeenCalled();
  });
  it('reviews only the MX for a matching external route and always preserves its unacknowledged provenance', async () => {
    const f = fixture();
    f.setResponse(0);
    expect((await applyTestInbound(f.ctx, await f.first())).success).toBe(false);
    const pending = f.ctx.repos.environments.findById(f.target.id)!.platformBindings.testInboundEmail;
    const plan = await f.plan();
    expect(plan).toMatchObject({ state: 'mx_creation', routeProvenance: 'externally_observed', actions: [{ type: 'create' }] });
    if (!('planRunId' in plan) || !plan.planRunId) throw new Error('missing external route MX plan');
    const planId = plan.planRunId;
    vi.spyOn(reviewService, 'currentLocalReviewOrigin').mockResolvedValue('http://127.0.0.1:47832/v/test');
    registerHvDevxTools(f.commands, f.ctx);
    for (const command of [await f.commands.execute('hv_plan', { project: f.params.project.name, env: 'next', scope: 'test-inbound-email' }),
      await f.commands.execute('hv_runs', { project: f.params.project.name, action: 'report', runId: planId })]) {
      expect(command).toMatchObject({ data: { reviewStatus: 'Awaiting approval', waitForApproval: { planId: expect.any(String), reviewDigest: expect.any(String) } }, next: ['hv_review_wait'], agentInstruction: { action: 'continue' } });
      expect(command.hint).toContain('After browser approval');
      expect(command.agentInstruction?.message).not.toContain('in chat');
    }
    const apply = { project: f.params.project.name, planId, useBrowserApproval: true };
    expect(await f.commands.execute('hv_apply', apply)).toMatchObject({ ok: false });
    expect(await f.commands.execute('hv_apply', { project: apply.project, planId, confirmActions: plan.confirmActions })).toMatchObject({ ok: false });
    expect(f.tofu.apply).not.toHaveBeenCalled();
    const catalog = new LocalReviewCatalog(directory);
    const item = catalog.get(planId)!;
    expect(item.status).toBe('Awaiting approval');
    const page = reviewDetail(item, '/reviews', '/reviews/' + planId, [], 'fixture-token');
    const decision = page.split('<div class="support-panel">')[0]!;
    for (const fact of [hostname, callback, 'MX 10 mx.sendgrid.net', 'every address', 'externally managed']) expect(decision).toContain(fact);
    catalog.approve(planId, item.approval!.digest);
    expect(await f.commands.execute('hv_apply', apply)).toMatchObject({ ok: true, data: { applied: true } });
    expect(f.tofu.apply).toHaveBeenCalledTimes(1);
    f.propagate();
    delete f.params.spec.environments.owner;
    expect(await testInboundStatus(f.ctx, f.params)).toMatchObject({ state: 'configured', routeProvenance: 'externally_observed',
      mxOwnership: 'confirmed', applicationDelivery: 'unverified' });
    expect(await f.plan()).toMatchObject({ state: 'configured', actions: [], routeProvenance: 'externally_observed' });
    expect(f.ctx.repos.environments.findById(f.target.id)!.platformBindings.testInboundEmail).toEqual(pending);
    expect(f.writesBefore()).toEqual(['POST /v3/user/webhooks/parse/settings']);
  });
  const changedEvidence: [string, (f: ReturnType<typeof fixture>) => void][] = [
    ['missing', f => f.setRoute(null)],
    ['unreadable', f => f.unknown()],
    ['different callback', f => f.setRoute({ ...routeData, url: 'https://private.example.net/wrong' })],
    ['raw mail', f => f.setRoute({ ...routeData, send_raw: true })],
    ['no spam check', f => f.setRoute({ ...routeData, spam_check: false })],
    ['policy on exact read', f => { f.setListed([routeData]); f.setRoute({ ...routeData, security_policy: 'unreviewed-policy' }); }],
    ['policy on account list', f => f.setListed([{ ...routeData, security_policy: 'unreviewed-policy' }])],
    ['different account listing', f => f.setListed([{ ...routeData, url: 'https://private.example.net/wrong' }])],
    ['duplicate listing', f => f.setListed([routeData, routeData])],
    ['incomplete listing', f => f.setListed([{ hostname }])],
    ['parent authorization', f => f.unverifyParent()],
    ['zone account', f => f.changeZoneAccount()],
    ['Google service', f => f.google.mockResolvedValue({ state: 'ready', target: { origin: new URL(callback).origin, targetFingerprint: 'different-service' } })],
    ['wildcard', f => f.conflict('*.staging.example.com', 'MX')],
    ['existing DNS', f => f.conflict(hostname, 'A')],
    ['private receipt missing', f => {
      const current = f.ctx.repos.environments.findById(f.target.id)!;
      expect(f.ctx.repos.environments.replacePlatformBindingsIfUnchanged(current, {})).toBe(true);
    }],
    ['spec changed', f => new ProjectSpecRepository().insert(f.params.project.id, 2, f.params.spec)],
  ];
  it.each(changedEvidence)('blocks a previously browser-approved external MX when evidence changes: %s', async (scenario, change) => {
    const f = fixture();
    await f.lostRouteResponse();
    const saved = await f.mxPlan();
    f.approve(saved.planId);
    change(f);
    const applied = await f.commands.execute('hv_apply', { project: f.params.project.name, planId: saved.planId, useBrowserApproval: true });
    if (scenario === 'spec changed') expect(applied).toMatchObject({ ok: false });
    else expect(applied).toMatchObject({ ok: true, data: { applied: false } });
    expect(JSON.stringify(applied)).not.toMatch(/unreviewed-policy|private\.example\.net/);
    expect(f.tofu.apply).not.toHaveBeenCalled();
    expect(f.writesBefore()).toHaveLength(1);
  });
  it('keeps raw DNS engine diagnostics out of external-route planning and apply results', async () => {
    const f = fixture();
    await f.lostRouteResponse();
    const plan = await f.mxPlan();
    f.approve(plan.planId);
    f.dnsNotStarted();
    const result = await applyDnsPlan(f.ctx, plan);
    expect(result).toMatchObject({ kind: 'executed', result: { success: false } });
    expect(JSON.stringify(result)).not.toContain('fixture saved plan expired before execution');
    f.blockEnginePlan('private provider error for test');
    const blocked = await f.plan();
    expect(blocked).toMatchObject({ blocked: [expect.stringContaining('could not verify a safe plan')] });
    expect(JSON.stringify(blocked)).not.toContain('private provider error');
  });
  it('will not apply a legacy confirmed-route MX plan to an unacknowledged attempt', async () => {
    const f = fixture();
    expect((await applyTestInbound(f.ctx, await f.first())).success).toBe(true);
    const saved = await f.mxPlan();
    const current = f.ctx.repos.environments.findById(f.target.id)!;
    const receipt = current.platformBindings.testInboundEmail as { state: string; review: unknown };
    expect(f.ctx.repos.environments.replacePlatformBindingsIfUnchanged(current, { ...current.platformBindings,
      testInboundEmail: { state: 'submitted', review: receipt.review } })).toBe(true);
    expect(await applyDnsPlan(f.ctx, saved)).toMatchObject({ kind: 'executed', result: { success: false } });
    expect(f.tofu.apply).not.toHaveBeenCalled();
  });
  it('rejects an external review stripped of its mail destination and a new plan without its own approval', async () => {
    const f = fixture();
    await f.lostRouteResponse();
    const first = await f.mxPlan();
    f.approve(first.planId);
    const second = await f.mxPlan();
    const doc = f.ctx.repos.runs.findById(second.planId)!.plan as { actions: Record<string, unknown>[] };
    expect(planRunDocumentSchema.safeParse({ ...doc, actions: [{ ...doc.actions[0], reason: 'Update DNS' }] }).success).toBe(false);
    expect(await applyDnsPlan(f.ctx, second)).toMatchObject({ kind: 'blocked', reviewPlanId: second.planId });
    expect(f.tofu.apply).not.toHaveBeenCalled();
  });
  it('rechecks an external route before recovering an interrupted MX write and only saves native DNS ownership', async () => {
    const f = fixture();
    await f.lostRouteResponse();
    const pending = f.ctx.repos.environments.findById(f.target.id)!.platformBindings.testInboundEmail;
    const publish = await f.mxPlan(); f.approve(publish.planId);
    f.loseDnsReceipt();
    expect(await applyDnsPlan(f.ctx, publish)).toMatchObject({ kind: 'executed', result: { success: false } });
    const recovery = await f.mxPlan();
    expect(recovery.confirmActions).toEqual(['dns-reconcile:test-inbound-email']);
    expect(await applyDnsPlan(f.ctx, recovery)).toMatchObject({ kind: 'blocked' });
    f.approve(recovery.planId);
    f.setRoute({ ...routeData, security_policy: 'new-policy' });
    expect(await applyDnsPlan(f.ctx, recovery)).toMatchObject({ kind: 'executed', result: { success: false } });
    expect(await f.plan()).toMatchObject({ blocked: [expect.stringContaining('security policy')] });
    f.setRoute(routeData);
    const fresh = await f.mxPlan(); f.approve(fresh.planId);
    expect(await applyDnsPlan(f.ctx, fresh)).toMatchObject({ kind: 'executed', result: { success: true } });
    expect(f.tofu.apply).toHaveBeenCalledTimes(1);
    expect(f.writesBefore()).toHaveLength(1);
    expect(f.ctx.repos.environments.findById(f.target.id)!.platformBindings.testInboundEmail).toEqual(pending);
    f.propagate();
    expect(await testInboundStatus(f.ctx, f.params)).toMatchObject({ state: 'configured', routeProvenance: 'externally_observed', mxOwnership: 'confirmed' });
    f.changeMxId();
    expect(await f.plan()).toMatchObject({ blocked: [expect.stringContaining('native identity changed')] });
  });
  it.each([
    ['absent', null, 'does not currently list a route'],
    ['changed', { ...routeData, url: 'https://unrelated.example.net/secret' }, 'different callback or mail settings'],
  ] as const)('reports the %s account observation after unacknowledged creation without writing', async (_, remote, detail) => {
    const f = fixture();
    const reviewed = await f.first();
    f.setResponse(0);
    expect((await applyTestInbound(f.ctx, reviewed)).success).toBe(false);
    f.setRoute(remote);
    const status = await testInboundStatus(f.ctx, f.params);
    expect(status).toMatchObject({ state: 'unverified', applicationDelivery: 'unverified', reason: expect.stringContaining(detail) });
    expect(JSON.stringify(status)).not.toContain('unrelated.example.net');
    expect(await f.plan()).toMatchObject({ blocked: [expect.stringContaining(detail)] });
    expect(f.writesBefore()).toHaveLength(1);
    expect(f.tofu.plan).not.toHaveBeenCalled();
  });
  it('allows a new review after a definite access rejection, retaining the prior inbox', async () => {
    const f = fixture(); const reviewed = await f.first(); f.setResponse(403);
    expect((await applyTestInbound(f.ctx, reviewed)).success).toBe(false);
    expect(await f.plan()).toMatchObject({ state: 'route_creation' });
    expect(f.writesBefore()).toHaveLength(1);
    expect(f.ctx.repos.environments.findByProjectAndName(f.params.project.id, 'owner')!.platformBindings.email).toMatchObject({ inbound: { hostname: oldHostname } });
  });
});

async function replacementFixture() {
  const f = fixture();
  const { ctx, params, target } = f;
  const setup = async (p: typeof params) => {
    const route = await planTestInbound(ctx, p);
    if (!('planRunId' in route) || !route.planRunId) throw Error(JSON.stringify(route));
    expect(await applyTestInbound(ctx, { ...p, planId: route.planRunId, confirmActions: route.confirmActions })).toMatchObject({ success: true });
    const mx = await planTestInbound(ctx, p);
    if (!('planRunId' in mx) || !mx.planRunId) throw Error(JSON.stringify(mx));
    expect(await applyDnsPlan(ctx, { ...p, planId: mx.planRunId, confirmActions: mx.confirmActions })).toMatchObject({ kind: 'executed', result: { success: true } });
  };
  await setup(params);
  f.propagate();
  const old = ctx.repos.environments.findById(target.id)!;
  const original = old.platformBindings.testInboundEmail as { review: unknown };
  ctx.repos.environments.updatePlatformBindings(old.id, { testInboundEmail: { review: original.review, state: 'submitted' }, other: 'retained' });
  const next = params.spec.environments.next!;
  const spec = projectSpecSchema.parse({ ...params.spec, environments: { ...params.spec.environments, next: { ...next, inboundTestEmail: undefined },
    keeper: { ...next, inboundTestEmail: { ...next.inboundTestEmail, hostname: keeperHostname } } } });
  const keeper = ctx.repos.environments.create({ projectId: params.project.id, name: 'keeper' });
  f.google.mockImplementation(async (_project, env) => ({ state: 'ready', target: env.id === keeper.id
    ? { origin: new URL(keeperCallback).origin, targetFingerprint: 'keeper' } : { origin: new URL(callback).origin, targetFingerprint: 'identity' } }));
  new ProjectSpecRepository().insert(params.project.id, 2, spec);
  const p = { ...params, spec, specRevision: 2 };
  await setup({ ...p, environmentName: 'keeper' });
  f.retire();
  const delivery = { environment: 'keeper', hostname: keeperHostname, callback: keeperCallback, receivedAt: new Date().toISOString(), evidence: 'test-run/381' };
  const plan = async () => {
    const result = await planTestInboundRetirement(ctx, p, delivery);
    if (!('planRunId' in result) || !result.planRunId) throw Error(JSON.stringify(result));
    return { ...p, ...result, planId: result.planRunId, confirmActions: result.confirmActions };
  };
  const removeMx = async () => {
    const mx = await plan();
    expect(mx.state).toBe('mx_retirement');
    const result = await applyDnsPlan(ctx, mx);
    expect(result, JSON.stringify(result)).toMatchObject({ kind: 'executed', result: { success: true } });
  };
  return { ...f, keeper, p, delivery, reviewRetirement: plan, removeMx };
}

describe('retirement of an externally managed replaced disposable receiver', () => {
  it('retires only the saved test receiver after Google confirmed its environment teardown', async () => {
    const f = await replacementFixture();
    const { ctx, target, commands } = f;
    const args = { project: f.p.project.name, env: target.name, scope: 'test-inbound-retirement', intent: 'remove' };
    expect(await commands.execute('hv_plan', args)).toMatchObject({ ok: false });
    const spec = { ...f.p.spec, environments: { ...f.p.spec.environments } };
    delete spec.environments[target.name];
    new ProjectSpecRepository().insert(f.p.project.id, 3, spec);
    const retired = { provider: 'cloudrun', services: {}, engine: {}, gcp: { tornDownAt: new Date().toISOString() } };
    ctx.repos.environments.updatePlatformBindings(target.id, retired);
    f.google.mockImplementation(async () => { throw Error('the retired Cloud Run service is absent'); });
    const mx = await commands.execute('hv_plan', args);
    expect(mx, JSON.stringify(mx)).toMatchObject({ ok: true, data: { state: 'mx_retirement' } });
    const saved = mx.data as { planId: string; confirmActions: string[] };
    const removedMx = await commands.execute('hv_apply', { project: f.p.project.name, planId: saved.planId, confirmActions: saved.confirmActions });
    expect(removedMx, JSON.stringify(removedMx)).toMatchObject({ ok: true, data: { applied: true } });
    const route = await commands.execute('hv_plan', args);
    expect(route, JSON.stringify(route)).toMatchObject({ ok: true, data: { state: 'delete' } });
    const deletion = route.data as { planId: string; confirmActions: string[] };
    const removed = await commands.execute('hv_apply', { project: f.p.project.name, planId: deletion.planId, confirmActions: deletion.confirmActions });
    expect(removed, JSON.stringify(removed)).toMatchObject({ ok: true, data: { applied: true } });
    expect(f.writesBefore().filter(w => w.startsWith('DELETE'))).toEqual(['DELETE /v3/user/webhooks/parse/settings/' + hostname]);
    expect(ctx.repos.environments.findById(target.id)?.platformBindings.gcp).toEqual(retired.gcp);
    expect(await commands.execute('hv_plan', args)).toMatchObject({ ok: true, data: { state: 'retirement_recorded' } });
  });
  it('requires application evidence, separately reviews the owned MX and permanent route deletion, and preserves other routes and receipts', async () => {
    const f = await replacementFixture();
    const { ctx, p, delivery } = f;
    const args = { project: p.project.name, env: p.environmentName, scope: 'test-inbound-retirement' };
    expect(await f.commands.execute('hv_plan', args)).toMatchObject({ ok: false });
    expect(await f.commands.execute('hv_plan', { ...args, replacementDelivery: { ...delivery, callback } })).toMatchObject({ ok: false });
    expect(await f.commands.execute('hv_plan', { ...args, replacementDelivery: { ...delivery, receivedAt: '2000-01-01T00:00:00Z' } })).toMatchObject({ ok: false });
    const dns = await f.commands.execute('hv_plan', { ...args, replacementDelivery: delivery });
    expect(dns, JSON.stringify(dns)).toMatchObject({ ok: true, data: { state: 'mx_retirement', actions: [{ type: 'destroy' }] } });
    await f.removeMx();
    const plan = await f.reviewRetirement();
    expect(plan.state).toBe('delete');
    const review = readFileSync(ctx.repos.runs.planReport(plan.planId)!.htmlPath, 'utf8');
    for (const text of [hostname, callback, keeperHostname, keeperCallback, '1234', 'unknown', 'submitted', 'test-run/381', 'Permanently delete']) expect(review).toContain(text);
    expect((await applyTestInboundRetirement(ctx, { ...plan, confirmActions: [] })).success).toBe(false);
    expect(await applyTestInboundRetirement(ctx, await f.reviewRetirement())).toMatchObject({ success: true });
    expect(f.writesBefore().filter(s => s.startsWith('DELETE'))).toEqual(['DELETE /v3/user/webhooks/parse/settings/' + hostname]);
    expect(ctx.repos.environments.findById(f.target.id)!.platformBindings).toEqual({ other: 'retained' });
    expect(await f.commands.execute('hv_plan', { ...args, replacementDelivery: delivery })).toMatchObject({ ok: true, data: { state: 'retirement_recorded', actions: [] } });
    expect(await testInboundStatus(ctx, { ...p, environmentName: 'keeper' })).toMatchObject({ state: 'configured' });
  });
  it('reconciles the disappeared MX from readable private state without performing a second DNS mutation', async () => {
    const f = await replacementFixture();
    f.loseDnsReceipt();
    const mx = await f.reviewRetirement();
    expect(await applyDnsPlan(f.ctx, mx)).toMatchObject({ kind: 'executed', result: { success: false } });
    const recovery = await f.reviewRetirement();
    expect(recovery.state).toBe('mx_reconciliation');
    const writes = f.tofu.apply.mock.calls.length;
    expect(await applyDnsPlan(f.ctx, recovery)).toMatchObject({ kind: 'executed', result: { success: true } });
    expect(f.tofu.apply).toHaveBeenCalledTimes(writes);
    expect((await f.reviewRetirement()).state).toBe('delete');
  });
  it('preserves foreign mail or a changed native host even after its review was saved', async () => {
    const f = await replacementFixture();
    const mx = await f.reviewRetirement();
    f.conflict(hostname, 'MX');
    const writes = f.tofu.apply.mock.calls.length;
    expect(await applyDnsPlan(f.ctx, mx)).toMatchObject({ kind: 'executed', result: { success: false } });
    expect(f.tofu.apply).toHaveBeenCalledTimes(writes);
    expect(f.writesBefore().filter(s => s.startsWith('DELETE'))).toEqual([]);
  });
  it('submits only one deletion when two independently approved plans race', async () => {
    const f = await replacementFixture();
    await f.removeMx();
    const first = await f.reviewRetirement();
    const second = await f.reviewRetirement();
    const results = await Promise.all([applyTestInboundRetirement(f.ctx, first), applyTestInboundRetirement(f.ctx, second)]);
    expect(results.filter(r => r.success)).toHaveLength(1);
    expect(f.writesBefore().filter(s => s.startsWith('DELETE'))).toHaveLength(1);
  });
  it('preserves mail for another hostname that aliases the test receiver', async () => {
    const f = await replacementFixture();
    const plan = await f.reviewRetirement();
    f.conflict('billing.staging.example.com', 'CNAME', hostname.toUpperCase() + '.');
    const previousApplies = f.tofu.apply.mock.calls.length;
    expect(await applyDnsPlan(f.ctx, plan)).toMatchObject({ kind: 'executed', result: { success: false } });
    expect(f.tofu.apply).toHaveBeenCalledTimes(previousApplies);
    expect(await planTestInboundRetirement(f.ctx, f.p, f.delivery)).toMatchObject({ blocked: [expect.stringContaining('points to it')] });
  });
  it('accepts the current display name for the replacement receiver', async () => {
    const f = await replacementFixture();
    const spec = { ...f.p.spec, environmentNames: { keeper: 'new-staging' } };
    new ProjectSpecRepository().insert(f.p.project.id, 3, spec);
    const commands = new CommandRegistry(f.ctx);
    registerCoreTools(commands, f.ctx);
    const plan = await commands.execute('hv_plan', { project: f.p.project.name, env: f.p.environmentName, scope: 'test-inbound-retirement',
      replacementDelivery: { ...f.delivery, environment: 'new-staging' } });
    expect(plan, JSON.stringify(plan)).toMatchObject({ ok: true, data: { state: 'mx_retirement' } });
  });
  it('refuses permanent deletion if the old callback changed even after public mail stopped', async () => {
    const f = await replacementFixture();
    await f.removeMx();
    const plan = await f.reviewRetirement();
    f.setRoute({ ...routeData, url: 'https://different.a.run.app/mail' });
    expect((await applyTestInboundRetirement(f.ctx, plan)).success).toBe(false);
    expect(f.writesBefore().filter(s => s.startsWith('DELETE'))).toEqual([]);
  });
  it('checks the account again under the apply lock and leaves both routes intact on drift', async () => {
    const f = await replacementFixture();
    await f.removeMx();
    const review = await f.reviewRetirement();
    f.switchAccount();
    expect((await applyTestInboundRetirement(f.ctx, review)).success).toBe(false);
    expect(f.writesBefore().filter(s => s.startsWith('DELETE'))).toEqual([]);
  });
  it('confirms a lost deletion reply from independent list and exact absence without repeating the deletion', async () => {
    const f = await replacementFixture();
    await f.removeMx();
    f.loseDelete();
    expect((await applyTestInboundRetirement(f.ctx, await f.reviewRetirement())).success).toBe(false);
    const resumed = await f.reviewRetirement();
    expect(resumed.state).toBe('record-absence');
    expect((await applyTestInboundRetirement(f.ctx, resumed)).success).toBe(true);
    expect(f.writesBefore().filter(s => s.startsWith('DELETE'))).toHaveLength(1);
  });
});
