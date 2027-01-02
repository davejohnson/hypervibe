import { z } from 'zod';
import { googleFrontendName } from '../../adapters/providers/gcp/tofu/gcp-https-load-balancer.js';
import { observeGoogleHttps, verifyFrontendPrerequisites } from '../google-https-route.js';
import { PublicDnsClient } from '../../adapters/dns/public-dns.client.js';
import type { EngineContext } from '../infrastructure-engine.js';
import { exactIntegerField, type OpenTofuEngine } from '../../adapters/engine/opentofu/engine.js';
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
const others = ['client.studio.example', 'planner.studio.example'];
function withNames(externalHostnames: string[]) {
  const base = spec(30);
  if (!base.success) throw base.error;
  const staging = base.data.environments.staging;
  return projectSpecSchema.safeParse({ ...base.data, environments: { staging: { ...staging,
    googleHttpsLoadBalancer: { ...staging?.googleHttpsLoadBalancer, externalHostnames } } } });
}

it('keeps one route with a separate verification record and certificate entry per external hostname', () => {
  const selected = withNames(others);
  if (!selected.success) throw selected.error;
  const env = selected.data.environments.staging;
  if (!env?.googleHttpsLoadBalancer) throw new Error('missing route');
  expect(environmentHttpsRoutes(env).map(r => r.domain)).toEqual([hostname, ...others]);
  const input = buildEngineInput(selected.data, 'staging', { resourceNameFor: (name: string) => name, gcpProjectId: 'demo-project', region: 'us-central1', runtimeServiceAccountEmail: 'web@demo-project.iam.gserviceaccount.com' });
  const build = (phase: 'authorize' | 'certificate' | 'serve') => {
    const config = buildCloudRunConfiguration({ ...input, environmentId: 'ENV1',
      httpsLoadBalancer: { ...env.googleHttpsLoadBalancer, hostname, service: 'web', phase, redirectHttp: true } });
    return z.object({ resource: z.record(z.string(), z.record(z.string(), z.unknown())) })
      .parse(config.files['https-load-balancer.tf.json']).resource;
  };
  const names = [hostname, ...others];
  const proof = build('authorize');
  expect(Object.keys(proof)).toEqual(['google_certificate_manager_dns_authorization']);
  expect(proof.google_certificate_manager_dns_authorization?.https).toMatchObject({ domain: hostname });
  expect(Object.values(proof.google_certificate_manager_dns_authorization ?? {}))
    .toEqual(names.map(domain => expect.objectContaining({ domain, type: 'PER_PROJECT_RECORD' })));
  const issuance = build('certificate');
  expect(issuance.google_certificate_manager_certificate?.https).toMatchObject({ managed: [{ domains: names }] });
  expect(issuance.google_compute_global_forwarding_rule).toBeUndefined();
  const live = build('serve');
  expect(Object.keys(live.google_compute_global_address ?? {})).toEqual(['https']);
  expect(Object.values(live.google_certificate_manager_certificate_map_entry ?? {})).toEqual(names.map(h => expect.objectContaining({ hostname: h })));
  expect(live.google_compute_url_map?.http_redirect).toMatchObject({
    host_rule: others.map(h => ({ hosts: [h] })),
    path_matcher: others.map(h => ({ default_url_redirect: [{ host_redirect: h, https_redirect: true, strip_query: false }] })),
  });
});

it('refuses duplicate or unscoped hostnames', () => {
  for (const names of [[hostname.toUpperCase()], ['a.example.com.', 'A.example.com'], ['*.example.com'], ['bad'], []]) {
    expect(withNames(names).success).toBe(false);
  }
});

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

