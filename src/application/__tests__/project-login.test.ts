import * as awsLogin from '../aws-sign-in.js';
import * as azureLogin from '../azure-sign-in.js';
import * as requestingAgent from '../requesting-agent.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GoogleAuth, UserRefreshClient } from 'google-auth-library';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import * as google from '../../adapters/providers/gcp/google-browser-signin.js';
import { resetGoogleLogins } from '../../adapters/providers/gcp/google-operator-login.js';
import { getDb } from '../../adapters/db/sqlite.adapter.js';
import { SecretStore } from '../../adapters/secrets/secret-store.js';
import { getDefaultAdminAccessToken } from '../../domain/services/cloud-prepare.execute.js';
import * as setup from '../../domain/services/gcp-project-setup.service.js';
import { publicZone } from '../../adapters/providers/gcp/tofu/public-zone.js';
import { browserAccessBlocker } from '../google-private-browser.js';
import { PublicDnsClient } from '../../adapters/dns/public-dns.client.js';
import { createCommandContext } from '../context.js';
import { createCommandRegistry } from '../commands.js';
import { projectGoogleLogin, resetCompletedProjectLogins, withProjectLogin } from '../project-login.js';
import { readLocalCloudLogin } from '../cloud-login.js';
import { awsSignIns, signInToAws } from '../aws-sign-in.js';
import { azureSignIns, signInToAzure } from '../azure-sign-in.js';
import { commandSuccess, wrapCommandHandler } from '../results.js';
import { recordMcpClient, resetMcpClient } from '../requesting-agent.js';
import { connectGitHub, resetGitHubSignIn } from '../github-sign-in.js';
import { saveSignIn } from '../saved-sign-ins.js';
import { removalOperator } from '../../lib/operator-login.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import { formatCommandResult } from '../presentation.js';
import { runWithWorkspaceDirectories } from '../../lib/workspace-context.js';

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'hv-login-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  SecretStore.resetInstance();
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(join(directory, 'test.db')).migrate();
});
afterEach(() => {
  resetGoogleLogins();
  resetCompletedProjectLogins();
  resetMcpClient();
  resetGitHubSignIn();
  awsSignIns.clear();
  azureSignIns.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  SecretStore.resetInstance();
  SqliteAdapter.resetInstance();
  rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const ctx = createCommandContext();
  const commands = createCommandRegistry(ctx);
  const shop = ctx.repos.projects.create({ name: 'shop' });
  const blog = ctx.repos.projects.create({ name: 'blog' });
  const login = (project: string, extra = {}) => commands.execute('hv_connections', { project, provider: 'cloudrun', action: 'login', ...extra });
  const token = (project: string) => withProjectLogin(createCommandContext(), { project }, getDefaultAdminAccessToken);
  vi.spyOn(google, 'configuredGoogleOAuthClient').mockReturnValue({ clientId: 'test' });
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    if (!String(url).endsWith('/userinfo')) throw new Error('Unexpected request');
    const id = init.headers.Authorization.split('-')[1];
    return Response.json({ id, email: id + '@example.org', verified_email: true });
  }));
  const browser = vi.spyOn(google, 'signInWithGoogle');
  const answer = (user: string, suffix = 'first') => browser.mockImplementationOnce(async options => {
    const access = 'token-' + user + '-' + suffix;
    await options.accept!(access, 3600);
    return access;
  });
  return { ctx, shop, blog, login, token, browser, answer };
}

function projectAccess() {
  const { ctx, shop, browser, answer, login } = fixture();
  const { spec } = new SpecStore().replace(shop, { version: 1, project: shop.name, environments: {
    live: { hosting: { provider: 'cloudrun', gcpProjectId: 'shop-live' }, services: { web: {} } },
    test: { hosting: { provider: 'cloudrun', gcpProjectId: 'shop-test' }, services: { web: {} } },
  } });
  const select = (identity: string) => ctx.repos.projects.updatePolicies(shop.id, () => ({
    'localLogin.cloudrun': ctx.secretStore.encryptObject({ projectId: shop.id, provider: 'cloudrun', identity }),
  }));
  const signIn = () => {
    select('42');
    const session = { id: '42', email: 'team@example.org', token: 'token-42-first',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(), clientId: 'client', refreshToken: 'renew-user' };
    saveSignIn('cloudrun', '42', session);
  };
  const commands = createCommandRegistry(ctx);
  const check = (extra = {}) => commands.execute('hv_connections', {
    project: shop.name, view: 'google-project-access', environment: 'test', ...extra,
  });
  const calls: string[] = [];
  const project = { name: 'projects/123', projectId: 'shop-test', state: 'ACTIVE', parent: 'organizations/456' };
  const user = { id: '42', email: 'team@example.org', verified_email: true };
  const respond = (permissions: () => Response) => vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push(url);
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer token-42-first');
    expect(init.redirect).toBe('error');
    expect(init.signal).toBeDefined();
    if (url === 'https://www.googleapis.com/oauth2/v2/userinfo') return Response.json(user);
    if (url === 'https://cloudresourcemanager.googleapis.com/v3/projects/shop-test') return Response.json(project);
    expect(url).toBe('https://cloudresourcemanager.googleapis.com/v3/projects/123:testIamPermissions');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ permissions: ['resourcemanager.projects.getIamPolicy', 'resourcemanager.projects.setIamPolicy'] });
    return permissions();
  });
  return { check, calls, browser, select, signIn, project, user, respond, ctx, shop, answer, login, spec };
}

const oauthClient = '123-test.apps.googleusercontent.com';
const runtime = 'hypervibe-runtime@shop-test.iam.gserviceaccount.com';
function privateBrowser(clientId?: string) {
  const { ctx, shop, signIn, user, project, select } = projectAccess();
  signIn();
  const projectId = project.projectId;
  const region = 'us-west1';
  const serviceId = 'web-test';
  const service = { serviceId, resourceUid: 'initial', environmentLabel: 'test' };
  const { spec } = new SpecStore().replace(shop, { version: 1, project: shop.name, environments: {
    test: { hosting: { provider: 'cloudrun', region, gcpProjectId: projectId }, services: {
      web: { public: false, gcpIap: true, ...(clientId && { healthCheckPath: '/api/health', gcpIapClients: { clientId, worker: 'worker' } }) },
      ...(clientId && { worker: { workloadKind: 'worker', workerPaused: true, startCommand: 'python worker.py' } }),
    } },
  } });
  const env = ctx.repos.environments.create({ projectId: shop.id, name: 'test', platformBindings: {
    projectId, provider: 'cloudrun', environmentId: region, services: { web: service,
      ...(clientId && { worker: { workerPoolName: 'worker-test', resourceUid: 'pool', environmentLabel: 'test' } }) },
  } });
  ctx.repos.projects.updatePolicies(shop.id, old => ({ ...old.policies, gcpProjectPreparations: {
    [projectId]: { gcpProjectId: projectId, version: 'v2', preparedAt: '2026-01-01', deployServiceAccountEmail: 'deploy@example.org',
      runtimeServiceAccountEmail: runtime },
  } }));
  const saved = new Map<string, setup.GcpProjectSetupContribution['configuration']>();
  saved.set('bootstrap', { files: {}, resources: { 'google_project.hypervibe': { actionId: 'project', kind: 'project', name: projectId } } });
  vi.spyOn(setup, 'getGcpProjectSetupContribution').mockImplementation((_id, _project, key) => saved.get(key));
  const planId = 'setup-12345678-1234-1234-1234-123456789012';
  const finish = vi.fn((ok: boolean) => ok);
  let commit: (() => void) | undefined;
  const run = vi.spyOn(setup, 'runGcpProjectSetup').mockImplementation(async params => {
    if (params.authorization.mode === 'preview') return { success: true, mode: 'preview', planId };
    commit?.();
    saved.set(params.contribution.id, params.contribution.configuration);
    return { success: finish(await params.verifyBrowserAccess?.() === true), mode: 'confirm', planId };
  });
  const name = 'projects/shop-test/locations/us-west1/services/web-test';
  const web = { name, uid: 'initial', labels: { 'hv-environment': 'test', 'hv-service': 'web', 'managed-by': 'hypervibe' },
    terminalCondition: { state: 'CONDITION_SUCCEEDED' }, iapEnabled: true, invokerIamDisabled: false };
  const invoker = { role: 'roles/run.invoker', members: ['serviceAccount:service-123@gcp-sa-iap.iam.gserviceaccount.com'] };
  const members: string[] = [];
  const pool = { ...web, uid: 'pool', name: name.replace('services/web-test', 'workerPools/worker-test'),
    labels: { ...web.labels, 'hv-service': 'worker' }, generation: '1', observedGeneration: '1', template: { serviceAccount: runtime } };
  const settings: Record<string, unknown> = {};
  const grants: unknown[] = [];
  const onApply = (effect: () => void) => { commit = effect; };
  const request = vi.fn(async (url: string, init: RequestInit) => {
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer token-42-first');
    if (url === 'https://www.googleapis.com/oauth2/v2/userinfo') return Response.json(user);
    if (url === 'https://cloudresourcemanager.googleapis.com/v3/projects/shop-test') return Response.json(project);
    if (url === 'https://run.googleapis.com/v2/' + name) return Response.json(web);
    if (url === 'https://run.googleapis.com/v2/' + pool.name) return Response.json(pool);
    if (url === 'https://iap.googleapis.com/v1/projects/123/iap_web/cloud_run-us-west1/services/web-test:iapSettings') {
      expect(init.redirect).toBe('error');
      return Response.json(settings);
    }
    if (url === 'https://run.googleapis.com/v2/' + name + ':getIamPolicy?options.requestedPolicyVersion=3') {
      return Response.json({ etag: 'one', bindings: [invoker] });
    }
    if (url === 'https://iap.googleapis.com/v1/projects/123/iap_web/cloud_run-us-west1/services/web-test:getIamPolicy') {
      expect(init.method).toBe('POST');
      return Response.json({ etag: 'two', bindings: [{ role: 'roles/iap.httpsResourceAccessor', members }, ...grants] });
    }
    throw new Error('Unexpected provider call');
  });
  vi.stubGlobal('fetch', request);
  const commands = createCommandRegistry(ctx);
  const call = (iapAccess: string, extra = {}) => commands.execute('hv_connections', {
    project: shop.name, provider: 'cloudrun', action: 'prepare', environment: 'test', service: 'web', iapAccess, ...extra,
  });
  return { call, web, user, project, run, saved, env, region, spec, request, members, select, planId, finish, invoker, onApply,
    pool, settings, grants, ctx, shop };
}

const allowedClient = { oauthSettings: { programmaticClients: [oauthClient] } };
const workerGrant = { role: 'roles/iap.httpsResourceAccessor', members: ['serviceAccount:' + runtime],
  condition: { title: 'HypervibeHealthCheck', expression: 'request.path == "/api/health"' } };

