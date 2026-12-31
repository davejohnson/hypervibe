import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { createCommandContext } from '../context.js';
import { applyInfrastructureEngine, planInfrastructureEngine, verifyGcpDnsSource } from '../infrastructure-engine.js';
import {
  registerCloudflarePluginForTest,
  unregisterCloudflarePluginForTest,
  type CloudflarePluginModule,
} from '../../test/cloudflare-plugin-fixture.js';
import * as dns from '../dns-engine.js';
import * as absence from '../dns-absence.js';
import * as frontend from '../google-https-route.js';
import * as preparation from '../../domain/services/cloud-prepare.js';
import * as dnsConnections from '../../adapters/dns-observation/connections.js';
import type { EngineContext } from '../infrastructure-engine.js';
import { domainEngineKey } from '../../adapters/providers/gcp/tofu/gcp-engine.backend.js';
import { googleFrontendName } from '../../adapters/providers/gcp/tofu/gcp-https-load-balancer.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { CloudRunAdapter } from '../../adapters/providers/gcp/cloudrun.adapter.js';
import { OpenTofuEngine } from '../../adapters/engine/opentofu/engine.js';
import * as install from '../../adapters/engine/opentofu/install.js';
import { ConvergeExecutor, dnsPlanEntries } from '../../domain/plan/converge.executor.js';
vi.mock('../../adapters/providers/gcp/gcp-image-repository.js', async (original) => ({ ...await original<typeof import('../../adapters/providers/gcp/gcp-image-repository.js')>(),
  observeImageRepository: async () => ({ state: 'present' as const }) }));

let directory: string;
let cloudflarePlugin: CloudflarePluginModule;
beforeEach(async () => {
  SqliteAdapter.resetInstance(); directory = mkdtempSync(path.join(tmpdir(), 'hv-gcp-dns-stages-'));
  SqliteAdapter.getInstance(path.join(directory, 'test.db')).migrate();
  cloudflarePlugin = await registerCloudflarePluginForTest();
});
afterEach(() => { unregisterCloudflarePluginForTest(); vi.restoreAllMocks(); vi.unstubAllGlobals(); SqliteAdapter.resetInstance(); rmSync(directory, { recursive: true, force: true }); });

function fixture(options: { owned?: boolean; mapping?: boolean; apiMapping?: boolean; remove?: boolean } = {}) {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'gcp-dns-stages', defaultPlatform: 'cloudrun' });
  project.gitRemoteUrl = 'https://github.com/example/dns-stages';
  const identity = { provider: 'aws' as const, zoneId: 'Z123456', zoneName: 'example.com', scope: { accountId: '123456789012' } };
  const environment = ctx.repos.environments.create({ projectId: project.id, name: 'staging', platformBindings: {
    engine: { kind: 'opentofu', ...(options.remove ? { domains: ['app.example.com'] } : {}) },
    services: { web: { serviceId: 'native-web-staging' }, ...(options.apiMapping && { api: { serviceId: 'native-api-staging' } }) },
    ...(options.remove ? { dnsEngine: { version: 1, zone: identity, domain: 'app.example.com', ownedOwners: ['gcp-domain'],
      recordsEncrypted: ctx.secretStore.encryptObject([]), ownersEncrypted: ctx.secretStore.encryptObject({}),
      configurationEncrypted: ctx.secretStore.encryptObject({}), zoneFingerprint: 'observed-zone' } } : {}),
  } });
  const connection = ctx.repos.connections.create({ provider: 'cloudrun', scope: 'example/dns-stages', credentialsEncrypted: ctx.secretStore.encryptObject({
    projectId: 'demo-project', runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com',
    credentials: JSON.stringify({ type: 'service_account', private_key: 'synthetic-key', client_email: 'deploy@demo-project.iam.gserviceaccount.com' }),
  }) });
  ctx.repos.connections.updateStatus(connection.id, 'verified');
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: { staging: {
    hosting: { provider: 'cloudrun', region: 'us-central1' }, services: { web: {} },
    ...(!options.remove ? { domain: 'app.example.com', dns: { provider: 'aws', zone: { id: identity.zoneId, name: identity.zoneName, accountId: identity.scope.accountId } } } : {}),
  } } });
  vi.spyOn(CloudRunAdapter.prototype, 'engineAccessToken').mockResolvedValue('synthetic-engine-token');
  vi.spyOn(CloudRunAdapter.prototype, 'siteVerificationAccessToken').mockResolvedValue('synthetic-verification-token');
  vi.spyOn(install, 'ensureEngineBinary').mockResolvedValue({ ok: true, binary: '/not-executed' });
  vi.spyOn(install, 'enginePluginCacheDir').mockReturnValue(directory);
  const segment = { id: 'saved-dns-segment', engine: 'opentofu' as const, planDigest: 'a'.repeat(64), configurationDigest: 'b'.repeat(64), engineVersion: '1.13.9', providerVersions: { aws: '6.44.0' } };
  const prepare = vi.spyOn(dns, 'prepareDnsEnginePlan').mockImplementation(async input => {
    const planId = `saved-dns-plan-${input.owner}`;
    const hostSegment = { ...segment, id: `opentofu:${planId}` };
    const address = `aws_route53_record.${input.owner.replace(/[^a-z0-9_]/gi, '_')}`;
    return { ready: false,
      actions: [{ id: `dns:${address}`, type: input.remove ? 'destroy' : 'create', verified: true,
        resource: { kind: 'domain', name: input.domain, provider: `dns-${identity.provider}` }, reason: 'Exact reviewed DNS stage',
        ...(input.remove ? { requiresConfirm: true, dataBearing: true } : {}),
        metadata: { operation: 'dnsEngine', engineSegment: { ...hostSegment, addresses: [address] } } }],
      descriptor: { version: 1, planId, segment: hostSegment, zone: identity,
        state: dns.dnsEngineState(environment, identity.provider, input.owner),
        owner: input.owner, domain: input.domain, connectionId: 'aws-connection', zoneFingerprint: 'observed-zone', payloadEncrypted: 'encrypted' },
    };
  });
  const engine = vi.spyOn(OpenTofuEngine.prototype, 'plan').mockImplementation(async ({ configuration }) => {
    const hostingSegment = { ...segment, id: 'saved-hosting-segment', providerVersions: { google: '8.9.0' } };
    return { ok: true, segmentId: hostingSegment.id, segment: hostingSegment, planFile: '/not-executed', blockers: [], unmanagedDeletes: [],
      actions: Object.entries(configuration.resources).map(([address, resource]) => ({ id: resource.actionId, type: 'create',
        resource: { kind: resource.kind, name: resource.name, provider: 'gcp' }, verified: true, reason: 'Native hosting claim',
        ...(resource.requiresConfirm && { requiresConfirm: true }),
        metadata: { engineSegment: { ...hostingSegment, addresses: [address] } } })),
    };
  });
  const mapping = { metadata: { name: 'app.example.com', namespace: '123456789', uid: 'native-mapping-uid', generation: 1 },
    spec: { routeName: 'native-web-staging' }, status: { observedGeneration: 1, conditions: [{ type: 'Ready', status: 'False' }],
      resourceRecords: [{ name: 'app', type: 'CNAME', rrdata: 'provider-returned.example.net.' }] } };
  const apiMapping = { metadata: { ...mapping.metadata, name: 'api.example.com', uid: 'api-mapping-uid' },
    spec: { routeName: 'native-api-staging' }, status: { ...mapping.status,
      resourceRecords: [{ name: 'api', type: 'CNAME', rrdata: 'api-origin.example.net.' }] } };
  // State is a saved snapshot; changing the provider fixture must not change this ownership evidence.
  const stateMappings = [mapping, ...(options.apiMapping ? [apiMapping] : [])].map(live => ({
    mode: 'managed', type: 'google_cloud_run_domain_mapping',
    address: `google_cloud_run_domain_mapping.${domainEngineKey(live.metadata.name, live === apiMapping)}`,
    values: { id: `locations/us-central1/namespaces/demo-project/domainmappings/${live.metadata.name}`,
      name: live.metadata.name, project: 'demo-project', location: 'us-central1',
      metadata: [{ namespace: 'demo-project', uid: live.metadata.uid }], spec: [{ route_name: live.spec.routeName }] },
  }));
  const inspect = vi.spyOn(OpenTofuEngine.prototype, 'inspectState').mockImplementation(async params => ({ ok: true, present: true,
    value: params.project({ format_version: '1.0', values: { root_module: { resources: stateMappings } } }),
  }));
  const requests: Array<{ url: string; method: string }> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input); requests.push({ url, method: init?.method ?? 'GET' });
    if (url.endsWith('/webResource')) return Response.json({ items: options.owned ? [{ id: 'dns://example.com',
      site: { type: 'INET_DOMAIN', identifier: 'example.com' }, owners: ['deploy@demo-project.iam.gserviceaccount.com'] }] : [] });
    if (url.endsWith('/token')) return Response.json({ token: 'google-site-verification=staged-fixture', method: 'DNS_TXT' });
    if (init?.method && init.method !== 'GET') throw Error('Planning must not mutate provider infrastructure');
    if (url.endsWith('/domainmappings/api.example.com') && options.apiMapping) return Response.json(apiMapping);
    if (url.endsWith('/domainmappings/app.example.com') && options.mapping) return Response.json(mapping);
    if (url.includes('/secrets?')) return Response.json({ secrets: [] });
    return new Response('', { status: 404 });
  }));
  return { ctx, project, environment, spec, prepare, engine, inspect, requests, mapping };
}