function graph(external: string[] = []) {
  const selected = spec(30);
  expect(selected.success).toBe(true);
  if (!selected.success) throw selected.error;
  const desired = selected.data.environments.staging!.googleHttpsLoadBalancer!;
  const extras = external.map((domain, i) => ({
    domain, id: googleFrontendName('env-id', domain),
    record: { name: '_acme-challenge_b123.' + domain + '.', type: 'CNAME', data: 'alt' + i + '.authorize.certificatemanager.goog.' },
  }));
  if (external.length) desired.externalHostnames = external;
  const project = 'demo-project', projectNumber = '123456789012', short = googleFrontendName('env-id', hostname);
  const prefix = 'projects/' + project + '/locations/global/';
  const authId = prefix + 'dnsAuthorizations/' + short;
  const link = (path: string) => 'https://www.googleapis.com/compute/v1/projects/' + project + '/' + path + '/' + short;
  const cname = { name: '_acme-challenge_a123.' + hostname + '.', type: 'CNAME', data: 'proof.authorize.certificatemanager.goog.' };
  const ctx = { gcpProjectId: project, region: 'us-central1', environment: { id: 'env-id', name: 'staging', platformBindings: { services: { web: { serviceId: 'web-staging' } } } },
    adapter: { engineAccessToken: async () => 'fake-token' }, auth: {}, state: {} } as unknown as EngineContext;
  const resources: Array<{ mode: string; address: string; values: Record<string, unknown> }> = [
    { mode: 'managed', address: 'google_certificate_manager_dns_authorization.https', values: { id: authId, dns_resource_record: [cname] } },
    ...extras.map(h => ({ mode: 'managed', address: 'google_certificate_manager_dns_authorization.https_' + h.id.slice(-24),
      values: { id: prefix + 'dnsAuthorizations/' + h.id, dns_resource_record: [h.record] } })),
    { mode: 'managed', address: 'google_compute_global_forwarding_rule.https', values: { id: 'projects/' + project + '/global/forwardingRules/' + short, forwarding_rule_id: '123' } },
  ];
  const state = { values: { root_module: { resources } }, format_version: '1.0' };
  const engine = { inspectState: async (input: { project: (value: unknown) => unknown }) => ({ ok: true, present: true, value: input.project(state) }) } as Pick<OpenTofuEngine, 'inspectState'>;
  const fixture = { policy: undefined as string | undefined, missingPermission: false, enforcing: false, policyVersion: 'v1', forwardId: '123', redirectId: '456', wrongMap: false, wrongRedirect: false, moved: false, unknown: false, cname: false, broken: false,
    projectStatus: 200, authorize: false, certificate: false, forward: false, backend: 'web-staging', ipv6: false, redirect: false, redirectHost: hostname, referenceProject: project };
  const read = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.href === 'https://cloudresourcemanager.googleapis.com/v3/projects/demo-project:testIamPermissions') {
      expect(init?.method).toBe('POST');
      const { permissions } = JSON.parse(String(init?.body)) as { permissions: string[] };
      expect(permissions).toContain('compute.backendServices.setSecurityPolicy');
      return Response.json({ permissions: fixture.missingPermission ? permissions.slice(1) : permissions });
    }
    expect(init?.method ?? 'GET').toBe('GET');
    const json = (body: unknown) => Response.json(body);
    const extra = extras.find(h => url.pathname.endsWith('/' + h.id));
    if (extra && url.pathname.includes('/dnsAuthorizations/')) return json({ name: prefix + 'dnsAuthorizations/' + extra.id,
      domain: extra.domain, type: 'PER_PROJECT_RECORD', dnsResourceRecord: extra.record });
    if (url.pathname.includes('/dnsAuthorizations/')) return fixture.authorize
      ? json({ name: authId, domain: hostname, type: 'PER_PROJECT_RECORD', dnsResourceRecord: cname }) : new Response(null, { status: 404 });
    if (url.hostname === 'cloudresourcemanager.googleapis.com' && url.pathname === '/v3/projects/' + project) {
      if (fixture.projectStatus !== 200) return new Response(null, { status: fixture.projectStatus });
      return json({ name: 'projects/' + projectNumber, projectId: project, state: 'ACTIVE' });
    }
    if (url.pathname.includes('/certificates/')) return json({ managed: { state: fixture.certificate ? 'ACTIVE' : 'PROVISIONING', domains: [...external, hostname], dnsAuthorizations: [...extras.map(h => prefix + 'dnsAuthorizations/' + h.id), authId.replace('projects/' + project + '/', 'projects/' + fixture.referenceProject + '/')] } });
    if (url.pathname.endsWith('-http')) {
      const redirectLink = (path: string) => link(path) + '-http';
      if (!fixture.redirect) return new Response(null, { status: 404 });
      if (url.pathname.includes('/forwardingRules/')) return json({ id: fixture.redirectId, IPAddress: '192.0.2.1', IPProtocol: 'TCP', portRange: '80', target: redirectLink('global/targetHttpProxies') });
      if (url.pathname.includes('/targetHttpProxies/')) return json({ urlMap: redirectLink('global/urlMaps') });
      if (url.pathname.includes('/urlMaps/')) return json({
        defaultUrlRedirect: { hostRedirect: fixture.redirectHost, httpsRedirect: true, redirectResponseCode: 'PERMANENT_REDIRECT' },
        hostRules: extras.map(h => ({ hosts: [h.domain], pathMatcher: h.id })),
        pathMatchers: extras.map(h => ({ name: h.id, defaultUrlRedirect: { hostRedirect: fixture.wrongRedirect ? hostname : h.domain,
          httpsRedirect: true, redirectResponseCode: 'PERMANENT_REDIRECT' } })),
      });
    }
    if (url.pathname.includes('/forwardingRules/')) return !fixture.forward ? new Response(null, { status: 404 }) : json({ id: fixture.forwardId, IPAddress: '192.0.2.1', IPProtocol: 'TCP', portRange: '443-443', target: link('global/targetHttpsProxies') });
    if (url.pathname.includes('/targetHttpsProxies/')) return json({ urlMap: link('global/urlMaps'), certificateMap: '//certificatemanager.googleapis.com/' + prefix + 'certificateMaps/' + short });
    if (url.pathname.includes('/urlMaps/')) return json({ defaultService: link('global/backendServices') });
    if (url.pathname.includes('/securityPolicies/')) return fixture.policy ? json({
      selfLink: fixture.policy, fingerprint: fixture.policyVersion, type: 'CLOUD_ARMOR',
      rules: [{ priority: 1000, action: 'deny(403)', preview: !fixture.enforcing }, { priority: 2147483647, action: 'allow' }],
    }) : new Response(null, { status: 404 });
    if (url.pathname.includes('/backendServices/')) return json({ securityPolicy: fixture.policy, loadBalancingScheme: 'EXTERNAL_MANAGED', backends: [{ group: link('regions/us-central1/networkEndpointGroups') }] });
    if (url.pathname.includes('/networkEndpointGroups/')) return json({ networkEndpointType: 'SERVERLESS', cloudRun: { service: fixture.backend } });
    if (url.pathname.includes('/certificateMapEntries/')) {
      expect(url.pathname).toContain('/certificateMaps/' + short + '/');
      return json({ hostname: fixture.wrongMap ? hostname : extra?.domain ?? hostname, certificates: [prefix + 'certificates/' + short] });
    }
    if (url.hostname === 'dns.google') {
      const type = Number(url.searchParams.get('type'));
      const query = url.searchParams.get('name')?.replace(/\.$/, '');
      if (query && external.includes(query)) {
        return json({ Status: fixture.unknown ? 2 : 0, TC: false, AD: false, CD: false, Question: [{ type, name: query }],
          Answer: fixture.cname ? [{ type: 5, name: query, data: 'old.host.example.' }]
            : type === 1 ? [{ type, name: query, data: fixture.moved ? '192.0.2.1' : '192.0.2.2' }] : [] });
      }
      return json({ Status: 0, TC: false, AD: false, CD: false, Question: [{ type, name: hostname }], Answer: type === 1 || fixture.ipv6
        ? [{ type, name: hostname, data: type === 1 ? '192.0.2.1' : '2001:db8::1' }, { type: 46, name: hostname, data: 'RRSIG fixture' }] : [] });
    }
    if ((url.hostname === hostname || external.includes(url.hostname)) && url.pathname === '/health') return new Response('healthy', { status: fixture.broken ? 503 : 200 });
    throw new Error('Unexpected test endpoint ' + url.pathname);
  });
  vi.stubGlobal('fetch', read);
  const probe = vi.fn(async () => true);
  const observe = () => observeGoogleHttps(ctx, desired, '/health', engine, probe);
  return { observe, fixture, ctx, state, engine, desired, probe, projectNumber, link, project, short };
}