it('refuses to carry a saved grant over to a same-name replacement web service', async () => {
  const { call, settings, grants, onApply, planId, ctx, env, web } = privateBrowser(oauthClient);
  onApply(() => { settings.accessSettings = allowedClient; grants.push(workerGrant); });
  expect(await call('grant-clients', { gcpSetupPlanId: planId })).toMatchObject({ ok: true });
  web.uid = 'replacement';
  ctx.repos.environments.updatePlatformBindings(env.id, { ...env.platformBindings, services: {
    ...env.platformBindings.services as object,
    web: { serviceId: 'web-test', resourceUid: web.uid, environmentLabel: 'test' },
  } });
  expect(await call('revoke-clients')).toMatchObject({ ok: false });
  expect(await call('grant-clients')).toMatchObject({ ok: false });
});

it('can remove saved access when the worker is gone and the spec no longer requests the grant', async () => {
  const { call, settings, grants, onApply, planId, pool, spec, shop, run } = privateBrowser(oauthClient);
  onApply(() => { settings.accessSettings = allowedClient; grants.push(workerGrant); });
  expect(await call('grant-clients', { gcpSetupPlanId: planId })).toMatchObject({ ok: true });
  pool.uid = 'another';
  expect(await call('revoke-clients')).toMatchObject({ ok: true });
  delete spec.environments.test.services.web.gcpIapClients;
  delete spec.environments.test.services.worker;
  new SpecStore().replace(shop, spec);
  expect(await call('revoke-clients')).toMatchObject({ ok: true });
  expect(run.mock.calls.at(-1)![0].allowDestroyAddresses).toHaveLength(2);
  onApply(() => { delete settings.accessSettings; grants.pop(); });
  expect(await call('revoke-clients', { gcpSetupPlanId: planId })).toMatchObject({ ok: true });
});

it('reviews one private client and a path-limited worker, verifies both and revokes only those two resources', async () => {
  const { call, run, settings, grants, onApply, planId, env, region, project, members } = privateBrowser(oauthClient);
  members.push('user:team@example.org');
  expect(await call('grant-clients')).toMatchObject({ ok: true, data: { planId } });
  const preview = run.mock.calls[0]![0];
  expect(preview.authorizationPolicy).toBe('browser_only');
  const config = preview.contribution.configuration;
  const resources = JSON.parse(JSON.stringify(config.files['project-setup.tf.json'])).resource;
  expect(Object.values(resources.google_iap_settings)).toEqual([{
    name: 'projects/123/iap_web/cloud_run-us-west1/services/web-test',
    access_settings: [{ oauth_settings: [{ programmatic_clients: [oauthClient] }] }],
  }]);
  expect(Object.values(resources.google_iap_web_cloud_run_service_iam_member)).toEqual([{
    project: project.projectId, location: region, cloud_run_service_name: 'web-test', role: workerGrant.role,
    member: workerGrant.members[0], condition: [workerGrant.condition],
  }]);
  onApply(() => { settings.accessSettings = allowedClient; grants.push(workerGrant); });
  expect(await call('grant-clients', { gcpSetupPlanId: planId })).toMatchObject({ ok: true, data: { applied: true } });
  expect(browserAccessBlocker(env, project.projectId, region)).toBeTruthy();
  settings.applicationSettings = { cookieDomain: 'another' };
  expect(await call('revoke-clients')).toMatchObject({ ok: false });
  delete settings.applicationSettings;
  expect(await call('revoke-clients')).toMatchObject({ ok: true });
  expect(run.mock.calls.at(-1)![0].allowDestroyAddresses).toEqual(Object.keys(config.resources));
  onApply(() => { delete settings.accessSettings; grants.pop(); });
  expect(await call('revoke-clients', { gcpSetupPlanId: planId })).toMatchObject({ ok: true, data: { applied: true } });
  expect(browserAccessBlocker(env, project.projectId, region)).toBeUndefined();
});

it('refuses foreign settings, broader access, unowned grants, worker replacement and stale identities before planning', async () => {
  const { call, run, pool, settings, grants, web } = privateBrowser(oauthClient);
  const blocked = async () => expect(await call('grant-clients')).toMatchObject({ ok: false });
  await expect(call('revoke-clients')).resolves.toMatchObject({ ok: false });
  settings.accessSettings = allowedClient;
  await blocked();
  settings.accessSettings = { oauthSettings: { programmaticClients: ['unrelated'] } };
  await blocked();
  delete settings.accessSettings;
  grants.push(workerGrant);
  await blocked();
  grants.pop();
  pool.uid = 'replacement';
  await blocked();
  pool.uid = 'pool';
  pool.template.serviceAccount = 'different@shop-test.iam.gserviceaccount.com';
  await blocked();
  pool.template.serviceAccount = runtime;
  web.invokerIamDisabled = true;
  await blocked();
  expect(run).not.toHaveBeenCalled();
});

it('does not let a different Google project supply the Desktop client', async () => {
  const { call, run } = privateBrowser('456-test.apps.googleusercontent.com');
  expect(await call('grant-clients')).toMatchObject({ ok: false });
  expect(run).not.toHaveBeenCalled();
});

it('rejects an incomplete apply and allows a reviewed repair of the owned pair', async () => {
  const { call, planId, settings, onApply, grants, finish } = privateBrowser(oauthClient);
  onApply(() => { settings.accessSettings = allowedClient; });
  expect(await call('grant-clients', { gcpSetupPlanId: planId })).toMatchObject({ ok: false });
  expect(finish).toHaveBeenCalledWith(false);
  expect(await call('grant-clients')).toMatchObject({ ok: true });
  onApply(() => { grants.push(workerGrant); });
  expect(await call('grant-clients', { gcpSetupPlanId: planId })).toMatchObject({ ok: true });
});

it('prepares only the API and its service identity before a separate private service plan', async () => {
  const { call, web, run, saved, env, project, region, spec } = privateBrowser();
  web.iapEnabled = false;
  const blocked = () => browserAccessBlocker(env, project.projectId, region, spec.environments.test);
  expect(blocked()).toMatch(/prepare/);
  expect(await call('prepare')).toMatchObject({ ok: true });
  const setup = run.mock.calls[0]?.[0];
  expect(setup?.authorization).toEqual({ mode: 'preview' });
  expect(setup?.authorizationPolicy).toBe('browser_only');
  expect(Object.keys(setup?.contribution.configuration.resources ?? {})).toEqual([
    'google_project_service.iap_googleapis_com', 'google_project_service_identity.iap_googleapis_com',
  ]);
  if (!setup) throw new Error('Missing setup');
  saved.set(setup.contribution.id, setup.contribution.configuration);
  expect(blocked()).toBeUndefined();
  expect(await call('grant')).toMatchObject({ ok: false });
  expect(run).toHaveBeenCalledTimes(1);
});

it('limits browser approval to the signed-in person and exact service and checks Google after applying', async () => {
  const { call, run, planId, finish, members, env, project, region } = privateBrowser();
  expect(await call('grant')).toMatchObject({ ok: true, data: { planId } });
  const preview = run.mock.calls[0]?.[0];
  if (!preview) throw new Error('Missing preview');
  expect(preview.authorization).toEqual({ mode: 'preview' });
  expect(preview.authorizationPolicy).toBe('browser_only');
  expect(Object.keys(preview.contribution.configuration.resources)).toHaveLength(1);
  const config = JSON.stringify(preview.contribution.configuration.files);
  expect(config).toContain('"member":"user:team@example.org"');
  expect(config).toContain('"cloud_run_service_name":"web-test"');
  expect(config).not.toContain('token-42-first');
  expect(await call('grant', { gcpSetupPlanId: planId })).toMatchObject({ ok: false });
  expect(run.mock.calls[1]?.[0]).toMatchObject({
    authorization: { mode: 'browser_approval', planId },
    authorizationPolicy: 'browser_only',
    authenticationScope: preview.authenticationScope,
  });
  expect(finish).toHaveBeenCalledWith(false);
  members.push('user:team@example.org');
  expect(browserAccessBlocker(env, project.projectId, region)).toMatch(/Revoke/);
  expect(await call('revoke')).toMatchObject({ ok: true });
  expect(run.mock.calls[2]?.[0].allowDestroyAddresses).toEqual(Object.keys(preview.contribution.configuration.resources));
});

it('confirms a direct grant and its removal only when both are visible at Google', async () => {
  const { call, planId, members, onApply, env, region, project } = privateBrowser();
  for (const operation of ['grant', 'revoke']) {
    expect(await call(operation)).toMatchObject({ ok: true, data: { planId } });
    onApply(() => { if (operation === 'grant') members.push('user:team@example.org'); else members.pop(); });
    expect(await call(operation, { gcpSetupPlanId: planId })).toMatchObject({ ok: true, data: { applied: true, action: operation } });
    expect(Boolean(browserAccessBlocker(env, project.projectId, region))).toBe(operation === 'grant');
  }
});

it('stops before planning for a different person, project, service or public caller', async () => {
  const { call, web, project, user, run, invoker, request, members, select, planId } = privateBrowser();
  for (const extra of [{ confirm: true }, { adminAuth: 'default' }, { service: 'worker' }, { gcpProjectId: 'another' }]) {
    expect(await call('grant', extra)).toMatchObject({ ok: false });
  }
  expect(request).not.toHaveBeenCalled();
  const refused = async () => expect(await call('grant', { gcpSetupPlanId: planId })).toMatchObject({ ok: false });
  user.id = '43'; await refused(); user.id = '42';
  project.projectId = 'other-project'; await refused(); project.projectId = 'shop-test';
  web.uid = 'replacement'; await refused(); web.uid = 'initial';
  web.invokerIamDisabled = true; await refused(); web.invokerIamDisabled = false;
  invoker.members.push('allUsers'); await refused(); invoker.members.pop();
  members.push('user:team@example.org'); await refused(); members.pop();
  select('43'); await refused();
  expect(run).not.toHaveBeenCalled();
});

function googleZone() {
  const { check, project, signIn, select, user, ctx, shop } = projectAccess();
  const read = (extra = {}) => check({ view: 'google-dns-zone', scope: 'Example.org.', ...extra });
  const base = 'https://dns.googleapis.com/dns/v1/projects/shop-test/managedZones';
  const zone = { kind: 'dns#managedZone', id: '12345678901234567890', name: 'shop-site', dnsName: 'example.org.', visibility: 'public',
    nameServers: ['ns-cloud-c1.googledomains.com.', 'ns-cloud-c2.googledomains.com.'], dnssecConfig: { state: 'off' } };
  const names = ['ns1.example.net.', 'ns2.example.net.'];
  const list = { kind: 'dns#managedZonesListResponse', managedZones: [zone] };
  const service = { name: 'projects/123/services/dns.googleapis.com', parent: 'projects/123', config: { name: 'dns.googleapis.com' }, state: 'ENABLED' };
  const calls: string[] = [];
  const respond = (zones: (url: string) => Response = () => Response.json(list)) => vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit) => {
    const url = String(input);
    calls.push(url);
    const auth = new Headers(init.headers).get('Authorization');
    expect(init.method ?? 'GET').toBe('GET');
    expect(init.redirect).toBe('error');
    expect(init.signal).toBeDefined();
    if (url.startsWith('https://dns.google/resolve?')) {
      expect(auth).toBeNull();
      const name = new URL(url).searchParams.get('name') + '.';
      const hosts = name === 'org.' ? ['ns1.registry.org.', 'ns2.registry.org.'] : names;
      return Response.json({ Status: 0, TC: false, AD: false, CD: false, Question: [{ name, type: 2 }],
        Answer: hosts.map(data => ({ name, type: 2, data })) });
    }
    expect(auth).toBe('Bearer token-42-first');
    if (url === 'https://www.googleapis.com/oauth2/v2/userinfo') return Response.json(user);
    if (url === 'https://cloudresourcemanager.googleapis.com/v3/projects/shop-test') return Response.json(project);
    if (url === 'https://serviceusage.googleapis.com/v1/projects/shop-test/services/dns.googleapis.com') return Response.json(service);
    if (url === base + '/' + zone.name) return Response.json(zone);
    if (['example.org', 'other.org'].some(name => url.startsWith(base + '?dnsName=' + name + '.&maxResults=100'))) return zones(url);
    throw new Error('Unexpected target');
  });
  return { read, signIn, select, project, ctx, shop, zone, names, list, calls, respond, service, user };
}