it('keeps a retained Cloud Run hostname out of retirement during private verification', async () => {
  const f = fixture({ owned: true, mapping: true, remove: true });
  const env = f.spec.environments.staging;
  if (!env?.services.web) throw new Error('missing private web fixture');
  env.services.web.public = false;
  env.googleHttpsLoadBalancer = { hostname: 'app.example.com', service: 'web',
    dns: { provider: 'aws', zone: { id: 'Z123456', name: 'example.com', accountId: '123456789012' } } };
  vi.spyOn(preparation, 'isCloudPreparedForHttps').mockReturnValue(true);
  const result = await planInfrastructureEngine(f.ctx, { ...f, environmentName: 'staging', specRevision: 1 });
  expect(f.prepare).not.toHaveBeenCalled();
  expect(result).toHaveProperty('blocked');
  expect(f.engine).not.toHaveBeenCalled();
});

function privateFrontend() {
  const f = fixture();
  const env = f.spec.environments.staging;
  if (!env?.services.web || !env.dns) throw new Error('missing web and zone fixture');
  const hostname = 'app.example.com';
  env.services.web.public = false;
  env.googleHttpsLoadBalancer = { hostname, service: 'web', dns: env.dns, redirectHttp: true };
  delete env.domain;
  delete env.dns;
  vi.spyOn(preparation, 'isCloudPreparedForHttps').mockReturnValue(true);
  const id = 'projects/demo-project/locations/global/dnsAuthorizations/' + googleFrontendName(f.environment.id, hostname);
  const proof = { name: '_acme-challenge_a123.' + hostname + '.', type: 'CNAME', data: 'proof.authorize.certificatemanager.goog.' };
  const saved = { address: frontend.authorizationAddress, mode: 'managed', values: { id, dns_resource_record: [{ ...proof }] } };
  const live = { authorized: true, certificate: false, listener: false, redirect: false, malformed: false };
  const resources = [saved];
  f.inspect.mockImplementation(async params => ({ ok: true, present: true,
    value: params.project({ format_version: '1.0', values: { root_module: { resources } } }),
  }));
  const original = fetch;
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/dnsAuthorizations/') && live.authorized) {
      return Response.json({ name: id, domain: hostname, type: 'PER_PROJECT_RECORD', dnsResourceRecord: proof });
    }
    if (url.includes('/forwardingRules/') && live.malformed) return Response.json(null);
    if (url.includes('/forwardingRules/') && url.endsWith('-http') && live.redirect) return Response.json({});
    if ((url.includes('/certificates/') && live.certificate) || (url.includes('/forwardingRules/') && live.listener)) return Response.json({});
    return original(input, init);
  });
  const plan = () => planInfrastructureEngine(f.ctx, { ...f, environmentName: 'staging', specRevision: 1 });
  return { ...f, live, resources, saved, proof, plan };
}

it('returns the owned verification CNAME while private without writing DNS or opening a listener', async () => {
  const f = privateFrontend();
  const result = await f.plan();
  expect(result).toMatchObject({ customDomains: [{ name: 'app.example.com', status: 'pending',
    verificationRecord: { name: '_acme-challenge_a123.app.example.com', type: 'CNAME', value: 'proof.authorize.certificatemanager.goog' } }] });
  expect(f.prepare).not.toHaveBeenCalled();
  const config = f.engine.mock.calls.at(-1)?.[0].configuration;
  expect(config?.resources).toHaveProperty([frontend.authorizationAddress]);
  expect(config?.resources).not.toHaveProperty(['google_certificate_manager_certificate.https']);
  expect(config?.resources).not.toHaveProperty(['google_compute_global_forwarding_rule.https']);
});

it.each(['changed-proof', 'certificate', 'listener', 'lost-authorization', 'retained-redirect', 'redirect', 'malformed'] as const)(
  'blocks private preparation on conflicting Google state (%s)', async conflict => {
    const f = privateFrontend();
    if (conflict === 'changed-proof') f.proof.data = 'other.authorize.certificatemanager.goog.';
    if (conflict === 'certificate') f.live.certificate = true;
    if (conflict === 'listener') f.live.listener = true;
    if (conflict === 'redirect') f.live.redirect = true;
    if (conflict === 'malformed') f.live.malformed = true;
    if (conflict === 'lost-authorization') f.live.authorized = false;
    if (conflict === 'retained-redirect') f.resources.push({ ...f.saved, address: 'google_compute_global_forwarding_rule.http_redirect' });
    expect(await f.plan()).toHaveProperty('blocked');
    expect(f.prepare).not.toHaveBeenCalled();
    expect(f.engine).not.toHaveBeenCalled();
  });