it('preserves the existing route until opting into a scoped ingress change and preview rules', () => {
  const base = spec(30);
  if (!base.success) throw base.error;
  const env = base.data.environments.staging!;
  env.services.second = { ...env.services.web! };
  env.services.web!.healthCheckPath = '/health';
  const build = (settings: object, phase: 'serve' | 'authorize' = 'serve') => {
    const selected = projectSpecSchema.parse({ ...base.data, environments: { staging: { ...env,
      googleHttpsLoadBalancer: { ...env.googleHttpsLoadBalancer, ...settings } } } });
    const input = buildEngineInput(selected, 'staging', { resourceNameFor: name => name, gcpProjectId: 'demo-project',
      region: 'us-central1', runtimeServiceAccountEmail: 'web@demo-project.iam.gserviceaccount.com' });
    const config = buildCloudRunConfiguration({ ...input, environmentId: 'ENV1',
      httpsLoadBalancer: { ...selected.environments.staging!.googleHttpsLoadBalancer!, phase } });
    const read = (key: string) => z.object({ resource: z.record(z.string(), z.record(z.string(), z.unknown())) })
      .parse(config.files[key + '.tf.json']).resource;
    return { web: read('cloudrun').google_cloud_run_v2_service, route: read('https-load-balancer'), resources: config.resources };
  };
  const previous = build({});
  expect(previous.web?.web).toMatchObject({ ingress: 'INGRESS_TRAFFIC_ALL' });
  expect(previous.route.google_compute_security_policy).toBeUndefined();
  // Backend emitted by 340ecc12 for this route. An unchanged upgrade must not touch the attachment or logging.
  expect(previous.route.google_compute_backend_service).toEqual({ https: {
    project: 'demo-project', name: 'hv-https-6b03bc17ee4698235c465e45', protocol: 'HTTP',
    load_balancing_scheme: 'EXTERNAL_MANAGED', backend: [{ group: '${google_compute_region_network_endpoint_group.https.id}' }],
  } });
  expect(previous.resources['google_compute_security_policy.https']?.requiresConfirm).toBe(true);
  expect(() => build({ cloudArmorPreview: 'enforce' })).toThrow();
  expect(() => build({ loadBalancerOnly: true }, 'authorize')).toThrow();
  const ingress = build({ loadBalancerOnly: true });
  expect(ingress.web?.web).toMatchObject({ ingress: 'INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER' });
  expect(ingress.web?.second).toEqual(previous.web?.second);
  expect(ingress.route).toEqual(previous.route);
  const preview = build({ cloudArmorPreview: true });
  expect(preview.web).toEqual(previous.web);
  expect(preview.route.google_compute_global_forwarding_rule).toEqual(previous.route.google_compute_global_forwarding_rule);
  // The policy attachment must be the entire change to this backend. Logging belongs to its existing owner.
  expect(preview.route.google_compute_backend_service?.https).toEqual({
    ...z.record(z.string(), z.unknown()).parse(previous.route.google_compute_backend_service?.https),
    security_policy: '${google_compute_security_policy.https.self_link}',
  });
  expect(preview.resources['google_compute_security_policy.https']).toMatchObject({ requiresConfirm: true, actionId: 'google-armor-preview:' + hostname });
  expect(preview.route.google_compute_security_policy?.https).toMatchObject({ type: 'CLOUD_ARMOR', rule: [
    ...['sqli', 'xss'].map(id => ({ preview: true, action: 'deny(403)', match: [{ expr: [{ expression: expect.stringContaining(id + '-v422-stable') }] }] })),
    { priority: 2147483647, action: 'allow', match: [{ config: [{ src_ip_ranges: ['*'] }] }] },
  ] });
  const restricted = build({ loadBalancerOnly: true, cloudArmorPreview: true });
  expect(restricted.route).toEqual(preview.route);
  expect(restricted.web).toEqual(ingress.web);
  env.deploy = { strategy: 'branch' };
  expect(() => build({ loadBalancerOnly: true })).toThrow();
  env.deploy = { strategy: 'manual' };
  env.services.web!.public = false;
  expect(() => build({ loadBalancerOnly: true })).toThrow();
  expect(() => build({ cloudArmorPreview: true })).toThrow();
});