it('locates the exact public Google zone before delegation without granting authority over it', async () => {
  const { read, signIn, names, list, respond, zone } = googleZone();
  signIn();
  respond(url => Response.json(url.endsWith('&pageToken=next') ? list : { kind: list.kind, nextPageToken: 'next' }));
  const result = await read();
  expect(result).toMatchObject({ ok: true, data: { status: 'found', projectId: 'shop-test', zoneName: 'example.org',
    zoneId: 'shop-site', providerNativeId: '12345678901234567890', nameservers: ['ns-cloud-c1.googledomains.com', 'ns-cloud-c2.googledomains.com'],
    delegation: 'different', publicNameservers: ['ns1.example.net', 'ns2.example.net'] } });
  expect(JSON.stringify(result)).not.toMatch(/token-42-first|renew-user|connectionScope/);
  names.splice(0, names.length, ...[...zone.nameServers].reverse());
  expect(await read()).toMatchObject({ data: { status: 'found', delegation: 'matches' } });
  names.length = 0;
  expect(await read()).toMatchObject({ data: { status: 'found', delegation: 'unknown' } });
});

it('distinguishes an empty Google zone list from private, ambiguous, denied and incomplete reads', async () => {
  const { read, signIn, respond, list, zone, service } = googleZone();
  signIn();
  respond(() => Response.json({ kind: list.kind }));
  expect(await read()).toMatchObject({ data: { status: 'absent' } });
  respond();
  zone.visibility = 'private';
  expect(await read()).toMatchObject({ data: { status: 'blocked', reason: 'private_zone' } });
  zone.visibility = 'public';
  respond(() => Response.json({ ...list, managedZones: [zone, { ...zone, name: 'other', id: '12' }] }));
  expect(await read()).toMatchObject({ data: { status: 'blocked', reason: 'multiple_zones' } });
  for (const failure of [() => Response.json({}), () => Response.json({ ...list, managedZones: [{ ...zone, dnsName: 'other.org.' }] }),
    () => Response.json({ kind: list.kind, nextPageToken: 'again' }), () => new Response('private-detail', { status: 403 })]) {
    respond(failure);
    const result = await read();
    expect(result).toMatchObject({ data: { status: 'blocked', reason: 'unverified' } });
    expect(JSON.stringify(result)).not.toContain('private-detail');
  }
  service.state = 'DISABLED';
  expect(await read()).toMatchObject({ data: { status: 'blocked', reason: 'api_disabled' } });
});

it.each(['error', 'replacement', 'malformed nameserver'])('blocks contradictory Google zone evidence (%s)', async failure => {
  const { read, signIn, respond, list, zone } = googleZone();
  signIn();
  if (failure === 'error') respond(() => Response.json({ kind: list.kind, error: { code: 403 } }));
  else if (failure === 'replacement') respond(() => Response.json({ ...list, managedZones: [{ ...zone, id: '42' }] }));
  else {
    zone.nameServers[0] += '.';
    respond();
  }
  expect(await read()).toMatchObject({ data: { status: 'blocked', reason: 'unverified' } });
});

it('refuses Google zone lookup overrides, conflicting targets and changes of account', async () => {
  const { read, respond, calls, signIn, select, user, project, ctx, shop, list } = googleZone();
  respond();
  expect(await read()).toMatchObject({ data: { status: 'blocked', reason: 'sign_in_needed' } });
  signIn();
  for (const extra of [{ action: 'prepare' }, { confirm: true }, { gcpProjectId: 'other-project' }, { scope: 'https://example.org' }, { scope: '' }]) {
    expect(await read(extra)).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
  }
  expect(calls).toEqual([]);
  const blocked = { data: { status: 'blocked', reason: 'unverified' } };
  user.id = '43';
  expect(await read()).toMatchObject(blocked);
  user.id = '42';
  project.projectId = 'shop-live';
  expect(await read()).toMatchObject(blocked);
  expect(calls.some(url => url.includes('managedZones'))).toBe(false);
  project.projectId = 'shop-test';
  respond(() => { select('43'); return Response.json({ kind: list.kind }); });
  expect(await read()).toMatchObject(blocked);
  ctx.repos.environments.create({ projectId: shop.id, name: 'test', platformBindings: { provider: 'cloudrun', projectId: 'other-project' } });
  expect(await read()).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
});

function dnsSetup() {
  vi.spyOn(PublicDnsClient.prototype, 'referral').mockResolvedValue(['ns1.example.net.', 'ns2.example.net.']);
  const { ctx, shop, signIn, respond, project, service, select, user, zone } = googleZone();
  signIn();
  respond();
  service.state = 'DISABLED';
  const projectId = project.projectId;
  ctx.repos.environments.create({ projectId: shop.id, name: 'test', platformBindings: {
    provider: 'cloudrun', projectId, environmentId: 'us-central1',
  } });
  ctx.repos.projects.updatePolicies(shop.id, old => ({ ...old.policies, gcpProjectPreparations: {
    [projectId]: { gcpProjectId: projectId, version: 'v2', preparedAt: '2026-01-01', deployServiceAccountEmail: 'deploy@example.org' },
  } }));
  const retained = vi.spyOn(setup, 'getGcpProjectSetupContribution').mockImplementation((_id, _project, key) => key === 'bootstrap'
    ? { files: {}, resources: { 'google_project.hypervibe': { actionId: 'project', kind: 'project', name: projectId } } } : undefined);
  const planId = 'setup-12345678-1234-1234-1234-123456789012';
  const run = vi.spyOn(setup, 'runGcpProjectSetup').mockImplementation(async params => {
    if (params.authorization.mode !== 'preview') return { success: await params.observeApiEnabled?.() === true, mode: 'confirm', planId };
    return { success: true, mode: 'preview', planId, actions: [{ type: 'create', id: 'enable', reason: 'API disabled',
      verified: true, resource: { name: 'dns.googleapis.com', kind: 'project', provider: 'gcp' } }] };
  });
  const commands = createCommandRegistry(ctx);
  const prepare = (extra = {}) => commands.execute('hv_connections', {
    project: shop.name, environment: 'test', provider: 'gcp-dns', action: 'prepare', ...extra,
  });
  return { prepare, service, planId, run, retained, select, user, project, commands, ctx, shop, respond, zone };
}

it('isolates an explicitly requested empty Google DNS zone from API enablement, records and releases', async () => {
  const { commands, shop, service, run, respond, planId, zone } = dnsSetup();
  const request = { project: shop.name, env: 'test', scope: 'dns-zone' };
  const plan = (extra = {}) => commands.execute('hv_plan', { ...request, ...extra });
  service.state = 'ENABLED';
  respond(() => Response.json({ kind: 'dns#managedZonesListResponse' }));
  expect(await plan()).toMatchObject({ ok: false });
  const spec = new SpecStore();
  const declare = (googleDnsZone: string) => spec.replace(shop, { version: 1, project: shop.name, environments: {
    test: { hosting: { provider: 'cloudrun', gcpProjectId: 'shop-test' }, googleDnsZone, services: { web: { public: false } } },
  } });
  declare('Example.org.');
  expect(await plan({ services: ['web'] })).toMatchObject({ ok: false });
  vi.mocked(PublicDnsClient.prototype.referral).mockResolvedValueOnce(['ns-cloud-c1.googledomains.com.', 'ns2.example.net.']);
  expect(await plan()).toMatchObject({ ok: false });
  expect(run).not.toHaveBeenCalled();
  run.mockImplementation(async params => ({ success: true, mode: params.authorization.mode === 'preview' ? 'preview' : 'confirm', planId,
    actions: Object.values(params.contribution.configuration.resources).map(mapping => ({
      id: mapping.actionId, type: 'create' as const, resource: { provider: 'gcp', kind: mapping.kind, name: mapping.name },
      reason: 'missing', verified: true, billable: mapping.billable, requiresConfirm: mapping.requiresConfirm,
    })) }));
  const review = await plan();
  expect(review).toMatchObject({ ok: true, data: { planId, scope: 'dns-zone', environment: 'test', projectId: 'shop-test',
    actions: [{ type: 'create', billable: true, requiresConfirm: true, resource: { name: 'example.org' } }] } });
  expect(JSON.stringify(review)).not.toMatch(/token-42-first|renew-user/);
  const preview = run.mock.calls[0][0];
  expect(preview.authorizationPolicy).toBe('browser_only');
  expect(preview.authorization.mode).toBe('preview');
  const config = preview.contribution.configuration;
  expect(Object.keys(config.resources)).toEqual([expect.stringMatching(/^google_dns_managed_zone\./)]);
  const { resource } = JSON.parse(JSON.stringify(config.files['project-setup.tf.json']));
  expect(Object.keys(resource)).toEqual(['google_dns_managed_zone']);
  expect(Object.values(resource.google_dns_managed_zone)).toEqual([expect.objectContaining({
    project: 'shop-test', dns_name: 'example.org.', visibility: 'public', force_destroy: false, lifecycle: { prevent_destroy: true },
  })]);
  const apply = (extra = {}) => commands.execute('hv_apply', { project: shop.name, env: 'test', planId, ...extra });
  expect(await apply({ confirmActions: ['enable'] })).toMatchObject({ ok: false });
  expect(await apply({ env: 'live', useBrowserApproval: true })).toMatchObject({ ok: false });
  expect(run).toHaveBeenCalledTimes(1);
  zone.name = Object.keys(resource.google_dns_managed_zone)[0];
  run.mockImplementationOnce(async () => {
    respond();
    return { success: true, mode: 'confirm', planId };
  });
  expect(await apply({ useBrowserApproval: true })).toMatchObject({ ok: true, data: {
    status: 'verified', zoneId: zone.name, nameservers: ['ns-cloud-c1.googledomains.com', 'ns-cloud-c2.googledomains.com'],
  } });
  expect(run.mock.calls[1][0]).toMatchObject({ authenticationScope: preview.authenticationScope, authorization: { mode: 'browser_approval', planId } });
  respond(() => Response.json({ kind: 'dns#managedZonesListResponse' }));
  declare('other.org');
  await apply({ useBrowserApproval: true });
  expect(run.mock.calls[2][0].authenticationScope).not.toBe(preview.authenticationScope);
});

