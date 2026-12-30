import { googleFrontendName } from '../../adapters/providers/gcp/tofu/gcp-https-load-balancer.js';
import { observeGoogleHttps } from '../google-https-route.js';
import type { EngineContext } from '../infrastructure-engine.js';
import type { OpenTofuEngine } from '../../adapters/engine/opentofu/engine.js';
import { expect, it, vi } from 'vitest';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { buildEngineInput } from '../infrastructure-engine.js';
import { buildCloudRunConfiguration } from '../../adapters/providers/gcp/tofu/gcp-engine.backend.js';
import { gcpCostReview } from '../environment-costs.js';
import { googleRoutingBudgetProblem } from '../../domain/spec/google-routing.js';
import { environmentHttpsRoutes } from '../../domain/services/infrastructure-engine-selection.js';
import { cloudflareConnectionRequirementsForEnvironment, cloudflareUsageReasonsForEnvironment } from '../../domain/plan/cloudflare-plugin.contract.js';

const hostname = 'app.example.com';
function spec(budget?: number) {
  return projectSpecSchema.safeParse({ version: 1, project: 'sample', googleRoutingBudgetUsd: budget, environments: { staging: { hosting: { provider: 'cloudrun', region: 'us-central1' },
    services: { web: {} }, ...(budget !== undefined && { googleHttpsLoadBalancer: { hostname, service: 'web', dns: { provider: 'cloudflare', zone: { id: 'zone', accountId: 'account', name: 'example.com' } } } }) } } });
}
it('honors a configured routing budget when opting into a Google frontend', () => {
  const selected = spec(30);
  if (!selected.success) throw new Error('invalid frontend fixture');
  delete selected.data.googleRoutingBudgetUsd;
  expect(projectSpecSchema.safeParse(selected.data).success).toBe(true);
  expect(spec(18.40).success).toBe(false);
  expect(spec(18.60).success).toBe(true);
  expect(googleRoutingBudgetProblem({ ...selected.data, googleRoutingBudgetUsd: 20 }, ['retiring'])).toContain('$37.20');
  expect(googleRoutingBudgetProblem({ ...selected.data, googleRoutingBudgetUsd: 20 }, ['staging'])).toBeUndefined();
  const result = spec(5);
  expect(result.success).toBe(false);
  if (!result.success) expect(result.error.issues.map(issue => issue.message).join(' ')).toContain('$18.25');
});
it('allows a pending native hostname and a replacement load balancer for the same service and DNS zone', () => {
  const existing = spec(30);
  expect(existing.success).toBe(true);
  if (!existing.success) return;
  const env = existing.data.environments.staging!;
  const route = env.googleHttpsLoadBalancer!;
  env.domains = [{ domain: hostname, service: route.service, dns: route.dns }];
  expect(projectSpecSchema.safeParse(existing.data).success).toBe(true);
  env.domains[0]!.service = 'unrelated';
  expect(projectSpecSchema.safeParse(existing.data).success).toBe(false);
});

it('generates a billable approved HTTPS frontend only when explicitly selected and prices it in the shared plan review', () => {
  for (const budget of [undefined, 30]) {
    const result = spec(budget);
    expect(result.success).toBe(true);
    if (!result.success) return;
    const context = { resourceNameFor: (name: string) => name, gcpProjectId: 'demo-project', region: 'us-central1', runtimeServiceAccountEmail: 'app@demo-project.iam.gserviceaccount.com' };
    const input = buildEngineInput(result.data, 'staging', context);
    const desired = result.data.environments.staging!.googleHttpsLoadBalancer;
    const config = buildCloudRunConfiguration({ ...input, environmentId: 'ENV1',
      ...(desired && { httpsLoadBalancer: { hostname: desired.hostname, service: desired.service, phase: 'serve' as const } }) });
    const frontend = Object.entries(config.resources).filter(([address]) => address === 'google_compute_global_forwarding_rule.https');
    expect(frontend).toHaveLength(budget === undefined ? 0 : 1);
    if (budget === undefined) continue;
    expect(frontend[0]![1]).toMatchObject({ billable: true, requiresConfirm: true, name: hostname });
    expect(gcpCostReview(result.data.environments.staging!).items).toContainEqual(expect.objectContaining({ fixedMonthlyUsd: 18.25 }));
    expect(Object.keys(config.resources).some(address => address.startsWith('google_cloud_run_domain_mapping.'))).toBe(false);
  }
});