it('requires every DNS name to be healthy before restricting the direct URL or enabling preview', async () => {
  const { desired, fixture, observe } = graph(others);
  try {
    Object.assign(fixture, { authorize: true, certificate: true, forward: true });
    const pending = await observe();
    await expect(verifyFrontendPrerequisites({ ...desired, loadBalancerOnly: true }, pending)).rejects.toThrow();
    fixture.moved = true;
    const ready = await observe();
    await expect(verifyFrontendPrerequisites({ ...desired, loadBalancerOnly: true }, ready)).resolves.toBeUndefined();
    await expect(verifyFrontendPrerequisites({ ...desired, cloudArmorPreview: true }, { ...ready, publicReady: false })).rejects.toThrow();
    await expect(verifyFrontendPrerequisites({ ...desired, loadBalancerOnly: true }, ready, 'staged.example.com')).rejects.toThrow();
  } finally { vi.unstubAllGlobals(); }
});

it('refuses to detach an unowned backend policy, including a matching name without saved ownership', async () => {
  const { fixture, observe, link } = graph();
  try {
    Object.assign(fixture, { authorize: true, certificate: true, forward: true, policy: link('global/securityPolicies') });
    await expect(observe()).rejects.toThrow();
  } finally { vi.unstubAllGlobals(); }
});