it('does not plan a Google DNS purchase for ambiguous or existing zones or disabled services', async () => {
  const { commands, shop, service, run, respond } = dnsSetup();
  new SpecStore().replace(shop, { version: 1, project: shop.name, environments: {
    test: { hosting: { provider: 'cloudrun', gcpProjectId: 'shop-test' }, googleDnsZone: 'example.org', services: { web: {} } },
  } });
  const plan = () => commands.execute('hv_plan', { project: shop.name, env: 'test', scope: 'dns-zone' });
  expect(await plan()).toMatchObject({ ok: false });
  service.state = 'ENABLED';
  expect(await plan()).toMatchObject({ ok: false });
  respond(() => new Response('untrusted', { status: 403 }));
  expect(await plan()).toMatchObject({ ok: false });
  expect(run).not.toHaveBeenCalled();
});

it('limits DNS record access to the saved public zone and the original project deployment identity', async () => {
  const { prepare, service, shop, ctx, zone, run, retained, planId, project } = dnsSetup();
  const scope = 'example.org';
  const projectId = project.projectId;
  const saved = publicZone(projectId, scope);
  new SpecStore().replace(shop, { version: 1, project: shop.name, environments: {
    test: { hosting: { provider: 'cloudrun', gcpProjectId: projectId }, googleDnsZone: scope, services: { web: {} } },
  } });
  service.state = 'ENABLED';
  const bootstrap = retained(shop.id, projectId, 'bootstrap');
  retained.mockImplementation((_id, _project, key) => key === 'bootstrap' ? bootstrap : key === saved.id ? saved.configuration : undefined);
  zone.name = saved.resource.name;
  expect(await prepare({ scope })).toMatchObject({ ok: false });
  const deploy = 'hypervibe-deploy@shop-test.iam.gserviceaccount.com';
  ctx.repos.projects.updatePolicies(shop.id, old => ({ ...old.policies, gcpProjectPreparations: {
    [projectId]: { gcpProjectId: projectId, version: 'v2', preparedAt: '2026-01-01', deployServiceAccountEmail: deploy },
  } }));
  expect(await prepare({ scope: 'another.org' })).toMatchObject({ ok: false });
  zone.name = 'foreign';
  expect(await prepare({ scope })).toMatchObject({ ok: false });
  zone.name = saved.resource.name;
  expect(run).not.toHaveBeenCalled();
  const result = await prepare({ scope });
  expect(result).toMatchObject({ ok: true, confirmation: { retryInput: { scope, gcpSetupPlanId: planId } } });
  const preview = run.mock.calls[0][0];
  expect(preview.authorizationPolicy).toBe('browser_only');
  const { resource } = JSON.parse(JSON.stringify(preview.contribution.configuration.files['project-setup.tf.json']));
  expect(Object.keys(resource).sort()).toEqual(['google_dns_managed_zone_iam_member', 'google_project_iam_custom_role']);
  expect(Object.values(resource.google_dns_managed_zone_iam_member)).toEqual([expect.objectContaining({
    project: projectId, managed_zone: zone.name, member: 'serviceAccount:' + deploy,
  })]);
  expect(Object.values(resource.google_project_iam_custom_role)).toEqual([expect.objectContaining({ project: projectId,
    permissions: ['dns.changes.create', 'dns.changes.get', 'dns.managedZones.get', 'dns.resourceRecordSets.create',
      'dns.resourceRecordSets.delete', 'dns.resourceRecordSets.get', 'dns.resourceRecordSets.list', 'dns.resourceRecordSets.update'],
  })]);
  zone.id = '987654321';
  await prepare({ scope, gcpSetupPlanId: planId });
  expect(run.mock.calls[1][0].authenticationScope).not.toBe(preview.authenticationScope);
});

it('reviews only the Cloud DNS API and verifies enablement before reporting success', async () => {
  const { prepare, service, planId, run } = dnsSetup();
  const review = await prepare();
  expect(review).toMatchObject({ ok: true, data: { projectId: 'shop-test', planId }, confirmation: {
    retryInput: { project: 'shop', environment: 'test', provider: 'gcp-dns', action: 'prepare', gcpSetupPlanId: planId } } });
  expect(JSON.stringify(review)).not.toMatch(/token-42-first|renew-user/);
  const preview = run.mock.calls[0][0];
  expect(preview.authorization).toEqual({ mode: 'preview' });
  expect(preview.authorizationPolicy).toBe('browser_only');
  expect(preview.auth.env.GOOGLE_PROJECT).toBe('shop-test');
  expect(preview.contribution.configuration.files['project-setup.tf.json']).toEqual({ resource: {
    google_project_service: { dns_googleapis_com: { project: 'shop-test', service: 'dns.googleapis.com', disable_on_destroy: false } },
  } });
  expect(await prepare({ gcpSetupPlanId: planId })).toMatchObject({ ok: false, error: { code: 'PROVIDER_ERROR' } });
  service.state = 'ENABLED';
  expect(await prepare({ gcpSetupPlanId: planId })).toMatchObject({ ok: true, data: { enabled: true } });
  const confirmed = run.mock.calls[2][0];
  expect(confirmed.authorization).toEqual({ mode: 'browser_approval', planId });
  expect(confirmed.authenticationScope).toBe(preview.authenticationScope);
  expect(await prepare()).toMatchObject({ ok: true, data: { enabled: true } });
  expect(run).toHaveBeenCalledTimes(3);
});

it('keeps approved Cloud DNS retries bound to the saved review even after Google enables it', async () => {
  const { service, prepare, run, planId } = dnsSetup();
  service.state = 'ENABLED';
  run.mockResolvedValueOnce({ success: false, mode: 'confirm' });
  expect(await prepare({ gcpSetupPlanId: planId })).toMatchObject({ ok: false });
  expect(run).toHaveBeenCalledTimes(1);
});

it('rechecks Cloud DNS on an empty plan without asking for an impossible approval', async () => {
  const { service, prepare, run, planId } = dnsSetup();
  run.mockResolvedValueOnce({ success: true, mode: 'preview', planId, actions: [] });
  expect(await prepare()).toMatchObject({ ok: false, error: { code: 'PROVIDER_ERROR' } });
  run.mockImplementationOnce(async () => {
    service.state = 'ENABLED';
    return { success: true, mode: 'preview', planId, actions: [] };
  });
  expect(await prepare()).toMatchObject({ ok: true, data: { enabled: true } });
});

it('blocks mixed and unverified Cloud DNS setup without planning anything', async () => {
  const { prepare, service, run, retained, user, project } = dnsSetup();
  for (const extra of [{ confirm: true }, { gcpSetupPlanId: 'invalid' }, { gcpProjectId: 'other-project' },
    { adminAuth: 'default' }, { scope: 'example.org' }, { view: 'catalog' }, { iapAccess: 'grant' }]) {
    expect(await prepare(extra)).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
  }
  service.state = 'STATE_UNSPECIFIED';
  expect(await prepare()).toMatchObject({ ok: false });
  service.state = 'DISABLED';
  user.id = '43';
  expect(await prepare()).toMatchObject({ ok: false });
  user.id = '42';
  project.state = 'DELETE_REQUESTED';
  expect(await prepare()).toMatchObject({ ok: false });
  project.state = 'ACTIVE';
  retained.mockReturnValue(undefined);
  expect(await prepare()).toMatchObject({ ok: false });
  expect(run).not.toHaveBeenCalled();
});

it('checks Google project access for the chosen account and exact environment after restart', async () => {
  const { check, calls, signIn, respond, browser } = projectAccess();
  signIn();
  respond(() => Response.json({ permissions: ['resourcemanager.projects.setIamPolicy', 'resourcemanager.projects.getIamPolicy'] }));
  const result = await check();
  expect(result).toMatchObject({ ok: true, data: { status: 'can_manage_access', account: 'team@example.org',
    environment: 'test', projectId: 'shop-test', parent: 'organizations/456' } });
  expect(calls).toHaveLength(3);
  expect(browser).not.toHaveBeenCalled();
  expect(JSON.stringify(result)).not.toMatch(/token-42-first|renew-user/);
});

it('can check Google project access after the person follows the project sign-in instruction', async () => {
  const { check, respond, answer, login, shop } = projectAccess();
  expect(await check()).toMatchObject({ data: { status: 'blocked', reason: 'sign_in_needed' } });
  respond(() => Response.json({ permissions: ['resourcemanager.projects.getIamPolicy', 'resourcemanager.projects.setIamPolicy'] }));
  answer('42');
  expect(await login(shop.name)).toMatchObject({ ok: true, data: { account: 'team@example.org' } });
  expect(await check()).toMatchObject({ data: { status: 'can_manage_access', account: 'team@example.org' } });
});

it('distinguishes a viewer from unverified Google project access', async () => {
  const { check, signIn, respond } = projectAccess();
  expect(formatCommandResult('hv_connections', await check())).toContain('CONNECTIONS BLOCKED');
  signIn();
  respond(() => Response.json({ permissions: ['resourcemanager.projects.getIamPolicy'] }));
  const viewer = await check();
  expect(formatCommandResult('hv_connections', viewer)).toContain('CONNECTIONS BLOCKED');
  expect(viewer).toMatchObject({ ok: true, data: { status: 'blocked', reason: 'missing_permissions', missing: ['resourcemanager.projects.setIamPolicy'] } });
  respond(() => Response.json({}));
  expect(await check()).toMatchObject({ data: { status: 'blocked', reason: 'missing_permissions', missing: [
    'resourcemanager.projects.getIamPolicy', 'resourcemanager.projects.setIamPolicy',
  ] } });
  for (const response of [Response.json({ error: 'private-detail' }, { status: 403 }),
    Response.json({ permissions: ['private-detail'] }), Response.json({ permissions: 'private-detail' }),
    Response.json({ permissions: ['resourcemanager.projects.setIamPolicy', 'resourcemanager.projects.setIamPolicy'] })]) {
    respond(() => response);
    const result = await check();
    expect(result).toMatchObject({ data: { status: 'blocked', reason: 'unverified' } });
    expect(JSON.stringify(result)).not.toContain('private-detail');
  }
  respond(() => { throw new Error('private-detail'); });
  const unavailable = await check();
  expect(formatCommandResult('hv_connections', unavailable)).toContain('CONNECTIONS BLOCKED');
  expect(unavailable).toMatchObject({ data: { status: 'blocked', reason: 'unverified' } });
  expect(JSON.stringify(unavailable)).not.toContain('private-detail');
});

it('requires a project sign-in for Google project access and refuses overrides or conflicting bindings', async () => {
  const { check, calls, browser, select, signIn, respond, ctx, shop } = projectAccess();
  const ambient = vi.spyOn(GoogleAuth.prototype, 'getClient').mockRejectedValue(new Error('wrong account'));
  respond(() => Response.json({}));
  expect(await check()).toMatchObject({ data: { status: 'blocked', reason: 'sign_in_needed' } });
  select('42');
  expect(await check()).toMatchObject({ data: { status: 'blocked', reason: 'sign_in_needed' } });
  signIn();
  for (const extra of [{ environment: 'unknown' }, { gcpProjectId: 'other-project' }, { adminAuth: 'default' }, { action: 'prepare' }]) {
    expect(await check(extra)).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
  }
  ctx.repos.environments.create({ projectId: shop.id, name: 'test', platformBindings: { provider: 'cloudrun', projectId: 'other-project' } });
  expect(await check()).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
  expect(calls).toHaveLength(0);
  expect(ambient).not.toHaveBeenCalled();
  expect(browser).not.toHaveBeenCalled();
});