it.each(['verified', 'mismatch', 'changed-before-apply'] as const)('extends a prior private authorization with two independently managed names (%s)', async scenario => {
  const f = privateFrontend();
  const route = f.spec.environments.staging?.googleHttpsLoadBalancer;
  if (!route) throw new Error('missing frontend');
  // Receipt written by the single-host release. The original authorization must remain untouched.
  f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { engine: { kind: 'opentofu', httpsFrontend: {
    hostname: 'app.example.com', service: 'web', dnsPublication: 'unstarted', redirectHttpAttempted: false,
    zone: { provider: 'aws', zoneId: 'Z123456', zoneName: 'example.com', scope: { accountId: '123456789012' } },
  } } });
  route.externalHostnames = ['client.other.example', 'planner.other.example'];
  const extra = route.externalHostnames.map((domain, index) => {
    const name = googleFrontendName(f.environment.id, domain);
    const id = 'projects/demo-project/locations/global/dnsAuthorizations/' + name;
    const proof = { name: '_acme-challenge_a123.' + domain + '.', type: 'CNAME', data: 'proof' + index + '.authorize.certificatemanager.goog.' };
    return { domain, name, id, proof, address: 'google_certificate_manager_dns_authorization.https_' + name.slice(-24) };
  });
  const previous = fetch;
  let applied = false;
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const host = extra.find(h => String(input).endsWith('/dnsAuthorizations/' + h.name));
    if (!host) return previous(input, init);
    if (!applied) return new Response(null, { status: 404 });
    return Response.json({ name: host.id, domain: host.domain, type: 'PER_PROJECT_RECORD',
      dnsResourceRecord: scenario === 'mismatch' && host === extra[1] ? f.proof : host.proof });
  });
  const prepare = f.engine.getMockImplementation();
  if (!prepare) throw new Error('missing engine fixture');
  f.engine.mockImplementationOnce(async input => {
    const plan = await prepare(input);
    if (!plan.ok) return plan;
    const action = plan.actions.find(a => a.id.startsWith('google-https:'));
    if (!action) throw new Error('missing authorization action');
    const addresses = extra.map(h => h.address);
    expect(Object.keys(input.configuration.resources).filter(k => k.startsWith('google_certificate_manager_'))).toEqual([frontend.authorizationAddress, ...addresses]);
    return { ...plan, actions: [{ ...action, metadata: { engineSegment: { ...plan.segment, addresses } } }] };
  });
  const plan = await f.plan();
  if ('blocked' in plan) throw new Error(plan.blocked.join(' '));
  if (scenario === 'changed-before-apply') f.proof.data = 'wrong.authorize.certificatemanager.goog.';
  const apply = vi.spyOn(OpenTofuEngine.prototype, 'apply').mockImplementation(async () => {
    applied = true;
    for (const h of extra) f.resources.push({ address: h.address, mode: 'managed', values: { id: h.id, dns_resource_record: [h.proof] } });
    return { outcomes: Object.fromEntries(extra.map(h => [h.address, 'succeeded'])), diagnostics: [] };
  });
  const result = await applyInfrastructureEngine(f.ctx, { ...f, specRevision: 1, planId: plan.planRunId, confirmActions: plan.confirmActions });
  expect(f.prepare).not.toHaveBeenCalled();
  expect(apply).toHaveBeenCalledTimes(scenario === 'changed-before-apply' ? 0 : 1);
  if (scenario === 'changed-before-apply') return;
  expect(result).toMatchObject({ kind: 'executed', result: { success: true } });
  const expected = [f.proof, ...extra.map(h => h.proof)].map((p, i) => ({
    name: i ? route.externalHostnames?.[i - 1] : route.hostname, status: 'pending',
    ...(scenario === 'verified' && { verificationRecord: { name: p.name.slice(0, -1), type: 'CNAME', value: p.data.slice(0, -1) } }),
  }));
  expect(result).toHaveProperty('customDomains', expected);
  expect(f.ctx.repos.environments.findById(f.environment.id)?.platformBindings.engine).toMatchObject({
    httpsFrontend: { externalHostnames: route.externalHostnames, dnsPublication: 'unstarted' },
  });
});

it.each(['verified', 'absent', 'mismatch'] as const)('reports only verified Google DNS instructions in the apply response (%s)', async state => {
  const f = privateFrontend();
  f.resources.length = 0;
  f.live.authorized = false;
  const prepare = f.engine.getMockImplementation();
  if (!prepare) throw new Error('missing engine fixture');
  f.engine.mockImplementationOnce(async input => {
    const plan = await prepare(input);
    if (!plan.ok) return plan;
    return { ...plan, actions: plan.actions.filter(action => action.id.startsWith('google-https:')) };
  });
  const plan = await f.plan();
  if ('blocked' in plan) throw new Error(plan.blocked.join(' '));
  const apply = vi.spyOn(OpenTofuEngine.prototype, 'apply').mockImplementation(async () => {
    if (state !== 'absent') {
      f.live.authorized = true;
      f.resources.push(f.saved);
      if (state === 'mismatch') f.proof.data = 'other.authorize.certificatemanager.goog.';
    }
    return { outcomes: { [frontend.authorizationAddress]: 'succeeded' }, diagnostics: [] };
  });
  const result = await applyInfrastructureEngine(f.ctx, { ...f, specRevision: 1, planId: plan.planRunId, confirmActions: plan.confirmActions });
  expect(result).toMatchObject({ kind: 'executed', result: { success: true } });
  if (state === 'verified') {
    expect(result).toMatchObject({ customDomains: [{ name: 'app.example.com', status: 'pending',
      verificationRecord: { name: '_acme-challenge_a123.app.example.com', type: 'CNAME', value: 'proof.authorize.certificatemanager.goog' } }] });
  } else {
    expect(result).toHaveProperty('customDomains', [{ name: 'app.example.com', status: 'pending' }]);
    expect(result).not.toHaveProperty('customDomains.0.verificationRecord');
    expect(result).toMatchObject({ warnings: expect.arrayContaining([expect.any(String)]) });
  }
  expect(f.prepare).not.toHaveBeenCalled();
  expect(apply).toHaveBeenCalledTimes(1);
});

it.each([true, false])('rechecks private authorization before applying the saved plan (listener appeared: %s)', async appeared => {
  const f = privateFrontend();
  f.resources.length = 0;
  f.live.authorized = false;
  const plan = await f.plan();
  if ('blocked' in plan) throw new Error(plan.blocked.join(' '));
  expect(plan.confirmActions).toContain('google-https:app.example.com');
  f.live.listener = appeared;
  const mutate = vi.spyOn(OpenTofuEngine.prototype, 'apply').mockResolvedValue({
    outcomes: { [frontend.authorizationAddress]: 'not_started' }, diagnostics: ['simulated provider refusal'],
  });
  const result = await applyInfrastructureEngine(f.ctx, { ...f, specRevision: 1, planId: plan.planRunId, confirmActions: plan.confirmActions });
  expect(result).toMatchObject({ kind: 'executed', result: { success: false } });
  expect(mutate).toHaveBeenCalledTimes(appeared ? 0 : 1);
  if (!appeared) {
    const environment = f.ctx.repos.environments.findById(f.environment.id);
    expect(environment?.platformBindings.engine).toMatchObject({ httpsFrontend: { dnsPublication: 'unstarted' } });
  }
  expect(f.prepare).not.toHaveBeenCalled();
});