it('prepares only a DNS authorization for a private web service and refuses serving phases', () => {
  const selected = spec(30);
  if (!selected.success) throw new Error('invalid frontend fixture');
  const env = selected.data.environments.staging;
  if (!env?.services.web || !env.googleHttpsLoadBalancer) throw new Error('missing frontend');
  env.services.web.public = false;
  const parsed = projectSpecSchema.parse(selected.data);
  const input = buildEngineInput(parsed, 'staging', { resourceNameFor: name => name, gcpProjectId: 'demo-project',
    region: 'us-central1', runtimeServiceAccountEmail: 'app@demo-project.iam.gserviceaccount.com' });
  const render = (phase: 'authorize' | 'certificate' | 'serve') => buildCloudRunConfiguration({ ...input,
    environmentId: 'ENV1', httpsLoadBalancer: { hostname, service: 'web', phase, redirectHttp: true } });
  const config = render('authorize');
  expect(Object.keys(config.resources).filter(key => key.endsWith('.https') || key.endsWith('.http_redirect')))
    .toEqual(['google_certificate_manager_dns_authorization.https']);
  expect(JSON.stringify(config.files)).not.toContain('allUsers');
  expect(() => render('certificate')).toThrow();
  expect(() => render('serve')).toThrow();
  expect(environmentHttpsRoutes(env)).toEqual([]);
  expect(cloudflareUsageReasonsForEnvironment(env)).toEqual([]);
  expect(cloudflareConnectionRequirementsForEnvironment(env)).toEqual([]);
  expect(gcpCostReview(env).items).not.toContainEqual(expect.objectContaining({ fixedMonthlyUsd: 18.25 }));
  env.domainRedirects = [{ from: 'other.example.com', to: hostname, statusCode: 301 }];
  expect(projectSpecSchema.safeParse(selected.data).success).toBe(false);
  delete env.domainRedirects;
  env.domains = [{ domain: hostname, service: 'web', dns: env.googleHttpsLoadBalancer.dns }];
  expect(projectSpecSchema.safeParse(selected.data).success).toBe(false);
});

it('uses the HTTPS address for an optional HTTP redirect only when opening the listener', () => {
  for (const phase of ['authorize', 'certificate', 'serve'] as const) {
    const config = buildCloudRunConfiguration({ projectId: 'demo-project', region: 'us-central1', environmentId: 'ENV1',
      httpsLoadBalancer: { hostname, service: 'web', phase, redirectHttp: true },
      services: [{ logicalName: 'web', resourceName: 'web', workload: 'web', public: true, runtimeServiceAccountEmail: 'runtime@demo-project.iam.gserviceaccount.com', initialImage: 'gcr.io/demo-project/initial@sha256:' + 'a'.repeat(64) }] });
    const file = config.files['https-load-balancer.tf.json'];
    if (phase !== 'serve') {
      expect(config.resources).not.toHaveProperty(['google_compute_global_forwarding_rule.http_redirect']);
      continue;
    }
    expect(file).toMatchObject({ resource: {
      google_compute_url_map: { http_redirect: { default_url_redirect: [{ https_redirect: true, strip_query: false, redirect_response_code: 'PERMANENT_REDIRECT' }] } },
      google_compute_target_http_proxy: { http_redirect: { url_map: '${google_compute_url_map.http_redirect.id}' } },
      google_compute_global_forwarding_rule: { http_redirect: { port_range: '80', ip_address: '${google_compute_global_address.https.address}' } },
    } });
  }
});