it('checks Google project access for a primary environment that only records the project in its binding', async () => {
  const { check, ctx, shop, respond, signIn } = projectAccess();
  new SpecStore().replace(shop, { version: 1, project: shop.name, environments: {
    test: { hosting: { provider: 'cloudrun' }, services: { web: {} } },
  } });
  ctx.repos.environments.create({ projectId: shop.id, name: 'test', platformBindings: { provider: 'cloudrun', projectId: 'shop-test' } });
  signIn();
  respond(() => Response.json({ permissions: ['resourcemanager.projects.setIamPolicy', 'resourcemanager.projects.getIamPolicy'] }));
  expect(await check()).toMatchObject({ data: { status: 'can_manage_access', projectId: 'shop-test' } });
});

it('rejects a different checkout binding before checking Google project access', async () => {
  const { check, ctx, shop, spec, calls, respond, signIn } = projectAccess();
  ctx.repos.environments.create({ projectId: shop.id, name: 'test', platformBindings: { provider: 'cloudrun', projectId: 'shop-test' } });
  signIn();
  respond(() => Response.json({}));
  mkdirSync(join(directory, '.git'));
  mkdirSync(join(directory, '.hypervibe'));
  writeFileSync(join(directory, '.hypervibe', 'spec.json'), JSON.stringify(spec));
  writeFileSync(join(directory, '.hypervibe', 'bindings.json'), JSON.stringify({
    version: 1, project: shop.name, environments: { test: { platformBindings: { provider: 'cloudrun', projectId: 'other-project' } } },
  }));
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
  const result = await runWithWorkspaceDirectories([directory], () => check());
  expect(result).toMatchObject({ ok: false, error: { code: 'VALIDATION', message: expect.stringMatching(/bindings differ/i) } });
  expect(calls).toHaveLength(0);
  expect(ctx.repos.environments.findByProjectAndName(shop.id, 'test')?.platformBindings.projectId).toBe('shop-test');
});

it('rejects a Google project access result when the target changed during the permission check', async () => {
  const { check, ctx, shop, respond, signIn, calls } = projectAccess();
  const env = ctx.repos.environments.create({ projectId: shop.id, name: 'test', platformBindings: { provider: 'cloudrun', projectId: 'shop-test' } });
  signIn();
  respond(() => {
    ctx.repos.environments.updatePlatformBindings(env.id, { projectId: 'other-project' });
    return Response.json({ permissions: ['resourcemanager.projects.setIamPolicy', 'resourcemanager.projects.getIamPolicy'] });
  });
  expect(await check()).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
  expect(calls.at(-1)).toMatch(/:testIamPermissions$/);
});

it('discards Google project access for a mismatched user, project, or sign-in change during the read', async () => {
  const { check, calls, project, user, select, signIn, respond } = projectAccess();
  signIn();
  respond(() => {
    select('other');
    return Response.json({ permissions: ['resourcemanager.projects.setIamPolicy', 'resourcemanager.projects.getIamPolicy'] });
  });
  user.id = 'different';
  expect(await check()).toMatchObject({ data: { status: 'blocked', reason: 'unverified' } });
  user.id = '42';
  project.projectId = 'other-project';
  expect(await check()).toMatchObject({ data: { status: 'blocked', reason: 'unverified' } });
  expect(calls.some(url => url.endsWith(':testIamPermissions'))).toBe(false);
  project.projectId = 'shop-test';
  expect(await check()).toMatchObject({ data: { status: 'blocked', reason: 'unverified' } });
  expect(calls.at(-1)).toMatch(/:testIamPermissions$/);
});

it('keeps two personal Google logins across commands, renews only the expired one and rejects another account', async () => {
  const { ctx, shop, blog, login, token, browser, answer } = fixture();
  vi.useFakeTimers({ toFake: ['Date'] });
  const ambient = vi.spyOn(GoogleAuth.prototype, 'getClient').mockRejectedValue(new Error('wrong login'));
  answer('alice');
  const first = await login(shop.name);
  expect(first).toMatchObject({ ok: true, data: { account: 'alice@example.org' } });
  const reviewKey = () => withProjectLogin(ctx, { project: shop.id }, () => removalOperator(shop, 'cloudrun'));
  const beforeRenewal = reviewKey();
  expect(projectGoogleLogin(ctx, ctx.repos.projects.findById(shop.id))).toEqual({ status: 'signed_in', account: 'alice@example.org' });
  vi.advanceTimersByTime(30 * 60_000);
  answer('bob');
  expect(await login(blog.id)).toMatchObject({ ok: true, data: { account: 'bob@example.org' } });
  expect(JSON.stringify([first, ctx.repos.projects.findById(shop.id)])).not.toContain('token-alice');
  expect(JSON.stringify(ctx.repos.projects.findById(shop.id))).not.toContain('alice');
  expect(await Promise.all([token(shop.id), token(blog.name)])).toEqual(['token-alice-first', 'token-bob-first']);
  vi.advanceTimersByTime(31 * 60_000);
  const report = await withProjectLogin(ctx, { project: shop.id }, () => readLocalCloudLogin({ provider: 'gcp', projectId: 'production' }));
  expect(report.status).toBe('not_signed_in');
  expect(browser).toHaveBeenCalledTimes(2);
  answer('bob');
  await expect(token(shop.name)).rejects.toThrow(/choose|chose/);
  answer('alice', 'renewed');
  expect(await Promise.all([token(shop.name), token(blog.id), token(shop.id)])).toEqual(['token-alice-renewed', 'token-bob-first', 'token-alice-renewed']);
  expect(browser).toHaveBeenCalledTimes(4);
  expect(browser.mock.calls[3]![0].loginHint).toBe('alice@example.org');
  expect(reviewKey()).toBe(beforeRenewal);
  expect(ambient).not.toHaveBeenCalled();
});

it('changes removalOperator after an account switch and rejects a mid-command switch', async () => {
  const { ctx, shop, login, answer } = fixture();
  answer('alice');
  expect((await login(shop.name)).ok).toBe(true);
  const first = withProjectLogin(ctx, { project: shop.id }, () => removalOperator(shop, 'cloudrun'));
  const switchedMidCommand = withProjectLogin(ctx, { project: shop.id }, async () => {
    expect(removalOperator(shop, 'cloudrun')).toBe(first);
    answer('bob');
    expect((await login(shop.name)).ok).toBe(true);
    expect(() => removalOperator(shop, 'cloudrun')).toThrow(/sign-in changed/i);
  });
  await switchedMidCommand;
  const second = withProjectLogin(ctx, { project: shop.id }, () => removalOperator(shop, 'cloudrun'));
  expect(second).not.toBe(first);
});

// A status check runs unattended, from the companion apps and from agents.
// Every route to a sign-in page must stop there and say how to sign in.
it('never opens a sign-in page from a read-only command on any cloud', async () => {
  const { ctx, shop, blog, login, token, browser, answer } = fixture();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.spyOn(GoogleAuth.prototype, 'getClient').mockRejectedValue(new Error('no local login'));
  answer('alice');
  expect((await login(shop.name)).ok).toBe(true);
  // The session is gone, as it is in every newly started server.
  vi.advanceTimersByTime(61 * 60_000);
  const commands = createCommandRegistry(ctx);
  const opened = vi.fn();
  vi.spyOn(commands.get('hv_status')!, 'execute').mockImplementation(async input => commandSuccess({
    google: await getDefaultAdminAccessToken().catch((error: Error) => error.message),
    aws: await signInToAws({ region: 'us-east-1', context: { project: String(input.project) }, openBrowser: opened, waitMs: 0 }),
    azure: await signInToAzure({ context: { project: String(input.project) }, openBrowser: opened, waitMs: 0 }),
  }));
  // shop remembers a personal Google account; blog has no login of any kind.
  for (const project of [shop.name, blog.name]) {
    expect(await commands.execute('hv_status', { project })).toMatchObject({ ok: true, data: {
      google: expect.stringMatching(/action="login" provider="cloudrun"/),
      aws: { status: 'failed', message: expect.stringMatching(/action="login" provider="aws"/) },
      azure: { status: 'failed', message: expect.stringMatching(/action="login" provider="azure"/) },
    } });
  }
  expect(browser).toHaveBeenCalledTimes(1);
  expect(opened).not.toHaveBeenCalled();
  // A command the person asked to change things may still sign them in.
  answer('alice', 'renewed');
  expect(await token(shop.name)).toBe('token-alice-renewed');
});

it('keeps a Google sign-in across a restart, renews it without a browser and ends it on sign-out', async () => {
  const { ctx, shop, blog, login, token, browser } = fixture();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.spyOn(GoogleAuth.prototype, 'getClient').mockRejectedValue(new Error('no local login'));
  const renewals: string[] = [];
  let refuse = false;
  const userinfo = vi.mocked(fetch).getMockImplementation()!;
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init: RequestInit) => {
    if (String(url) !== 'https://oauth2.googleapis.com/token') return userinfo(url, init);
    const form = new URLSearchParams(String(init.body));
    renewals.push([form.get('grant_type'), form.get('refresh_token'), form.get('client_id')].join(' '));
    return refuse ? Response.json({ error: 'invalid_grant' }, { status: 400 })
      : Response.json({ access_token: 'token-alice-renewed' + renewals.length, expires_in: 3600 });
  }));
  // Google hands a renewal credential only to a sign-in that asked for one.
  browser.mockImplementationOnce(async options => {
    expect(options.offline).toBe(true);
    await options.accept!('token-alice-first', 3600, undefined, { clientId: 'test', refreshToken: 'refresh-alice' });
    return 'token-alice-first';
  });
  expect((await login(shop.name)).ok).toBe(true);
  const stored = () => getDb().prepare('SELECT status, session_encrypted FROM cloud_sign_ins').all() as { status: string; session_encrypted: string | null }[];
  expect(stored()).toMatchObject([{ status: 'active', session_encrypted: expect.not.stringMatching(/refresh-alice|token-alice|alice@/) }]);

  // A new process: the saved session is used as it is, then renewed once it expires, even by a status check.
  resetGoogleLogins();
  expect(await token(shop.name)).toBe('token-alice-first');
  vi.advanceTimersByTime(61 * 60_000);
  resetGoogleLogins();
  const commands = createCommandRegistry(ctx);
  // Command results redact tokens, so the status check reports what it obtained out of band.
  const status = async (project: string) => {
    let obtained = '';
    vi.spyOn(commands.get('hv_status')!, 'execute').mockImplementationOnce(async () => {
      obtained = await getDefaultAdminAccessToken().catch((error: Error) => error.message);
      return commandSuccess({});
    });
    await commands.execute('hv_status', { project });
    return obtained;
  };
  expect(await status(shop.name)).toBe('token-alice-renewed1');
  expect(renewals).toEqual(['refresh_token refresh-alice test']);
  expect(projectGoogleLogin(ctx, ctx.repos.projects.findById(shop.id))).toEqual({ status: 'signed_in', account: 'alice@example.org' });
  // A project that chose another account has no claim on it and renews only its own.
  browser.mockImplementationOnce(async options => {
    await options.accept!('token-bob-first', 3600, undefined, { clientId: 'test', refreshToken: 'refresh-bob' });
    return 'token-bob-first';
  });
  expect((await login(blog.name)).ok).toBe(true);
  expect(await status(blog.name)).toBe('token-bob-first');
  expect(await status(shop.name)).toBe('token-alice-renewed1');
  expect(stored()).toHaveLength(2);

  // Google refusing renewal asks the person, but never from a status check.
  vi.advanceTimersByTime(61 * 60_000);
  resetGoogleLogins();
  refuse = true;
  expect(await status(shop.name)).toMatch(/action="login"/);
  expect(stored()).toContainEqual({ status: 'needs_person', session_encrypted: null });
  expect(renewals.at(-1)).toBe('refresh_token refresh-alice test');
  expect(browser).toHaveBeenCalledTimes(2);

  // Signing in again restores it; signing out deletes it and ends the copy in memory.
  refuse = false;
  browser.mockImplementationOnce(async options => {
    await options.accept!('token-alice-again', 3600, undefined, { clientId: 'test', refreshToken: 'refresh-alice-2' });
    return 'token-alice-again';
  });
  expect(await token(shop.name)).toBe('token-alice-again');
  expect(await commands.execute('hv_connections', { action: 'logout', project: shop.name, provider: 'cloudrun' })).toMatchObject({ ok: true, data: { status: 'signed_out' } });
  expect(stored()).toHaveLength(1);
  expect(await status(shop.name)).toMatch(/action="login"/);

  // A sign-out by another process, which cannot reach this one's memory, ends the copy held here too.
  expect(await status(blog.name)).toMatch(/renewed/);
  expect(renewals.at(-1)).toBe('refresh_token refresh-bob test');
  getDb().prepare('DELETE FROM cloud_sign_ins').run();
  expect(await status(blog.name)).toMatch(/action="login"/);
});