it('checks permissions and saved ownership and invalidates a reviewed policy after a provider change', async () => {
  const { desired, fixture, observe, state, link, project, short } = graph();
  try {
    Object.assign(fixture, { authorize: true, certificate: true, forward: true });
    // A pre-upgrade preview used the ordinary route fingerprint even when it would enable full request logging.
    const previous = await observe();
    desired.cloudArmorPreview = true;
    fixture.missingPermission = true;
    await expect(observe()).rejects.toThrow(/compute.securityPolicies.create/);
    fixture.missingPermission = false;
    const before = await observe();
    expect(before.publicReady).toBe(true);
    expect(before.fingerprint).not.toBe(previous.fingerprint);
    fixture.policy = link('global/securityPolicies');
    state.values.root_module.resources.push({
      mode: 'managed', address: 'google_compute_security_policy.https',
      values: { id: 'projects/' + project + '/global/securityPolicies/' + short },
    });
    const applied = await observe();
    expect(applied.fingerprint).not.toBe(before.fingerprint);
    fixture.policyVersion = 'v2';
    expect((await observe()).fingerprint).not.toBe(applied.fingerprint);
    delete desired.cloudArmorPreview;
    fixture.enforcing = true;
    await expect(observe()).rejects.toThrow();
    fixture.enforcing = false;
    fixture.policy = fixture.policy.replace(project, 'unrelated-project');
    await expect(observe()).rejects.toThrow();
  } finally { vi.unstubAllGlobals(); }
});

it('requires consistent public proof for all names before issuing a shared certificate', async () => {
  const { fixture, desired, observe } = graph(['client.studio.example.com', 'planner.studio.example.com']);
  fixture.authorize = true;
  const query = vi.spyOn(PublicDnsClient.prototype, 'query');
  try {
    const observation = await observe();
    expect(observation.phase).toBe('certificate');
    const proofs = [observation.records[0], ...observation.external?.map(h => h.proof) ?? []];
    let bad = true;
    query.mockImplementation(async (name, type) => {
      const proof = proofs.find(p => p?.name === name);
      const target = bad && name.includes('.planner.') ? 'wrong.example.com' : proof?.values[0];
      return { status: 'known', code: 0, authenticated: true, answers: type === 5 && target ? [{ type, name, data: target }] : [] };
    });
    await expect(verifyFrontendPrerequisites(desired, observation)).rejects.toThrow(/planner.studio.example.com/);
    bad = false;
    await expect(verifyFrontendPrerequisites(desired, observation)).resolves.toBeUndefined();
    await expect(verifyFrontendPrerequisites(desired, { ...observation, external: [] })).rejects.toThrow();
  } finally { query.mockRestore(); vi.unstubAllGlobals(); }
});