it.each(['authorize', 'certificate', 'serve'] as const)('renders only the Google frontend resources reviewed for %s', async phase => {
  const f = fixture();
  const env = f.spec.environments.staging!;
  delete env.domain;
  delete env.dns;
  env.googleHttpsLoadBalancer = { hostname: 'app.example.com', service: 'web',
    dns: { provider: 'cloudflare', zone: { name: 'example.com', id: 'zone', accountId: 'account' } } };
  vi.spyOn(preparation, 'isCloudPreparedForHttps').mockReturnValue(true);
  vi.spyOn(frontend, 'planGoogleHttpsRoute').mockResolvedValue({ observed: { phase, records: [], fingerprint: 'observed', publicReady: false } });
  const prepareEngine = f.engine.getMockImplementation()!;
  f.engine.mockImplementationOnce(async input => {
    const planned = await prepareEngine(input);
    if (!planned.ok) return planned;
    const actions = planned.actions.filter(a => a.id.startsWith('google-https:'));
    return { ...planned, actions: [{ ...actions[0]!, metadata: { engineSegment: { ...planned.segment,
      addresses: Object.keys(input.configuration.resources).filter(a => a.endsWith('.https')) } } }] };
  });
  const result = await planInfrastructureEngine(f.ctx, { ...f, environmentName: 'staging', specRevision: 1 });
  expect(result).not.toHaveProperty('blocked');
  const resources = f.engine.mock.calls.at(-1)?.[0].configuration.resources;
  expect(resources).toHaveProperty(['google_certificate_manager_dns_authorization.https']);
  expect(Boolean(resources?.['google_certificate_manager_certificate.https'])).toBe(phase !== 'authorize');
  expect(Boolean(resources?.['google_compute_global_forwarding_rule.https'])).toBe(phase === 'serve');
  if (phase === 'authorize' && !('blocked' in result)) {
    vi.spyOn(frontend, 'observeGoogleHttps').mockResolvedValue({ phase, records: [], publicReady: false, fingerprint: 'observed' });
    vi.spyOn(OpenTofuEngine.prototype, 'apply').mockResolvedValue({ outcomes: { 'google_certificate_manager_dns_authorization.https': 'not_started' }, diagnostics: ['create refused'] });
    const attempted = await applyInfrastructureEngine(f.ctx, { ...f, specRevision: 1, planId: result.planRunId, confirmActions: result.confirmActions });
    expect(attempted).toMatchObject({ kind: 'executed', result: { success: false } });
    const environment = f.ctx.repos.environments.findById(f.environment.id)!;
    const receipt = (environment.platformBindings.engine as { httpsFrontend: frontend.FrontendReceipt }).httpsFrontend;
    expect(receipt).toMatchObject({ hostname: 'app.example.com', dnsPublication: 'unstarted' });
    vi.spyOn(dnsConnections, 'resolveDnsConnection').mockResolvedValue({ observer: {
      observeZone: async () => ({ status: 'present', value: { visibility: 'public' } }), observeRecordSets: async () => ({ status: 'absent' }),
    } } as unknown as Awaited<ReturnType<typeof dnsConnections.resolveDnsConnection>>);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })));
    const ctx = { environment, gcpProjectId: 'demo-project', adapter: { engineAccessToken: async () => 'test-token' } } as unknown as EngineContext;
    await expect(frontend.verifyFrontendRelease(f.ctx, { ...f, specRevision: 1, environmentName: 'staging' }, ctx, receipt, false)).resolves.toBeUndefined();
  }
  if (phase === 'serve' && !('blocked' in result)) {
    expect(new ConvergeExecutor().loadPlan(result.planRunId)).toMatchObject({ document: { engine: { frontend: { phase, fingerprint: 'observed' } } } });
    const observed = vi.spyOn(frontend, 'observeGoogleHttps').mockResolvedValue({ phase: 'certificate', records: [], publicReady: false, fingerprint: 'certificate-pending' });
    const mutate = vi.spyOn(OpenTofuEngine.prototype, 'apply');
    const applied = await applyInfrastructureEngine(f.ctx, { ...f, specRevision: 1, planId: result.planRunId, confirmActions: result.confirmActions });
    expect(observed).toHaveBeenCalled();
    expect(applied).toMatchObject({ kind: 'executed', result: { success: false } });
    expect(mutate).not.toHaveBeenCalled();
  }
});

function retiredHttpsFixture() {
  const f = fixture();
  const env = f.spec.environments.staging;
  if (!env) throw Error('Missing staging fixture');
  delete env.domain;
  delete env.dns;
  const prior = { hostname: 'app.example.com', service: 'web', redirectHttpAttempted: true,
    dnsPublication: 'attempted', proofName: '_acme-challenge_xyz.app.example.com' };
  f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { engine: { kind: 'opentofu', httpsFrontend: prior } });
  vi.spyOn(preparation, 'isCloudPreparedForHttps').mockReturnValue(true);
  vi.spyOn(frontend, 'planGoogleHttpsRoute').mockResolvedValue({});
  const verifyDns = vi.spyOn(frontend, 'verifyFrontendRelease').mockResolvedValue(undefined);
  f.engine.mockResolvedValue({ ok: true, segment: { id: 'empty', engine: 'opentofu', planDigest: 'empty', configurationDigest: 'empty', engineVersion: '1.13.9', providerVersions: {} },
    segmentId: 'empty', planFile: '/unused', actions: [], blockers: [], unmanagedDeletes: [] });
  const mutate = vi.spyOn(OpenTofuEngine.prototype, 'apply');
  const bindings = () => f.ctx.repos.environments.findById(f.environment.id)?.platformBindings.engine;
  const preview = async () => {
    const planned = await planInfrastructureEngine(f.ctx, { ...f, environmentName: 'staging', specRevision: 1 });
    if ('blocked' in planned) throw Error(planned.blocked.join('; '));
    expect(planned.confirmActions).toEqual(['google-https-forget:app.example.com']);
    return { ...f, specRevision: 1, planId: planned.planRunId, confirmActions: planned.confirmActions };
  };
  return { prior, verifyDns, mutate, bindings, preview };
}

it.each([404, 200, 403])('verifies a retained HTTPS receipt after deletion with HTTP redirect lookup returning %i', async status => {
  const f = retiredHttpsFixture();
  const plan = await f.preview();
  const provider = globalThis.fetch;
  const redirect = vi.fn(() => Response.json({}, { status }));
  vi.stubGlobal('fetch', async (url: URL, init?: RequestInit) =>
    /\/projects\/demo-project\/global\/forwardingRules\/[^/]+-http$/.test(String(url)) ? redirect() : provider(url, init));
  const applied = await applyInfrastructureEngine(plan.ctx, plan);
  expect(applied).toMatchObject({ kind: 'executed', result: { success: status === 404 } });
  expect(redirect).toHaveBeenCalledOnce();
  expect(f.verifyDns).toHaveBeenCalledTimes(status === 404 ? 1 : 0);
  expect(f.bindings()).toEqual(status === 404 ? { kind: 'opentofu' } : { kind: 'opentofu', httpsFrontend: f.prior });
  expect(f.mutate).not.toHaveBeenCalled();
});

it('blocks a saved HTTPS plan missing the cleanup project before deleting either forwarding rule', async () => {
  const { preview, prior, bindings, mutate } = retiredHttpsFixture();
  const plan = await preview();
  const { ctx, project, environment } = plan;
  const current = new ConvergeExecutor().loadPlan(plan.planId);
  if ('error' in current) throw Error(current.error);
  const cleanup = current.document.actions.find(action => action.id === 'google-https-forget:app.example.com');
  if (!cleanup) throw Error('Missing frontend cleanup');
  // The old planner saved both deletion groups and a final check with no target project.
  const removals = [['google-https', 'https'], ['google-http-redirect', 'http_redirect']].map(([key, suffix]) => ({
    id: key + ':' + prior.hostname, type: 'destroy', resource: cleanup.resource, requiresConfirm: true, verified: true,
    reason: 'Delete the forwarding rule.', metadata: { engineSegment: { id: 'saved', engine: 'opentofu',
      planDigest: 'a'.repeat(64), configurationDigest: 'b'.repeat(64), engineVersion: '1.13.9', providerVersions: { google: '8.9.0' },
      addresses: ['google_compute_global_forwarding_rule.' + suffix] } },
  }));
  const dependsOn = removals.map(action => action.id);
  const confirmActions = [cleanup.id, ...dependsOn];
  const old = ctx.repos.runs.create({ projectId: project.id, environmentId: environment.id, type: 'plan', plan: {
    ...current.document, reviewConfirmActions: confirmActions,
    actions: [{ ...cleanup, dependsOn, metadata: { operation: 'gcpHttpsForget' } }, ...removals],
  } });
  ctx.repos.runs.updateStatus(old.id, 'succeeded');
  expect(await applyInfrastructureEngine(ctx, { ...plan, planId: old.id, confirmActions }))
    .toMatchObject({ kind: 'blocked', reason: expect.stringMatching(/hv_plan.*verify the Google project/) });
  expect(bindings()).toMatchObject({ httpsFrontend: prior });
  expect(await applyInfrastructureEngine(ctx, await preview())).toMatchObject({ kind: 'executed', result: { success: true } });
  expect(mutate).not.toHaveBeenCalled();
});