it('never accepts confirmation or credentials on login, and keeps the previous choice after a cancelled switch', async () => {
  const { shop, login, token, browser, answer } = fixture();
  for (const extra of [{ confirm: true }, { credentials: { key: 'secret' } }, { provider: 'github' }, { scope: '*' }]) {
    expect(await login(shop.name, extra)).toMatchObject({ ok: false });
  }
  expect(browser).not.toHaveBeenCalled();
  answer('alice');
  expect((await login(shop.name)).ok).toBe(true);
  browser.mockRejectedValueOnce(new Error('cancelled'));
  expect((await login(shop.name)).ok).toBe(false);
  expect(await token(shop.name)).toBe('token-alice-first');
  answer('bob');
  expect((await login(shop.name)).ok).toBe(true);
  expect(await token(shop.name)).toBe('token-bob-first');
});

it('refuses a different AWS principal or Microsoft tenant before the sign-in can reach a setup review', async () => {
  const { ctx, shop } = fixture();
  const aws = (user: string) => ({ identityArn: 'arn:aws:iam::123456789012:user/' + user, accountId: '123456789012',
    accessKeyId: 'key', secretAccessKey: 'secret', sessionToken: 'session', expiresAt: new Date(Date.now() + 300_000).toISOString() });
  const azure = (tenantId: string) => ({ tenantId, userObjectId: 'person', username: 'user', accessToken: 'arm',
    refreshToken: 'refresh', expiresAt: new Date(Date.now() + 300_000).toISOString() });
  const save = (provider: string, identity: string) => ctx.secretStore.encryptObject({ projectId: shop.id, provider, identity });
  ctx.repos.projects.updatePolicies(shop.id, () => ({
    'localLogin.aws': save('aws', aws('alice').identityArn), 'localLogin.azure': save('azure', JSON.stringify(['home', 'person'])),
  }));
  await withProjectLogin(ctx, { project: shop.name }, async () => {
    const first = awsSignIns.forProject(shop.name);
    expect(() => first.accept(aws('bob'))).toThrow(/account/);
    first.accept(aws('alice'));
    first.held.current = aws('alice');
    // A completed sign-in for a chosen account is also saved; one signed out elsewhere would not be reused.
    saveSignIn('aws', aws('alice').identityArn, aws('alice'));
    expect(await signInToAws({ region: 'us-east-1', context: { project: shop.name }, openBrowser: vi.fn(), waitMs: 1 })).toMatchObject({ session: { identityArn: aws('alice').identityArn } });
    const second = azureSignIns.forProject(shop.name);
    expect(() => second.accept(azure('unrelated'))).toThrow(/account/);
    second.accept(azure('home'));
  });
});

it('reopens a named expired Google user file in the browser and refuses an unrelated account', async () => {
  const { shop, token, answer, browser } = fixture();
  const source = join(directory, 'user.json');
  vi.stubEnv('GOOGLE_APPLICATION_CREDENTIALS', source);
  vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'shop');
  vi.spyOn(UserRefreshClient.prototype, 'getAccessToken').mockRejectedValue(new Error('invalid_grant'));
  const credentials = { type: 'authorized_user', client_id: 'test', client_secret: 'secret', refresh_token: 'expired' };
  writeFileSync(source, JSON.stringify(credentials));
  await expect(token(shop.name)).rejects.toThrow(/action="login"/);
  expect(browser).not.toHaveBeenCalled();
  writeFileSync(source, JSON.stringify({ ...credentials, account: 'alice@example.org' }));
  answer('bob');
  await expect(token(shop.name)).rejects.toThrow(/account/);
  answer('alice');
  await expect(token(shop.name)).resolves.toBe('token-alice-first');
  expect(browser.mock.calls[1]![0].loginHint).toBe('alice@example.org');
  answer('alice', 'chosen');
  const commands = createCommandRegistry(createCommandContext());
  expect((await commands.execute('hv_connections', { action: 'login', project: shop.name, provider: 'cloudrun' })).ok).toBe(true);
  expect(await token(shop.name)).toBe('token-alice-chosen');
  expect(JSON.parse(readFileSync(source, 'utf8')).refresh_token).toBe('expired');
});

// A test runner started by a coding agent may inherit its non-interactive shell.
function simulateTerminal(interactive: boolean) {
  const detect = requestingAgent.isNonInteractiveAgentCli;
  vi.spyOn(requestingAgent, 'isNonInteractiveAgentCli').mockImplementation(() => detect({ CODEX_SANDBOX: 'test' }, interactive));
}

function installGoogleLoginFixture() {
  vi.mocked(google.configuredGoogleOAuthClient).mockReturnValue(undefined);
  const cli = join(directory, 'gcloud');
  writeFileSync(cli, `#!/bin/sh
set -eu
test "$*" = 'auth application-default login --launch-browser --disable-quota-project --quiet'
test -z "\${GOOGLE_APPLICATION_CREDENTIALS-}"
test "$CLOUDSDK_CONFIG" = "$PWD"
printf '%s' "$PWD" > "${directory}/observed"
printf '%s' '{"type":"authorized_user","client_id":"fake","client_secret":"fake","refresh_token":"temporary"}' > application_default_credentials.json
`, { mode: 0o700 });
  vi.stubEnv('PATH', directory);
  vi.stubEnv('CLOUDSDK_CONFIG', directory);
  vi.stubEnv('GOOGLE_APPLICATION_CREDENTIALS', 'existing-file');
  vi.spyOn(UserRefreshClient.prototype, 'getAccessToken').mockImplementation(async function (this: UserRefreshClient) {
    this.credentials.expiry_date = Date.now() + 3_600_000;
    return { token: 'token-alice-cli' };
  });
}

it.skipIf(process.platform === 'win32')('isolates an installed gcloud browser login from the shell and removes its temporary ADC', async () => {
  const { shop, login, token, browser } = fixture();
  simulateTerminal(true);
  installGoogleLoginFixture();
  expect(await login(shop.id)).toMatchObject({ ok: true, data: { account: 'alice@example.org' } });
  expect(browser).not.toHaveBeenCalled();
  expect(process.env.CLOUDSDK_CONFIG).toBe(directory);
  expect(process.env.GOOGLE_APPLICATION_CREDENTIALS).toBe('existing-file');
  expect(existsSync(readFileSync(join(directory, 'observed'), 'utf8'))).toBe(false);
  expect(await token(shop.name)).toBe('token-alice-cli');
  // The temporary file is gone; what renews the sign-in is kept only encrypted.
  expect(getDb().prepare('SELECT status, session_encrypted FROM cloud_sign_ins').all())
    .toMatchObject([{ status: 'active', session_encrypted: expect.not.stringMatching(/temporary|token-alice/) }]);
});

function chatSignInLink(first: { data?: unknown }) {
  if (!first.data || typeof first.data !== 'object' || !('url' in first.data) || typeof first.data.url !== 'string') {
    throw new Error('Missing sign-in link');
  }
  return new URL(first.data.url);
}

it.skipIf(process.platform === 'win32')('offers local Google sign-in in chat and launches only after one same-origin confirmation', async () => {
  const request = globalThis.fetch;
  const { shop, blog, login, token, ctx } = fixture();
  installGoogleLoginFixture();
  recordMcpClient({ name: 'codex' });
  const first = await login(shop.name);
  expect(first).toMatchObject({
    ok: true, data: { status: 'waiting', project: 'shop', provider: 'cloudrun' },
    agentInstruction: { action: 'ask_user' },
  });
  const page = chatSignInLink(first);
  const html = await (await request(page)).text();
  expect(html).toContain('Sign in to Google Cloud · shop');
  expect(html).toContain('Sign in with Google');
  const action = html.match(/<form[^>]*action="([^"]+)"/)?.[1];
  if (!action) throw new Error('Missing Google sign-in form');
  const start = new URL(action, page);
  expect(start.origin).toBe(page.origin);
  expect((await request(start)).status).toBe(405);
  expect((await request(start, { method: 'POST', headers: { origin: 'https://example.org' } })).status).toBe(403);
  expect((await request(new URL('/callback?code=fake', page))).status).toBe(404);
  expect(existsSync(join(directory, 'observed'))).toBe(false);
  const confirm = () => request(start, { method: 'POST', headers: { origin: page.origin } });
  const responses = await Promise.all([confirm(), confirm()]);
  expect(responses.map(r => r.status).sort()).toEqual([200, 409]);
  const done = await Promise.all(responses.map(r => r.text()));
  expect(done.join('')).toContain('alice@example.org');
  expect(existsSync(readFileSync(join(directory, 'observed'), 'utf8'))).toBe(false);
  const result = await login(shop.id);
  expect(result).toMatchObject({ ok: true, data: { status: 'signed_in', account: 'alice@example.org' } });
  expect(JSON.stringify([first, html, done, result])).not.toMatch(/token-alice|temporary|fake/);
  expect(ctx.repos.projects.findById(blog.id)?.policies['localLogin.cloudrun']).toBeUndefined();
  resetGoogleLogins();
  expect(await token(shop.name)).toBe('token-alice-cli');
});