it('reads the owned DNS authorization before issuing traffic and verifies the managed frontend all the way to the Cloud Run backend', async () => {
  const selected = spec(30);
  expect(selected.success).toBe(true);
  if (!selected.success) return;
  const desired = selected.data.environments.staging!.googleHttpsLoadBalancer!;
  const project = 'demo-project', projectNumber = '123456789012', short = googleFrontendName('env-id', hostname);
  const prefix = 'projects/' + project + '/locations/global/';
  const authId = prefix + 'dnsAuthorizations/' + short;
  const link = (path: string) => 'https://www.googleapis.com/compute/v1/projects/' + project + '/' + path + '/' + short;
  const cname = { name: '_acme-challenge_a123.' + hostname + '.', type: 'CNAME', data: 'proof.authorize.certificatemanager.goog.' };
  const ctx = { gcpProjectId: project, region: 'us-central1', environment: { id: 'env-id', name: 'staging', platformBindings: { services: { web: { serviceId: 'web-staging' } } } },
    adapter: { engineAccessToken: async () => 'fake-token' }, auth: {}, state: {} } as unknown as EngineContext;
  const state = { values: { root_module: { resources: [
    { mode: 'managed', address: 'google_certificate_manager_dns_authorization.https', values: { id: authId, dns_resource_record: [cname] } },
    { mode: 'managed', address: 'google_compute_global_forwarding_rule.https', values: { id: 'projects/' + project + '/global/forwardingRules/' + short, forwarding_rule_id: '123' } },
  ] } }, format_version: '1.0' };
  const engine = { inspectState: async (input: { project: (value: unknown) => unknown }) => ({ ok: true, present: true, value: input.project(state) }) } as Pick<OpenTofuEngine, 'inspectState'>;
  const fixture = { projectStatus: 200, authorize: false, certificate: false, forward: false, backend: 'web-staging', ipv6: false, redirect: false, redirectHost: hostname, referenceProject: project };
  const read = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    expect(init?.method ?? 'GET').toBe('GET');
    const json = (body: unknown) => Response.json(body);
    if (url.pathname.includes('/dnsAuthorizations/')) return fixture.authorize
      ? json({ name: authId, domain: hostname, type: 'PER_PROJECT_RECORD', dnsResourceRecord: cname }) : new Response(null, { status: 404 });
    if (url.hostname === 'cloudresourcemanager.googleapis.com' && url.pathname === '/v3/projects/' + project) {
      if (fixture.projectStatus !== 200) return new Response(null, { status: fixture.projectStatus });
      return json({ name: 'projects/' + projectNumber, projectId: project, state: 'ACTIVE' });
    }
    if (url.pathname.includes('/certificates/')) return json({ managed: { state: fixture.certificate ? 'ACTIVE' : 'PROVISIONING', domains: [hostname], dnsAuthorizations: [authId.replace('projects/' + project + '/', 'projects/' + fixture.referenceProject + '/')] } });
    if (url.pathname.endsWith('-http')) {
      const redirectLink = (path: string) => link(path) + '-http';
      if (!fixture.redirect) return new Response(null, { status: 404 });
      if (url.pathname.includes('/forwardingRules/')) return json({ id: '456', IPAddress: '192.0.2.1', IPProtocol: 'TCP', portRange: '80', target: redirectLink('global/targetHttpProxies') });
      if (url.pathname.includes('/targetHttpProxies/')) return json({ urlMap: redirectLink('global/urlMaps') });
      if (url.pathname.includes('/urlMaps/')) return json({ defaultUrlRedirect: { hostRedirect: fixture.redirectHost, httpsRedirect: true, redirectResponseCode: 'PERMANENT_REDIRECT' } });
    }
    if (url.pathname.includes('/forwardingRules/')) return !fixture.forward ? new Response(null, { status: 404 }) : json({ id: '123', IPAddress: '192.0.2.1', IPProtocol: 'TCP', portRange: '443-443', target: link('global/targetHttpsProxies') });
    if (url.pathname.includes('/targetHttpsProxies/')) return json({ urlMap: link('global/urlMaps'), certificateMap: '//certificatemanager.googleapis.com/' + prefix + 'certificateMaps/' + short });
    if (url.pathname.includes('/urlMaps/')) return json({ defaultService: link('global/backendServices') });
    if (url.pathname.includes('/backendServices/')) return json({ loadBalancingScheme: 'EXTERNAL_MANAGED', backends: [{ group: link('regions/us-central1/networkEndpointGroups') }] });
    if (url.pathname.includes('/networkEndpointGroups/')) return json({ networkEndpointType: 'SERVERLESS', cloudRun: { service: fixture.backend } });
    if (url.pathname.includes('/certificateMapEntries/')) return json({ hostname, certificates: [prefix + 'certificates/' + short] });
    if (url.hostname === 'dns.google') {
      const type = Number(url.searchParams.get('type'));
      return json({ Status: 0, TC: false, AD: false, CD: false, Question: [{ type, name: hostname }], Answer: type === 1 || fixture.ipv6
        ? [{ type, name: hostname, data: type === 1 ? '192.0.2.1' : '2001:db8::1' }, { type: 46, name: hostname, data: 'RRSIG fixture' }] : [] });
    }
    if (url.hostname === hostname && url.pathname === '/health') return new Response('healthy');
    throw new Error('Unexpected test endpoint ' + url.pathname);
  });
  vi.stubGlobal('fetch', read);
  const probe = vi.fn(async () => true);
  const observe = () => observeGoogleHttps(ctx, desired, '/health', engine, probe);
  try {
    expect(await observe()).toMatchObject({ phase: 'authorize', records: [], publicReady: false });
    fixture.authorize = true;
    expect(await observe()).toMatchObject({ phase: 'certificate', records: [{ type: 'CNAME', purpose: 'verification' }], publicReady: false });
    fixture.certificate = true;
    expect(await observe()).toMatchObject({ phase: 'serve', records: [{ type: 'CNAME' }], publicReady: false });
    fixture.referenceProject = projectNumber;
    expect(await observe()).toMatchObject({ phase: 'serve', records: [{ type: 'CNAME' }], publicReady: false });
    for (const status of [403, 503]) {
      fixture.projectStatus = status;
      await expect(observe()).rejects.toThrow(/Resource Manager.*project number/);
    }
    fixture.projectStatus = 200;
    fixture.referenceProject = '111111111111';
    await expect(observe()).rejects.toThrow(/DNS proof differ/);
    fixture.referenceProject = projectNumber;
    fixture.forward = true;
    probe.mockResolvedValueOnce(false);
    await expect(observe()).rejects.toThrow(/HTTPS health/);
    expect(await observe()).toMatchObject({ publicReady: true, records: [{ type: 'CNAME' }, { type: 'A', name: hostname, values: ['192.0.2.1'] }] });
    expect(probe).toHaveBeenCalledWith(hostname, '/health', '192.0.2.1');
    fixture.backend = 'unrelated';
    await expect(observe()).rejects.toThrow(/Cloud Run service/);
    fixture.backend = 'web-staging';
    fixture.ipv6 = true;
    await expect(observe()).rejects.toThrow(/IPv6/);
    const stagedHost = 'hv-lb-origin.example.com';
    const staged = await observeGoogleHttps(ctx, desired, '/health', engine, probe, stagedHost);
    expect(staged.publicReady).toBe(false);
    expect(staged.records.filter(record => record.purpose === 'traffic')).toEqual([
      expect.objectContaining({ name: stagedHost, type: 'A', values: ['192.0.2.1'] }),
    ]);
    ctx.environment.platformBindings.directDomain = { hostname };
    fixture.ipv6 = false;
    expect(await observeGoogleHttps(ctx, desired, '/health', engine, probe, stagedHost)).toMatchObject({ publicReady: true });
    const withRedirect = () => observeGoogleHttps(ctx, { ...desired, redirectHttp: true }, '/health', engine, probe, stagedHost);
    expect(await withRedirect()).toMatchObject({ httpReady: false, publicReady: false, records: expect.arrayContaining([expect.objectContaining({ type: 'A' })]) });
    fixture.redirect = true;
    state.values.root_module.resources.push({ mode: 'managed', address: 'google_compute_global_forwarding_rule.http_redirect',
      values: { id: 'projects/' + project + '/global/forwardingRules/' + short + '-http', forwarding_rule_id: '456' } });
    expect(await withRedirect()).toMatchObject({ httpReady: true, publicReady: true });
    fixture.redirectHost = 'other.example.com';
    await expect(withRedirect()).rejects.toThrow(/does not redirect/);
    fixture.certificate = false;
    fixture.forward = false;
    await expect(withRedirect()).rejects.toThrow(/HTTP redirect is already owned/);
    fixture.certificate = true;
    fixture.forward = true;
    state.values.root_module.resources[0]!.values.id = 'foreign-authorization';
    await expect(observe()).rejects.toThrow(/DNS proof differ/);
  } finally { vi.unstubAllGlobals(); }
});