it('verifies the original DNS zone before releasing an address from a fresh checkout', async () => {
  const f = fixture();
  const hostname = 'app.example.com', proof = '_acme-challenge_xyz.' + hostname;
  const prior = { hostname, service: 'web', proofName: proof, zone: { provider: 'cloudflare' as const, zoneId: 'zone', zoneName: 'example.com', scope: { accountId: 'account' } } };
  const held = new Map<string, string[]>([[proof, ['proof.authorize.certificatemanager.goog']], [hostname, ['192.0.2.1']]]);
  vi.spyOn(dnsConnections, 'resolveDnsConnection').mockResolvedValue({ observer: {
    observeZone: async () => ({ status: 'present', value: { visibility: 'public' } }),
    observeRecordSets: async (host: string, type: string) => {
      const values = (host === proof && type === 'CNAME' || host === hostname && type === 'A') && held.get(host);
      return values ? { status: 'present', value: [{ values }] } : { status: 'absent' };
    },
  } } as unknown as Awaited<ReturnType<typeof dnsConnections.resolveDnsConnection>>);
  const ctx = { environment: f.environment, gcpProjectId: 'demo-project', adapter: { engineAccessToken: async () => 'test-token' } } as unknown as EngineContext;
  vi.stubGlobal('fetch', vi.fn(async (url: URL) => url.pathname.includes('/addresses/') ? Response.json({ address: '192.0.2.1' }) : new Response(null, { status: 404 })));
  const release = () => frontend.verifyFrontendRelease(f.ctx, { ...f, environmentName: 'staging', specRevision: 1 }, ctx, prior, false);
  await expect(release()).rejects.toThrow(/certificate verification record/);
  held.delete(proof);
  await expect(release()).rejects.toThrow(/public DNS record still sends traffic/);
  held.delete(hostname);
  await expect(release()).resolves.toBeUndefined();
  const external = 'client.studio.example.com';
  const externalRelease = () => frontend.verifyFrontendRelease(f.ctx, { ...f, environmentName: 'staging', specRevision: 1 }, ctx,
    { ...prior, externalHostnames: [external] }, false);
  // Unknown public DNS and an external A record still on this address must both prevent release.
  await expect(externalRelease()).rejects.toThrow(/client.studio.example.com/);
  let live = true;
  vi.stubGlobal('fetch', async (url: URL) => {
    if (url.pathname.includes('/addresses/')) return Response.json({ address: '192.0.2.1' });
    if (url.hostname === 'dns.google') return Response.json({ Status: 0, TC: false, AD: false, CD: false,
      Question: [{ name: external, type: 1 }], Answer: live ? [{ name: external, type: 1, data: '192.0.2.1' }] : [] });
    return new Response(null, { status: 404 });
  });
  await expect(externalRelease()).rejects.toThrow(/client.studio.example.com/);
  live = false;
  await expect(externalRelease()).resolves.toBeUndefined();
});

function registrarFixture() {
  const f = fixture();
  const accountId = 'a'.repeat(32);
  const name = 'example.com';
  const env = f.spec.environments.staging!;
  env.domain = name;
  env.dns = { provider: 'cloudflare', zone: { id: 'b'.repeat(32), name, accountId } };
  env.domainRegistration = { provider: 'cloudflare', register: true, years: 1, accountId };
  const connection = f.ctx.repos.connections.create({ provider: 'cloudflare', scope: name,
    credentialsEncrypted: f.ctx.secretStore.encryptObject({ accountId, apiToken: 'cfut_fixture' }) });
  f.ctx.repos.connections.updateStatus(connection.id, 'verified');
  const params = { ...f, specRevision: 1, environmentName: 'staging' };
  const plan = async () => {
    const planned = await planInfrastructureEngine(f.ctx, params);
    if ('blocked' in planned) throw Error(planned.blocked.join(' '));
    return planned;
  };
  const apply = (saved: Awaited<ReturnType<typeof plan>>, confirmActions = saved.confirmActions) =>
    applyInfrastructureEngine(f.ctx, { ...params, planId: saved.planRunId, confirmActions });
  const fixtureFetch = globalThis.fetch;
  function registrarTransport(handle: (operation: 'purchase' | 'status' | 'registration') => Response) {
    const registrations = `/client/v4/accounts/${accountId}/registrar/registrations`;
    vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit) => {
      const url = new URL(input);
      if (url.hostname !== 'api.cloudflare.com') return fixtureFetch(input, init);
      if (url.pathname.endsWith('/domain-check') && init.method === 'POST') return Response.json({
        success: true, result: { domains: [{ name, registrable: true, tier: 'standard',
          pricing: { currency: 'USD', registration_cost: '10', renewal_cost: '11' } }] },
      });
      if (url.pathname === registrations && init.method === 'POST') return handle('purchase');
      if (url.pathname === `${registrations}/${name}/registration-status` && init.method === 'GET') return handle('status');
      if (url.pathname === `${registrations}/${name}` && init.method === 'GET') return handle('registration');
      throw Error('Unexpected registrar request');
    }));
  }
  return { f, name, accountId, plan, apply, registrarTransport };
}