it.skipIf(process.platform === 'win32')('cancels an in-progress local account switch on logout and removes the temporary Google login', async () => {
  const request = globalThis.fetch;
  const { shop, login, answer, ctx } = fixture();
  answer('bob');
  expect((await login(shop.id)).ok).toBe(true);
  installGoogleLoginFixture();
  recordMcpClient({ name: 'codex' });
  writeFileSync(join(directory, 'gcloud'), `#!/bin/sh
echo temporary > application_default_credentials.json
printf '%s' "$PWD" > "${directory}/observed"
exec /bin/sleep 10
`, { mode: 0o700 });
  const page = chatSignInLink(await login(shop.name));
  const pending = request(page.href.replace('/connect/', '/start/'), {
    method: 'POST', headers: { origin: page.origin },
  }).then(response => response.ok, () => false);
  const observed = join(directory, 'observed');
  await vi.waitFor(() => expect(existsSync(observed)).toBe(true));
  const temporary = readFileSync(observed, 'utf8');
  expect((await login(shop.id, { action: 'logout' })).ok).toBe(true);
  await vi.waitFor(() => expect(existsSync(temporary)).toBe(false));
  expect(await pending).toBe(false);
  expect(projectGoogleLogin(ctx, ctx.repos.projects.findById(shop.id))).toEqual({ status: 'not_signed_in', accountSelected: true });
  expect(getDb().prepare('SELECT * FROM cloud_sign_ins').all()).toHaveLength(0);
});

it('settles an account switch cancelled while its local listener is binding', async () => {
  const openBrowser = vi.fn();
  const remember = { key: 'choose:binding', save: vi.fn() };
  const attempt = signInToAzure({ context: { project: 'shop' }, remember, openBrowser, waitMs: 0 });
  azureSignIns.forget({ project: 'shop', key: remember.key });
  await expect(attempt).resolves.toMatchObject({ status: 'failed', message: expect.stringMatching(/cancelled/) });
  expect(openBrowser).not.toHaveBeenCalled();
  expect(remember.save).not.toHaveBeenCalled();
});

it.each(['aws', 'azure'])('rejects a late %s account switch after signing out of the project', async provider => {
  const request = globalThis.fetch;
  const { shop, ctx, login } = fixture();
  const identity = provider === 'aws' ? 'arn:aws:iam::123456789012:user/alice' : JSON.stringify(['t1', 'alice']);
  ctx.repos.projects.updatePolicies(shop.id, () => ({
    ['localLogin.' + provider]: ctx.secretStore.encryptObject({ projectId: shop.id, provider, identity }),
  }));
  recordMcpClient({ name: 'codex' });
  const page = chatSignInLink(await login(shop.id, { provider }));
  const start = await request(page.href.replace('/connect/', '/start/'), { redirect: 'manual' });
  const destination = start.headers.get('location');
  if (!destination) throw new Error('Expected sign-in redirect');
  const state = new URL(destination).searchParams.get('state');
  if (!state) throw new Error('Missing sign-in state');
  expect((await login(shop.id, { provider, action: 'logout' })).ok).toBe(true);
  const callback = new URL(provider === 'aws' ? '/oauth/callback' : '/', page);
  callback.searchParams.set('state', state);
  callback.searchParams.set('code', 'late');
  await expect(request(callback)).rejects.toThrow();
  await expect(request(page)).rejects.toThrow();
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

it('does not start an installed Google login from a non-interactive agent shell', async () => {
  const { shop, login } = fixture();
  installGoogleLoginFixture();
  simulateTerminal(false);
  expect(await login(shop.name)).toMatchObject({
    ok: false, error: { message: requestingAgent.NON_INTERACTIVE_AGENT_CLI_MESSAGE },
  });
  expect(existsSync(join(directory, 'observed'))).toBe(false);
});

it('invalidates overlapping Google account switches on sign-out even when the older reply arrives first', async () => {
  const { shop, login, answer, browser, ctx } = fixture();
  answer('alice');
  expect((await login(shop.id)).ok).toBe(true);
  const old = Promise.withResolvers<void>();
  const recent = Promise.withResolvers<void>();
  for (const attempt of [old, recent]) {
    browser.mockImplementationOnce(async options => {
      await attempt.promise;
      if (!options.accept) throw new Error('Missing account check');
      await options.accept('token-bob-stale', 3600, undefined, { clientId: 'test', refreshToken: 'test' });
      return 'token-bob-stale';
    });
  }
  const first = login(shop.id);
  await vi.waitFor(() => expect(browser).toHaveBeenCalledTimes(2));
  const second = login(shop.id);
  await vi.waitFor(() => expect(browser).toHaveBeenCalledTimes(3));
  expect((await login(shop.id, { action: 'logout' })).ok).toBe(true);
  old.resolve();
  const olderResult = await first;
  recent.resolve();
  expect((await second).ok).toBe(false);
  expect(olderResult.ok).toBe(false);
  expect(projectGoogleLogin(ctx, ctx.repos.projects.findById(shop.id))).toEqual({ status: 'not_signed_in', accountSelected: true });
  expect(getDb().prepare('SELECT * FROM cloud_sign_ins').all()).toHaveLength(0);
});

it('does not launch a local Google browser from an SSH session without a registered client', async () => {
  const { shop, login } = fixture();
  installGoogleLoginFixture();
  recordMcpClient({ name: 'codex' });
  vi.stubEnv('SSH_CONNECTION', '10.0.0.1 51000 10.0.0.2 22');
  expect(await login(shop.id)).toMatchObject({ ok: false, error: { message: expect.stringContaining('SSH') } });
  expect(existsSync(join(directory, 'observed'))).toBe(false);
});

it.skipIf(process.platform === 'win32')('cleans up an interrupted gcloud sign-in without changing the project account', async () => {
  const { ctx, shop, login } = fixture();
  simulateTerminal(true);
  vi.mocked(google.configuredGoogleOAuthClient).mockReturnValue(undefined);
  vi.stubEnv('PATH', directory);
  writeFileSync(join(directory, 'gcloud'), `#!/bin/sh
echo temporary > application_default_credentials.json
printf '%s' "$PWD" > "${directory}/observed"
exec /bin/sleep 10
`, { mode: 0o700 });
  // Deliver termination only to the login we started, never to the test runner.
  const keepAlive = () => {};
  process.on('SIGTERM', keepAlive);
  const existing = process.listeners('SIGTERM');
  try {
    const pending = login(shop.id);
    await vi.waitFor(() => expect(existsSync(join(directory, 'observed'))).toBe(true));
    const dir = readFileSync(join(directory, 'observed'), 'utf8');
    const handlers = process.listeners('SIGTERM').filter(fn => !existing.includes(fn));
    expect(handlers).toHaveLength(1);
    handlers[0]!('SIGTERM');
    handlers[0]!('SIGTERM');
    expect((await pending).ok).toBe(false);
    expect(existsSync(dir)).toBe(false);
    expect(process.listeners('SIGTERM')).toEqual(existing);
    expect(ctx.repos.projects.findById(shop.id)?.policies['localLogin.cloudrun']).toBeUndefined();
  } finally {
    process.off('SIGTERM', keepAlive);
  }
});

it('keeps the first completed choice if an older browser tab finishes later', async () => {
  const { shop, login, token, browser, answer } = fixture();
  let finish!: () => void;
  const wait = new Promise<void>(resolve => { finish = resolve; });
  browser.mockImplementationOnce(async options => {
    await wait;
    await options.accept!('token-old-login', 3600);
    return 'token-old-login';
  });
  const old = login(shop.id);
  await vi.waitFor(() => expect(browser).toHaveBeenCalledOnce());
  answer('alice');
  expect((await login(shop.id)).ok).toBe(true);
  finish();
  expect((await old).ok).toBe(false);
  expect(await token(shop.name)).toBe('token-alice-first');
});

it.each(['aws', 'azure'])('picks up the pending %s login when the agent retries', async provider => {
  const { login, shop, blog } = fixture();
  const options = { openBrowser: vi.fn(), waitMs: 1 };
  const aws = awsLogin.signInToAws;
  const azure = azureLogin.signInToAzure;
  vi.spyOn(awsLogin, 'signInToAws').mockImplementation(params => aws({ ...params, ...options }));
  vi.spyOn(azureLogin, 'signInToAzure').mockImplementation(params => azure({ ...params, ...options }));
  const first = await login(shop.name, { provider });
  expect(first).toMatchObject({ ok: true, data: { status: 'waiting' } });
  const other = await login(blog.name, { provider });
  expect(other.data).not.toEqual(first.data);
  expect((await login(shop.id, { provider })).data).toEqual(first.data);
  expect(options.openBrowser).toHaveBeenCalledTimes(2);
});

it('recovers an unreadable project choice through a fresh login without using another account', async () => {
  const { ctx, shop, token, login, answer, browser } = fixture();
  ctx.repos.projects.updatePolicies(shop.id, () => ({ 'localLogin.cloudrun': 'corrupt' }));
  await expect(token(shop.name)).rejects.toThrow(/action="login"/);
  expect(browser).not.toHaveBeenCalled();
  answer('alice');
  expect((await login(shop.id)).ok).toBe(true);
  expect(await token(shop.name)).toBe('token-alice-first');
});

it.skipIf(process.platform === 'win32')('distinguishes missing gcloud from a sign-in that did not produce credentials', async () => {
  const { shop, login } = fixture();
  simulateTerminal(true);
  vi.mocked(google.configuredGoogleOAuthClient).mockReturnValue(undefined);
  vi.stubEnv('PATH', directory);
  expect(JSON.stringify(await login(shop.id))).toContain('install the Google Cloud CLI');
  writeFileSync(join(directory, 'gcloud'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const failed = await login(shop.id);
  expect(failed.ok).toBe(false);
  expect(JSON.stringify(failed)).toContain('sign-in did not finish');
  expect(JSON.stringify(failed)).not.toContain('install the Google Cloud CLI');
});

it('returns a project-context link in chat without opening a browser for MCP coding agents, then reports completion', async () => {
  const { ctx, shop, login, token } = fixture();
  ctx.repos.projects.update(shop.id, { gitRemoteUrl: 'https://github.com/acme/shop.git' });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.spyOn(google, 'configuredGoogleOAuthClient').mockReturnValue({ clientId: 'test-client' });
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
    const target = String(url);
    if (target === 'https://oauth2.googleapis.com/token') {
      return Response.json({ access_token: 'token-alice-chat', refresh_token: 'refresh-alice-chat', expires_in: 3600 });
    }
    if (target.endsWith('/userinfo')) {
      return Response.json({ id: 'google-42', email: 'alice@acme.org', verified_email: true });
    }
    return realFetch(url, init);
  }));
  recordMcpClient({ name: 'claude-code' });
  vi.stubEnv('SSH_CONNECTION', '10.0.0.1 51000 10.0.0.2 22');

  const first = await login(shop.name);
  expect(first).toMatchObject({
    ok: true,
    data: { status: 'waiting', project: 'shop', provider: 'cloudrun', url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/connect\//) },
    agentInstruction: { action: 'ask_user' },
  });
  const url = (first.data as { url: string; message: string }).url;
  const port = new URL(url).port;
  expect((first.data as { message: string }).message).toContain(`ssh -L ${port}:127.0.0.1:${port}`);

  // The link opens Hypervibe's project context page before redirecting to Google.
  const pageHtml = await (await realFetch(url)).text();
  expect(pageHtml).toContain('Sign in to Google Cloud · shop');
  expect(pageHtml).toContain('Claude Code');
  expect(pageHtml).toContain('shop (acme/shop)');
  const redirect = await realFetch(url.replace('/connect/', '/start/'), { redirect: 'manual' });
  expect(redirect.status).toBe(302);
  const auth = new URL(redirect.headers.get('location')!);
  const callback = new URL(auth.searchParams.get('redirect_uri')!);
  callback.searchParams.set('state', auth.searchParams.get('state')!);
  callback.searchParams.set('code', 'ok');
  expect((await realFetch(callback.toString())).status).toBe(200);

  // Follow-up login call reports completion once instead of starting a second sign-in.
  expect(await login(shop.name)).toMatchObject({ ok: true, data: { status: 'signed_in', account: 'alice@acme.org' } });
  expect(await token(shop.name)).toBe('token-alice-chat');

  // After completion was reported, a fresh login call starts a new switch link.
  const switchCall = await login(shop.name);
  expect(switchCall).toMatchObject({ ok: true, data: { status: 'waiting', project: 'shop' } });
  expect((switchCall.data as { url: string }).url).not.toBe(url);
});

it('surfaces a waiting sign-in link with expected account when a mid-command Google token needs re-auth under MCP', async () => {
  const { ctx, shop, login } = fixture();
  ctx.repos.projects.update(shop.id, { gitRemoteUrl: 'https://github.com/acme/shop.git' });
  // Seed a chosen Google account whose saved sign-in is gone (signed out or expired).
  ctx.repos.projects.updatePolicies(shop.id, () => ({
    'localLogin.cloudrun': ctx.secretStore.encryptObject({ projectId: shop.id, provider: 'cloudrun', identity: 'google-42', account: 'alice@acme.org' }),
  }));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.spyOn(google, 'configuredGoogleOAuthClient').mockReturnValue({ clientId: 'test-client' });
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
    const target = String(url);
    if (target === 'https://oauth2.googleapis.com/token') {
      return Response.json({ access_token: 'token-alice-reauth', refresh_token: 'refresh-alice-2', expires_in: 3600 });
    }
    if (target.endsWith('/userinfo')) {
      return Response.json({ id: 'google-42', email: 'alice@acme.org', verified_email: true });
    }
    return realFetch(url, init);
  }));
  recordMcpClient({ name: 'codex-mcp-client' });

  const command = wrapCommandHandler(async () => withProjectLogin(createCommandContext(), { project: shop.name }, async () => {
    const accessToken = await getDefaultAdminAccessToken();
    return commandSuccess({ got: accessToken.length });
  }));
  const waiting = await command({});
  expect(waiting).toMatchObject({
    ok: true,
    data: { status: 'waiting', provider: 'cloudrun', project: 'shop', account: 'alice@acme.org', url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/connect\//) },
    agentInstruction: { action: 'ask_user' },
  });
  const url = (waiting.data as { url: string }).url;
  const pageHtml = await (await realFetch(url)).text();
  expect(pageHtml).toContain('Codex');
  expect(pageHtml).toContain('shop (acme/shop)');
  expect(pageHtml).toContain('alice@acme.org');
  const redirect = await realFetch(url.replace('/connect/', '/start/'), { redirect: 'manual' });
  const auth = new URL(redirect.headers.get('location')!);
  expect(auth.searchParams.get('login_hint')).toBe('alice@acme.org');
  const callback = new URL(auth.searchParams.get('redirect_uri')!);
  callback.searchParams.set('state', auth.searchParams.get('state')!);
  callback.searchParams.set('code', 'ok');
  expect((await realFetch(callback.toString())).status).toBe(200);

  // Retrying the same command now succeeds immediately using the completed sign-in.
  expect(await command({})).toMatchObject({ ok: true, data: { got: 'token-alice-reauth'.length } });
  void login;
});