it('matches unquoted Google rule IDs exactly and refuses replacements that round to the same number', async () => {
  const { fixture, ctx, desired, probe, state, engine, project, short } = graph(others);
  fixture.authorize = fixture.certificate = fixture.forward = fixture.redirect = true;
  fixture.forwardId = '9007199254740993';
  fixture.redirectId = '9007199254740997';
  state.values.root_module.resources.push({ mode: 'managed', address: 'google_compute_global_forwarding_rule.http_redirect',
    values: { id: 'projects/' + project + '/global/forwardingRules/' + short + '-http', forwarding_rule_id: '456' } });
  const raw = JSON.stringify(state).replace('"forwarding_rule_id":"123"', '"forwarding_rule_id":9007199254740993')
    .replace('"forwarding_rule_id":"456"', '"forwarding_rule_id":9007199254740997');
  engine.inspectState = async input => ({ ok: true, present: true,
    value: input.project(JSON.parse(raw, input.exactIntegerField ? exactIntegerField(input.exactIntegerField) : undefined)) });
  const observe = () => observeGoogleHttps(ctx, { ...desired, redirectHttp: true }, '/health', engine, probe);
  try {
    expect((await observe()).httpReady).toBe(true);
    fixture.forwardId = '9007199254740992';
    await expect(observe()).rejects.toThrow();
    fixture.forwardId = '9007199254740993';
    fixture.redirectId = '9007199254740996';
    await expect(observe()).rejects.toThrow();
  } finally { vi.unstubAllGlobals(); }
});

it('checks each hostname and the shared address before telling an external owner where to send traffic', async () => {
  const { fixture, ctx, desired, probe, state, engine, project, short } = graph(others);
  fixture.authorize = fixture.certificate = fixture.forward = true;
  const observe = () => observeGoogleHttps(ctx, { ...desired, redirectHttp: true }, '/health', engine, probe);
  try {
    expect((await observe()).external?.some(h => h.address)).toBe(false);
    fixture.redirect = true;
    state.values.root_module.resources.push({ mode: 'managed', address: 'google_compute_global_forwarding_rule.http_redirect',
      values: { id: 'projects/' + project + '/global/forwardingRules/' + short + '-http', forwarding_rule_id: '456' } });
    const ready = await observe();
    expect(ready.records.map(r => r.name)).toEqual(['_acme-challenge_a123.' + hostname, hostname]);
    expect(ready.external).toMatchObject(others.map(name => ({ name, address: '192.0.2.1', serving: false })));
    for (const name of others) expect(probe).toHaveBeenCalledWith(name, '/health', '192.0.2.1');
    fixture.unknown = true;
    expect((await observe()).external?.some(h => h.address)).toBe(false);
    fixture.unknown = false;
    fixture.cname = true;
    expect((await observe()).external).toMatchObject(others.map(name => ({ name, address: '192.0.2.1', replaceCname: 'old.host.example' })));
    fixture.cname = false;
    fixture.moved = fixture.broken = true;
    expect((await observe()).external?.some(h => h.address)).toBe(false);
    fixture.broken = false;
    expect((await observe()).external).toMatchObject(others.map(name => ({ name, serving: true })));
    fixture.wrongRedirect = true;
    await expect(observe()).rejects.toThrow();
    fixture.wrongRedirect = false;
    fixture.wrongMap = true;
    await expect(observe()).rejects.toThrow();
    fixture.wrongMap = false;
    probe.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(observe()).rejects.toThrow();
  } finally { vi.unstubAllGlobals(); }
});

it('reads the owned DNS authorization before issuing traffic and verifies the managed frontend all the way to the Cloud Run backend', async () => {
  const { fixture, observe, probe, projectNumber, ctx, desired, engine, state, project, short } = graph();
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