describe('Google hosting and DNS stage composition', () => {
  it('maps each hostname to its selected service and reports only independently verified HTTPS as serving', async () => {
    const f = fixture({ owned: true, mapping: true, apiMapping: true });
    const env = f.spec.environments.staging!;
    const web = env.services.web!;
    env.services = { web: { ...web, healthCheckPath: '/web-health' }, api: { ...web, healthCheckPath: '/api-health' } };
    env.domainService = 'web';
    env.domains = [{ domain: 'api.example.com', dns: env.dns, service: 'api' }];
    f.prepare.mockResolvedValue({ ready: true, actions: [] });
    f.mapping.status.conditions = [{ type: 'Ready', status: 'True' }, { type: 'CertificateProvisioned', status: 'True' }];
    const original = globalThis.fetch;
    const fetch = vi.fn(async (input: string | Request | URL, init?: RequestInit) => {
      if (String(input) === 'https://app.example.com/web-health') return new Response('ok');
      return original(input, init);
    });
    vi.stubGlobal('fetch', fetch);
    const result = await planInfrastructureEngine(f.ctx, { ...f, specRevision: 1, environmentName: 'staging' });
    if ('blocked' in result) throw Error(result.blocked.join(' '));
    expect(result.customDomains).toEqual([{ name: 'app.example.com', status: 'serving' }, { name: 'api.example.com', status: 'pending' }]);
    const config = f.engine.mock.calls[0]![0].configuration.files['cloudrun.tf.json'];
    expect(config).toMatchObject({ resource: { google_cloud_run_domain_mapping: {
      [domainEngineKey('app.example.com')]: { name: 'app.example.com', spec: [{ route_name: '${google_cloud_run_v2_service.web.name}' }] },
      [domainEngineKey('api.example.com', true)]: { name: 'api.example.com', spec: [{ route_name: '${google_cloud_run_v2_service.api.name}' }] },
    } } });
    expect(result.actions.find(action => action.id === 'domain-ready:app.example.com')).toMatchObject({
      type: 'noop', metadata: { serviceName: 'native-web-staging', healthPath: '/web-health' },
    });
    expect(result.actions.find(action => action.id === 'domain-ready:api.example.com')).toMatchObject({
      type: 'update', metadata: { serviceName: 'native-api-staging', healthPath: '/api-health' },
    });
  });

  it('batches multiple mapped GCP hostnames into one reviewed DNS plan', async () => {
    const f = fixture({ owned: true, mapping: true, apiMapping: true });
    const env = f.spec.environments.staging!;
    env.services.api = { ...env.services.web! };
    env.domainService = 'web';
    env.domains = [{ domain: 'api.example.com', dns: env.dns, service: 'api' }, { domain: 'later.example.com', dns: env.dns }];
    const result = await planInfrastructureEngine(f.ctx, { ...f, specRevision: 1, environmentName: 'staging' });
    if ('blocked' in result) throw Error(result.blocked.join(' '));
    expect(result.customDomains).toEqual([
      { name: 'app.example.com', status: 'pending' },
      { name: 'api.example.com', status: 'pending' },
      { name: 'later.example.com', status: 'pending' },
    ]);
    const loaded = new ConvergeExecutor().loadPlan(result.planRunId);
    if ('error' in loaded) throw Error(loaded.error);
    const entries = dnsPlanEntries(loaded.document.dns);
    expect(entries.map(entry => entry.descriptor.domain)).toEqual(['app.example.com', 'api.example.com']);
    expect(loaded.document.actions.map(action => action.resource.name)).toEqual(['app.example.com', 'api.example.com']);
    for (const entry of entries) {
      expect(await verifyGcpDnsSource(f.ctx, f.project, f.spec, entry.source!)).toEqual({ ready: true });
    }
  });

  it('batches multiple retired GCP hostnames into one DNS removal plan', async () => {
    const f = fixture({ owned: true, mapping: true, apiMapping: true, remove: true });
    const identity = { provider: 'aws' as const, zoneId: 'Z123456', zoneName: 'example.com', scope: { accountId: '123456789012' } };
    const apiOwner = dns.gcpDomainDnsOwner(f.environment, 'api.example.com');
    f.ctx.repos.environments.updatePlatformBindings(f.environment.id, {
      engine: { kind: 'opentofu', domains: ['app.example.com', 'api.example.com'] },
      [`dnsEngine_${apiOwner}`]: { version: 1, zone: identity, domain: 'api.example.com', ownedOwners: [apiOwner],
        recordsEncrypted: f.ctx.secretStore.encryptObject([]), ownersEncrypted: f.ctx.secretStore.encryptObject({}),
        configurationEncrypted: f.ctx.secretStore.encryptObject({}), zoneFingerprint: 'observed-zone' },
    });
    const result = await planInfrastructureEngine(f.ctx, { ...f, specRevision: 1, environmentName: 'staging' });
    if ('blocked' in result) throw Error(result.blocked.join(' '));
    const loaded = new ConvergeExecutor().loadPlan(result.planRunId);
    if ('error' in loaded) throw Error(loaded.error);
    const entries = dnsPlanEntries(loaded.document.dns);
    expect(entries.map(entry => entry.descriptor.domain)).toEqual(['api.example.com', 'app.example.com']);
    expect(entries.every(entry => entry.source?.remove === true)).toBe(true);
    expect(f.engine).not.toHaveBeenCalled();
  });

  it('rechecks the DNS stage for an alias against its selected service', async () => {
    const f = fixture({ owned: true, mapping: true });
    const env = f.spec.environments.staging!;
    env.services.api = { ...env.services.web! };
    env.domain = 'api.example.com';
    env.domainService = 'api';
    env.domains = [{ domain: 'app.example.com', dns: env.dns, service: 'web' }];
    // This hostname predates the second service and keeps its legacy native address.
    f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { engine: { kind: 'opentofu', domains: ['app.example.com'] } });
    const result = await planInfrastructureEngine(f.ctx, { ...f, specRevision: 1, environmentName: 'staging' });
    if ('blocked' in result) throw Error(result.blocked.join(' '));
    expect(result.customDomains).toEqual([{ name: 'api.example.com', status: 'pending' }, { name: 'app.example.com', status: 'pending' }]);
    const plan = new ConvergeExecutor().loadPlan(result.planRunId);
    if ('error' in plan) throw Error(plan.error);
    const source = dnsPlanEntries(plan.document.dns)[0]!.source!;
    expect(source).toMatchObject({ serviceName: 'native-web-staging', domain: 'app.example.com' });
    expect(await verifyGcpDnsSource(f.ctx, f.project, f.spec, source)).toEqual({ ready: true });
    env.domains[0]!.service = 'api';
    expect(await verifyGcpDnsSource(f.ctx, f.project, f.spec, source)).toMatchObject({ ready: false });
  });

  it('retires an owned mapping independently of the surviving hostname’s service and keeps their shared ownership proof', async () => {
    const f = fixture({ owned: true, mapping: true, remove: true });
    const env = f.spec.environments.staging!;
    env.services.api = { ...env.services.web! };
    env.domain = 'api.example.com';
    env.domainService = 'api';
    env.dns = { provider: 'aws', zone: { id: 'Z123456', name: 'example.com', accountId: '123456789012' } };
    const result = await planInfrastructureEngine(f.ctx, { ...f, specRevision: 1, environmentName: 'staging' });
    if ('blocked' in result) throw Error(result.blocked.join(' '));
    expect(f.prepare).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      domain: 'app.example.com', remove: true, owner: 'gcp-domain', retainExistingTypes: ['TXT'],
    }));
    const saved = new ConvergeExecutor().loadPlan(result.planRunId);
    if ('error' in saved) throw Error(saved.error);
    expect(await verifyGcpDnsSource(f.ctx, f.project, f.spec, dnsPlanEntries(saved.document.dns)[0]!.source!)).toEqual({ ready: true });
    expect(f.engine).not.toHaveBeenCalled();
  });

  it('rechecks the selected service binding before issuing a saved readiness receipt', async () => {
    const f = fixture({ owned: true, mapping: true });
    const params = { ...f, specRevision: 1, environmentName: 'staging' };
    f.prepare.mockResolvedValue({ ready: true, actions: [] });
    f.engine.mockResolvedValue({ ok: true, segment: { id: 'empty', engine: 'opentofu', planDigest: 'empty', configurationDigest: 'empty', engineVersion: '1.13.9', providerVersions: {} },
      segmentId: 'empty', planFile: '/unused', actions: [], blockers: [], unmanagedDeletes: [] });
    const plan = await planInfrastructureEngine(f.ctx, params);
    if ('blocked' in plan) throw Error(plan.blocked.join(' '));
    f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { services: { web: { serviceId: 'other-native-service' } } });
    f.mapping.status.conditions = [{ type: 'Ready', status: 'True' }, { type: 'CertificateProvisioned', status: 'True' }];
    const original = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: string | Request | URL, init?: RequestInit) =>
      String(input) === 'https://app.example.com/' ? new Response('ready') : original(input, init)));
    const applied = await applyInfrastructureEngine(f.ctx, { ...params, planId: plan.planRunId, confirmActions: [] });
    expect(applied).toMatchObject({ kind: 'executed', result: { receipts: expect.arrayContaining([
      expect.objectContaining({ actionId: 'domain-ready:app.example.com', status: 'blocked' }),
    ]) } });
  });

  it('keeps traffic DNS when a retired mapping has changed its native service', async () => {
    const f = fixture({ owned: true, mapping: true, remove: true });
    f.mapping.spec.routeName = 'different-native-service';
    const result = await planInfrastructureEngine(f.ctx, { ...f, specRevision: 1, environmentName: 'staging' });
    expect(result).toHaveProperty('blocked');
    expect(f.prepare).not.toHaveBeenCalled();
  });

  // Cloudflare's Create Registration examples distinguish immediate 4xx error envelopes
  // (success: false, result: null) from a workflow. A later status 404 proves neither.
  // https://developers.cloudflare.com/api/resources/registrar/subresources/registrations/methods/create/
  it.each([
    ['rejected contact', 400, true], ['rejected payment', 402, true],
    ['lost response', 0, false], ['server error', 503, false], ['workflow conflict', 409, false],
    ['malformed HTTP error', 400, false],
  ] as const)('requires the right recovery after a registrar purchase: %s', async (scenario, status, rejected) => {
    const { f, plan, apply, registrarTransport } = registrarFixture();
    let purchases = 0;
    let polls = 0;
    const providerError = { success: false, result: null, errors: [{ code: 10000, message: 'private provider detail' }], messages: [] };
    registrarTransport(operation => {
      if (operation === 'purchase') {
        purchases++;
        if (status === 0) throw Error('network interruption');
        if (purchases > 1) return Response.json({ success: true, result: { state: 'succeeded', completed: true,
          created_at: '2026-01-02T03:04:05Z', updated_at: '2026-01-02T03:04:06Z' } }, { status: 201 });
        return Response.json(scenario === 'malformed HTTP error' ? {message: 'unknown'} : providerError, {status});
      }
      if (operation === 'status') {
        polls++;
        return Response.json(providerError, {status: 404});
      }
      throw Error('Unexpected request in registrar fixture');
    });
    const first = await plan();
    const firstResult = await apply(first);
    expect(JSON.stringify(firstResult)).not.toContain('private provider detail');
    expect(firstResult).toMatchObject({ kind: 'executed', result: { receipts: [
      expect.objectContaining({ status: rejected ? 'failed' : 'pending' }),
    ] } });
    const fresh = await plan();
    expect(fresh.actions[0]?.type).toBe(rejected ? 'create' : 'update');
    if (rejected) {
      await apply(first);
      expect(purchases).toBe(1);
      await apply(fresh, []);
      expect(purchases).toBe(1);
    }
    const retried = await apply(fresh);
    if (!rejected) {
      expect(retried).toMatchObject({ kind: 'executed', result: { receipts: [
        expect.objectContaining({ status: 'pending' }),
      ] } });
      const next = await plan();
      expect(next.actions[0]?.type).toBe('update');
      await apply(next);
    }
    expect([purchases, polls]).toEqual(rejected ? [2, 0] : [1, 2]);
    expect(f.prepare).not.toHaveBeenCalled();
  });

  // Reconstructed from Cloudflare's Get Registration Status and Get Registration contracts.
  // https://developers.cloudflare.com/api/resources/registrar/subresources/registration_status/methods/get/
  // https://developers.cloudflare.com/api/resources/registrar/subresources/registrations/methods/get/
  // The status URL is scoped to the domain across attempts. Only the registration
  // resource independently confirms that the account currently owns the active domain.
  it.each(['lost acknowledgement', 'distinct workflow', 'same timestamp', 'replayed purchase failure'] as const)(
    'keeps a previous terminal failure from authorizing a third purchase (%s)', async scenario => {
      const { f, name, accountId, plan, apply, registrarTransport } = registrarFixture();
      const firstCreated = '2026-01-02T03:04:05.000100Z';
      const secondCreated = scenario === 'same timestamp' || scenario === 'replayed purchase failure' ? firstCreated : '2026-01-02T03:04:05.000101Z';
      const expiresAt = new Date(Date.now() + 365 * 86_400_000).toISOString();
      const status = (state: string, created_at: string) => ({ state,
        completed: ['failed', 'succeeded'].includes(state), created_at, updated_at: created_at,
        links: { self: `/accounts/${accountId}/registrar/registrations/${name}/registration-status` } });
      let latest = status('failed', firstCreated);
      let purchases = 0;
      let registeredDomain = 'other.example';
      registrarTransport(operation => {
        const result = (value: unknown) => Response.json({ success: true, result: value });
        if (operation === 'purchase') {
          purchases++;
          if (purchases === 1 || scenario === 'replayed purchase failure') return result(status('failed', firstCreated));
          if (scenario === 'lost acknowledgement') throw Error('Lost acknowledgement');
          return result(status('in_progress', secondCreated));
        }
        if (operation === 'status') return result(latest);
        return result({ domain_name: registeredDomain, status: 'active', created_at: secondCreated, expires_at: expiresAt });
      });
      await apply(await plan());
      const second = await plan();
      expect(second.actions[0]?.type).toBe('create');
      await apply(second);
      const poll = await plan();
      expect(poll.actions[0]?.type).toBe('update');
      expect(await apply(poll)).toMatchObject({ kind: 'executed', result: { receipts: [{ status: 'pending' }] } });
      expect((await plan()).actions[0]?.type).toBe('update');
      if (scenario === 'distinct workflow') {
        latest = status('failed', secondCreated);
        await apply(await plan());
        expect((await plan()).actions[0]).toMatchObject({ type: 'create', requiresConfirm: true });
      } else {
        latest = status('succeeded', secondCreated);
        await apply(await plan());
        expect((await plan()).actions[0]?.type).toBe('update');
        registeredDomain = name;
        await apply(await plan());
        await plan();
        expect(f.prepare).toHaveBeenCalledOnce();
      }
      expect(purchases).toBe(2);
    });

  it.each(['inconsistent status', 'legacy inconsistent receipt', 'legacy uncorrelated failure'] as const)(
    'can recover an active registration after %s', async scenario => {
      const { f, accountId, name, plan, apply, registrarTransport } = registrarFixture();
      const created_at = '2026-01-02T03:04:05Z';
      const response = { completed: true, state: 'succeeded', links: { self: '/status' }, created_at, updated_at: created_at };
      const legacy = scenario !== 'inconsistent status';
      if (legacy) {
        f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { domainRegistrations: {
          [name]: { provider: 'cloudflare', accountId, state: scenario === 'legacy uncorrelated failure' ? 'failed' : 'unknown', completed: true },
        } });
      }
      let latest = { ...response, state: 'unknown' };
      let purchases = 0;
      registrarTransport(operation => {
        const result = (value: unknown) => Response.json({ success: true, result: value });
        if (operation === 'purchase') {
          purchases++;
          return result({ ...response, state: 'pending', completed: false });
        }
        if (operation === 'status') return result(latest);
        return result({ domain_name: name, status: 'active', created_at, expires_at: new Date(Date.now() + 365 * 86_400_000).toISOString() });
      });
      if (!legacy) await apply(await plan());
      const poll = await plan();
      expect(poll.actions[0]?.type).toBe('update');
      expect(await apply(poll)).toMatchObject({ kind: 'executed', result: { receipts: [{ status: 'pending' }] } });
      latest = response;
      await apply(await plan());
      await plan();
      expect(f.prepare).toHaveBeenCalledOnce();
      expect(purchases).toBe(legacy ? 0 : 1);
    });

  it('stages a reviewed Cloudflare purchase before DNS or hosting work', async () => {
    const { f, name } = registrarFixture();
    vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'checkRegistrarDomains').mockResolvedValue([{ name, registrable: true,
      tier: 'standard', pricing: { currency: 'USD', registration_cost: '10.00', renewal_cost: '11.00' } }]);
    const purchase = vi.spyOn(cloudflarePlugin.CloudflareAdapter.prototype, 'createRegistrarRegistration').mockResolvedValue({
      state: 'succeeded', completed: true, created_at: '2026-01-02T03:04:05Z', updated_at: '2026-01-02T03:04:06Z', links: { self: '/status' } });
    const params = { ...f, specRevision: 1, environmentName: 'staging' };
    const plan = await planInfrastructureEngine(f.ctx, params);
    if ('blocked' in plan) throw Error(plan.blocked.join(' '));
    expect(plan.customDomains).toBeUndefined();
    expect(plan.customDomain).toBeUndefined();
    expect(plan.actions.map(action => action.id)).toEqual(['domain:example.com:register']);
    expect(plan.confirmActions).toEqual(['domain:example.com:register']);
    const apply = (confirmActions: string[]) => applyInfrastructureEngine(f.ctx, { ...params, planId: plan.planRunId, confirmActions });
    await apply([]);
    expect(purchase).not.toHaveBeenCalled();
    await apply(plan.confirmActions);
    expect(purchase).toHaveBeenCalledOnce();
    expect(f.prepare).not.toHaveBeenCalled();
    expect(f.engine).not.toHaveBeenCalled();
    const next = await planInfrastructureEngine(f.ctx, params);
    expect(next).not.toHaveProperty('blocked');
    expect(f.prepare).toHaveBeenCalledOnce();
    expect(purchase).toHaveBeenCalledOnce();
  });
  it('finishes cancellation explicitly when the mapping never reached the provider', async () => {
    const f = fixture({ owned: true, mapping: false, remove: true });
    f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { dnsEngine: undefined,
      engine: { kind: 'opentofu', domains: ['app.example.com'], domainClaims: { 'app.example.com': {
        zone: { provider: 'aws', zoneId: 'Z123456', zoneName: 'example.com', scope: { accountId: '123456789012' } },
      } } } });
    vi.spyOn(absence, 'verifyDnsTrafficAbsent').mockResolvedValue({ ready: true, zoneFingerprint: 'exact-zone', connectionId: 'saved-dns' });
    f.engine.mockResolvedValue({ ok: true, segment: { id: 'empty', engine: 'opentofu', planDigest: 'empty', configurationDigest: 'empty', engineVersion: '1.13.9', providerVersions: {} },
      segmentId: 'empty', planFile: '/unused', actions: [], blockers: [], unmanagedDeletes: [] });
    const result = await planInfrastructureEngine(f.ctx, { ...f, specRevision: 1, environmentName: 'staging' });
    expect(result).not.toHaveProperty('blocked');
    if ('blocked' in result) throw Error(result.blocked.join(' '));
    expect(result.actions).toEqual([expect.objectContaining({ type: 'update', metadata: expect.objectContaining({ operation: 'gcpDomainForget', domain: 'app.example.com' }) })]);
    const apply = vi.spyOn(OpenTofuEngine.prototype, 'apply');
    expect(await applyInfrastructureEngine(f.ctx, { project: f.project, spec: f.spec, specRevision: 1, planId: result.planRunId, confirmActions: [] })).toMatchObject({ kind: 'executed', result: { success: true } });
    expect(apply).not.toHaveBeenCalled();
    expect(f.ctx.repos.environments.findById(f.environment.id)?.platformBindings.engine).toMatchObject({ domains: [], domainClaims: {} });
  });
  it('blocks traffic DNS for an unowned same-service mapping', async () => {
    const f = fixture({ owned: true, mapping: true }); f.inspect.mockResolvedValue({ ok: true, present: false });
    const result = await planInfrastructureEngine(f.ctx, { ...f, specRevision: 1, environmentName: 'staging' });
    expect(result).toHaveProperty('blocked'); expect(f.prepare).not.toHaveBeenCalled();
  });
  it('can cancel an attempted mapping before DNS starts after fresh traffic absence', async () => {
    const f = fixture({ owned: true, mapping: true, remove: true });
    const zone = { provider: 'aws' as const, zoneId: 'Z123456', zoneName: 'example.com', scope: { accountId: '123456789012' } };
    f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { dnsEngine: undefined,
      engine: { kind: 'opentofu', domains: ['app.example.com'], domainClaims: { 'app.example.com': { zone } } } });
    const verify = vi.spyOn(absence, 'verifyDnsTrafficAbsent').mockResolvedValue({ ready: true, zoneFingerprint: 'exact-zone', connectionId: 'saved-dns' });
    const result = await planInfrastructureEngine(f.ctx, { ...f, specRevision: 1, environmentName: 'staging' });
    expect(result).not.toHaveProperty('blocked'); expect(verify).toHaveBeenCalledWith(expect.objectContaining({ domain: 'app.example.com', zone }));
    expect(f.prepare).not.toHaveBeenCalled(); expect(f.engine).toHaveBeenCalledOnce();
    if ('blocked' in result) throw Error(result.blocked.join(' '));
    expect(new ConvergeExecutor().loadPlan(result.planRunId)).toMatchObject({ document: { engine: {
      cancelledDomainProofs: { 'app.example.com': { zoneFingerprint: 'exact-zone', connectionId: 'saved-dns' } },
    } } });
  });
  it('preserves a cancelled mapping when native or public DNS absence is unknown', async () => {
    const f = fixture({ owned: true, mapping: true, remove: true });
    f.ctx.repos.environments.updatePlatformBindings(f.environment.id, { dnsEngine: undefined,
      engine: { kind: 'opentofu', domains: ['app.example.com'], domainClaims: { 'app.example.com': {
        zone: { provider: 'aws', zoneId: 'Z123456', zoneName: 'example.com', scope: { accountId: '123456789012' } },
      } } } });
    vi.spyOn(absence, 'verifyDnsTrafficAbsent').mockResolvedValue({ ready: false, reason: 'Public DNS is unknown.' });
    expect(await planInfrastructureEngine(f.ctx, { ...f, specRevision: 1, environmentName: 'staging' })).toEqual({ blocked: ['Public DNS is unknown.'] });
    expect(f.engine).not.toHaveBeenCalled();
  });
  it('persists ownership TXT as a DNS engine plan before planning a mapping', async () => {
    const f = fixture();
    const result = await planInfrastructureEngine(f.ctx, { ...f, specRevision: 1, environmentName: 'staging' });
    expect(result).not.toHaveProperty('blocked');
    if ('blocked' in result) throw Error(result.blocked.join('; '));
    expect(new ConvergeExecutor().loadPlan(result.planRunId)).toMatchObject({ document: { scope: 'dns-engine' } });
    expect(f.prepare).toHaveBeenCalledWith(expect.objectContaining({ owner: 'gcp-domain', records: [expect.objectContaining({ name: 'example.com', type: 'TXT' })] }));
    expect(f.engine).not.toHaveBeenCalled();
    expect(f.requests.filter(request => request.method !== 'GET').map(request => request.url)).toEqual(['https://www.googleapis.com/siteVerification/v1/token']);
  });

  it('plans the native hosting claim after ownership without publishing speculative traffic DNS', async () => {
    const f = fixture({ owned: true });
    const result = await planInfrastructureEngine(f.ctx, { ...f, specRevision: 1, environmentName: 'staging' });
    expect(result).not.toHaveProperty('blocked');
    if ('blocked' in result) throw Error(result.blocked.join('; '));
    expect(new ConvergeExecutor().loadPlan(result.planRunId)).toMatchObject({ document: { scope: 'infrastructure-engine' } });
    expect(f.engine).toHaveBeenCalledOnce();
    expect(f.prepare).not.toHaveBeenCalled();
    expect(Object.keys(f.engine.mock.calls[0]![0].configuration.resources).some(address => address.startsWith('google_cloud_run_domain_mapping.'))).toBe(true);
  });

  it('plans fresh mapping records in a separate DNS stage while retaining prior ownership TXT', async () => {
    const f = fixture({ owned: true, mapping: true });
    const result = await planInfrastructureEngine(f.ctx, { ...f, specRevision: 1, environmentName: 'staging' });
    expect(result).not.toHaveProperty('blocked');
    expect(f.prepare).toHaveBeenCalledWith(expect.objectContaining({ retainExistingTypes: ['TXT'], records: [expect.objectContaining({
      name: 'app.example.com', type: 'CNAME', values: ['provider-returned.example.net'],
    })] }));
    expect(f.engine).not.toHaveBeenCalled();
  });

  it('plans owned DNS removal before releasing the native hosting claim', async () => {
    const f = fixture({ owned: true, mapping: true, remove: true });
    const result = await planInfrastructureEngine(f.ctx, { ...f, specRevision: 1, environmentName: 'staging' });
    expect(result).not.toHaveProperty('blocked');
    expect(f.prepare).toHaveBeenCalledWith(expect.objectContaining({ remove: true, owner: 'gcp-domain', records: [] }));
    expect(f.engine).not.toHaveBeenCalled();
  });

  it('rejects a replaced mapping before applying its previously reviewed DNS source', async () => {
    const f = fixture({ owned: true, mapping: true });
    const result = await planInfrastructureEngine(f.ctx, { ...f, specRevision: 1, environmentName: 'staging' });
    if ('blocked' in result) throw Error(result.blocked.join('; '));
    const plan = new ConvergeExecutor().loadPlan(result.planRunId);
    if ('error' in plan) throw Error(plan.error);
    const source = dnsPlanEntries(plan.document.dns)[0]!.source!;
    expect(await verifyGcpDnsSource(f.ctx, f.project, f.spec, source)).toEqual({ ready: true });
    f.mapping.metadata.uid = 'replacement-mapping-uid';
    expect(await verifyGcpDnsSource(f.ctx, f.project, f.spec, source)).toMatchObject({ ready: false });
  });
});