it('does not auto-open a browser for MCP coding agents on AWS, Azure or GitHub, while keeping auto-open for the desktop companion', async () => {
  const { ctx, shop } = fixture();
  vi.unstubAllGlobals();
  ctx.repos.projects.updatePolicies(shop.id, () => ({
    'localLogin.aws': ctx.secretStore.encryptObject({
      projectId: shop.id, provider: 'aws', identity: 'arn:aws:iam::123456789012:user/alice', account: 'user/alice · 123456789012',
    }),
  }));

  // Coding agent over MCP: no browser opened, immediate waiting link with expected account.
  recordMcpClient({ name: 'antigravity-client' });
  const openedAgent = vi.fn();
  const awsWaiting = await withProjectLogin(createCommandContext(), { project: shop.name }, () =>
    signInToAws({ region: 'us-east-1', context: { project: shop.name }, openBrowser: openedAgent }));
  expect(awsWaiting).toMatchObject({ status: 'waiting', project: 'shop', account: 'user/alice · 123456789012' });
  expect(openedAgent).not.toHaveBeenCalled();
  if (awsWaiting.status === 'waiting') {
    const html = await (await fetch(awsWaiting.url)).text();
    expect(html).toContain('Sign in to AWS · shop');
    expect(html).toContain('Antigravity');
    expect(html).toContain('user/alice · 123456789012');
  }

  const githubOpened = vi.fn();
  const gh = await connectGitHub({ deps: {
    openBrowser: githubOpened,
    requestCode: async () => ({ deviceCode: 'd1', userCode: 'ABCD-1234', verificationUrl: 'https://github.com/login/device', expiresAt: new Date(Date.now() + 600_000).toISOString(), intervalSeconds: 5 }),
  } });
  expect(gh).toMatchObject({ status: 'waiting', userCode: 'ABCD-1234' });
  expect(githubOpened).not.toHaveBeenCalled();

  // Desktop companion app still auto-opens on click.
  awsSignIns.clear();
  recordMcpClient({ name: 'hypervibe-companion' });
  const openedCompanion = vi.fn();
  const companionWaiting = await withProjectLogin(createCommandContext(), { project: shop.name }, () =>
    signInToAws({ region: 'us-east-1', context: { project: shop.name }, openBrowser: openedCompanion, waitMs: 1 }));
  expect(companionWaiting.status).toBe('waiting');
  expect(openedCompanion).toHaveBeenCalledOnce();
});

it('caches completed expired-ADC Google renewal under MCP so the retried command succeeds', async () => {
  const { shop } = fixture();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  const realFetch = globalThis.fetch;
  const source = join(directory, 'adc-user.json');
  writeFileSync(source, JSON.stringify({
    type: 'authorized_user', client_id: 'test', client_secret: 'secret', refresh_token: 'expired', account: 'alice@acme.org',
  }));
  vi.stubEnv('GOOGLE_APPLICATION_CREDENTIALS', source);
  vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'shop');
  vi.spyOn(UserRefreshClient.prototype, 'getAccessToken').mockRejectedValue(new Error('invalid_grant'));
  vi.spyOn(google, 'configuredGoogleOAuthClient').mockReturnValue({ clientId: 'test-client' });
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
    const target = String(url);
    if (target === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'token-adc-renewed', expires_in: 3600 });
    if (target.endsWith('/userinfo')) return Response.json({ id: 'google-42', email: 'alice@acme.org', verified_email: true });
    return realFetch(url, init);
  }));
  recordMcpClient({ name: 'claude-code' });

  const command = wrapCommandHandler(async () => withProjectLogin(createCommandContext(), { project: shop.name }, async () => {
    const accessToken = await getDefaultAdminAccessToken();
    return commandSuccess({ okLen: accessToken.length });
  }));
  const first = await command({});
  expect(first).toMatchObject({ ok: true, data: { status: 'waiting', provider: 'cloudrun', project: 'shop', account: 'alice@acme.org' } });
  const url = (first.data as { url: string }).url;
  const redirect = await realFetch(url.replace('/connect/', '/start/'), { redirect: 'manual' });
  const auth = new URL(redirect.headers.get('location')!);
  const callback = new URL(auth.searchParams.get('redirect_uri')!);
  callback.searchParams.set('state', auth.searchParams.get('state')!);
  callback.searchParams.set('code', 'ok');
  expect((await realFetch(callback.toString())).status).toBe(200);

  // Retrying succeeds immediately from the in-memory renewed session instead of issuing another link.
  expect(await command({})).toMatchObject({ ok: true, data: { okLen: 'token-adc-renewed'.length } });
});

it('keeps completed login state across intervening read-only commands and invalidates pending tabs on logout', async () => {
  const { ctx, shop, login } = fixture();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  const realFetch = globalThis.fetch;
  vi.spyOn(google, 'configuredGoogleOAuthClient').mockReturnValue({ clientId: 'test-client' });
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
    const target = String(url);
    if (target === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'token-alice-1', refresh_token: 'r1', expires_in: 3600 });
    if (target.endsWith('/userinfo')) return Response.json({ id: 'google-42', email: 'alice@acme.org', verified_email: true });
    return realFetch(url, init);
  }));
  recordMcpClient({ name: 'claude-code' });

  const started = await login(shop.name);
  const url = (started.data as { url: string }).url;
  const redirect = await realFetch(url.replace('/connect/', '/start/'), { redirect: 'manual' });
  const auth = new URL(redirect.headers.get('location')!);
  const callback = new URL(auth.searchParams.get('redirect_uri')!);
  callback.searchParams.set('state', auth.searchParams.get('state')!);
  callback.searchParams.set('code', 'ok');
  expect((await realFetch(callback.toString())).status).toBe(200);

  // An intervening command resolving withProjectLogin does not erase the unreported completion.
  withProjectLogin(createCommandContext(), { project: shop.name }, () => {
    expect(projectGoogleLogin(ctx, ctx.repos.projects.findById(shop.id))).toEqual({ status: 'signed_in', account: 'alice@acme.org' });
  });
  expect(await login(shop.name)).toMatchObject({ ok: true, data: { status: 'signed_in', account: 'alice@acme.org' } });

  // Logout while a mid-command re-auth page is pending invalidates that page so it cannot re-sign in.
  const commands = createCommandRegistry(createCommandContext());
  expect((await commands.execute('hv_connections', { action: 'logout', project: shop.name, provider: 'cloudrun' })).ok).toBe(true);
  const reauth = await wrapCommandHandler(async () => withProjectLogin(createCommandContext(), { project: shop.name }, async () => {
    await getDefaultAdminAccessToken();
    return commandSuccess({});
  }))({});
  expect(reauth).toMatchObject({ ok: true, data: { status: 'waiting', provider: 'cloudrun' } });
  const staleUrl = (reauth.data as { url: string }).url;
  expect((await commands.execute('hv_connections', { action: 'logout', project: shop.name, provider: 'cloudrun' })).ok).toBe(true);
  await expect(realFetch(staleUrl)).rejects.toThrow();
  expect(getDb().prepare('SELECT * FROM cloud_sign_ins').all()).toHaveLength(0);
});
