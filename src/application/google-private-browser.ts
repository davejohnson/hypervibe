import { setTimeout as sleep } from 'node:timers/promises';
import { GcpBootstrapClient } from '../adapters/providers/gcp/gcp-bootstrap.client.js';
import { currentGoogleLogin } from '../adapters/providers/gcp/google-operator-login.js';
import { clientGrantId, privateClients, retainsClientTarget, savedPrivateClients } from '../adapters/providers/gcp/google-private-clients.js';
import { browserTarget, iapAccessKey, iapMembership, iapPreparation, observeBrowserAccess } from '../adapters/providers/gcp/google-private-browser.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import { PREVIEW_AUTHORIZATION, type SetupAuthorization } from '../domain/plan/setup-authorization.js';
import type { EnvironmentSpec } from '../domain/spec/spec.schema.js';
import { getGcpProjectSetupContribution, runGcpProjectSetup } from '../domain/services/gcp-project-setup.service.js';
import { getCloudPreparation } from '../domain/services/cloud-prepare.js';
import { canonicalJsonSha256 } from '../lib/canonical-json.js';
import { operatorLogin } from '../lib/operator-login.js';
import { googleAccessTarget } from './cloud-login.js';
import type { CommandContext } from './context.js';
import { HvError } from './results.js';

export function browserAccessBlocker(environment: Environment, projectId: string, region: string, desired?: EnvironmentSpec) {
  const services = environment.platformBindings.services;
  const existing = new Map(Object.entries(services && typeof services === 'object' ? services : {}));
  for (const [name, service] of Object.entries(desired?.services ?? {})) {
    if (!service.gcpIap) continue;
    if (!existing.get(name)?.resourceUid || !getGcpProjectSetupContribution(environment.projectId, projectId, 'iap-api')
        ?.resources['google_project_service_identity.iap_googleapis_com']) {
      return 'First deploy ' + name + ' privately and review hv_connections action="prepare" provider="cloudrun" iapAccess="prepare" for this project, environment and service.';
    }
  }
  for (const [name, binding] of existing) {
    if (typeof binding?.serviceId !== 'string') continue;
    const web = desired?.services[name];
    const clients = getGcpProjectSetupContribution(environment.projectId, projectId, clientGrantId(region, binding.serviceId));
    if (clients && Object.keys(clients.resources).length &&
        !retainsClientTarget(clients, web, web?.gcpIapClients && existing.get(web.gcpIapClients.worker), binding.resourceUid)) {
      return 'Revoke private client access for ' + name + ' with hv_connections iapAccess="revoke-clients" before changing its client, worker or health path.';
    }
    if (web?.gcpIap) continue;
    const grant = getGcpProjectSetupContribution(environment.projectId, projectId, iapAccessKey(region, binding.serviceId));
    if (grant && Object.keys(grant.resources).length) {
      return 'Revoke the Google browser grant for ' + name + ' with hv_connections iapAccess="revoke" before removing browser access or the service.';
    }
  }
}

export async function preparePrivateBrowser(ctx: CommandContext, project: string, environment: string,
  service: string, action: 'prepare' | 'grant' | 'revoke' | 'grant-clients' | 'revoke-clients', authorization: SetupAuthorization = PREVIEW_AUTHORIZATION) {
  const { owner, projectId, declared, selected } = googleAccessTarget(ctx, project, environment);
  const web = declared?.services[service];
  const adding = action === 'grant' || action === 'grant-clients';
  const setup = action === 'prepare';
  if (!selected || !declared?.hosting.gcpProjectId || ((adding || setup) && (web?.workloadKind !== 'web' || web.public !== false
      || (adding && !web.gcpIap) || declared.googleHttpsLoadBalancer))) {
    throw new HvError('VALIDATION', 'Select a deployed private Cloud Run web service. Enable gcpIap before granting browser access.');
  }
  const target = browserTarget(selected.platformBindings, projectId, declared.hosting.region ?? 'us-central1', service);
  const retained = (key: string) => getGcpProjectSetupContribution(owner.id, projectId, key);
  const preparation = getCloudPreparation(owner, 'cloudrun', projectId);
  const deploy = preparation?.deployServiceAccountEmail;
  if (!deploy || !retained('bootstrap')?.resources['google_project.hypervibe']) {
    throw new HvError('VALIDATION', 'Use the original Hypervibe setup for this Google project.');
  }
  const login = operatorLogin('cloudrun', owner.name);
  if (!login?.googleToken || !login.identity) throw new HvError('VALIDATION', 'Sign in to Google for this project first.');
  const token = await login.googleToken(false);
  const client = new GcpBootstrapClient({ accessToken: token, sleep,
    fetch: (url, init) => fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(15_000) }) });
  const account = await client.getAuthenticatedUserEmail(login.identity);
  const google = await client.getProject(projectId);
  const number = google?.name.match(/^projects\/(\d+)$/)?.[1];
  if (!account || !/^[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+$/.test(account) || !number || google?.projectId !== projectId
      || google.state !== 'ACTIVE' || !/^(organizations|folders)\/\d+$/.test(google.parent ?? '')) {
    throw new HvError('VALIDATION', 'Google must confirm the signed-in person and an active project in a Google organization.');
  }
  if (action === 'grant-clients' && !web?.gcpIapClients) {
    throw new HvError('VALIDATION', 'Set gcpIapClients on the private web service before reviewing client access.');
  }
  const bindings = selected.platformBindings.services;
  const clients = action === 'revoke-clients' ? savedPrivateClients(target, number, retained(clientGrantId(target.region, target.binding.serviceId)))
    : action === 'grant-clients' && web?.gcpIapClients ? privateClients(target, number, web,
    new Map(Object.entries(bindings && typeof bindings === 'object' ? bindings : {})).get(web.gcpIapClients.worker),
    preparation?.runtimeServiceAccountEmail) : undefined;
  const observe = async () => {
    if (clients) {
      const actual = await clients.observe(token, adding);
      return { present: actual.client || actual.worker, matches: actual.client === adding && actual.worker === adding };
    }
    const present = await observeBrowserAccess(token, target, number, account, setup ? 'prepare' : adding ? 'grant' : 'revoke');
    return { present, matches: present === adding };
  };
  const { present } = await observe();
  const grant = clients ?? iapMembership(target, account, false);
  const existing = retained(grant.id);
  const owned = Boolean(existing && Object.keys(existing.resources).length);
  if (!setup && existing && owned && (clients
    ? canonicalJsonSha256(existing.files) !== canonicalJsonSha256(clients.configuration.files)
      || canonicalJsonSha256(Object.keys(existing.resources).sort()) !== canonicalJsonSha256(Object.keys(clients.configuration.resources).sort())
    : canonicalJsonSha256(existing) !== canonicalJsonSha256(grant.configuration))) {
    throw new HvError('VALIDATION', 'The saved access targets a different account, service or client. Keep its grant in place.');
  }
  if (!setup && !owned && (present || !adding)) {
    throw new HvError('VALIDATION', 'This permission is not managed by Hypervibe. It will not be adopted or removed.');
  }
  const refreshed = googleAccessTarget(ctx, project, environment);
  if (!login.isCurrent?.() || currentGoogleLogin(login)?.token !== token ||
      refreshed.owner.id !== owner.id || refreshed.selected?.id !== selected.id || refreshed.projectId !== projectId ||
      canonicalJsonSha256(refreshed.selected.platformBindings) !== canonicalJsonSha256(selected.platformBindings) ||
      canonicalJsonSha256(refreshed.declared) !== canonicalJsonSha256(declared)) {
    throw new HvError('VALIDATION', 'The Google sign-in changed. Review browser access again.');
  }
  const contribution = setup ? { id: 'iap-api', configuration: iapPreparation(projectId, deploy) }
    : { id: grant.id, configuration: adding ? grant.configuration : iapMembership(target, account, true).configuration };
  const result = await runGcpProjectSetup({
    projectId: owner.id, projectName: owner.name, gcpProjectId: projectId, contribution,
    authenticationScope: canonicalJsonSha256({ operator: login.identity, number, environment: selected.id, target, action,
      ...(clients && { clients: clients.configuration }) }),
    auth: { env: { GOOGLE_OAUTH_ACCESS_TOKEN: token, GOOGLE_PROJECT: projectId }, redact: [token] },
    ...(!setup && !adding && { allowDestroyAddresses: Object.keys(grant.configuration.resources) }),
    authorization,
    authorizationPolicy: 'browser_only',
    verifyBrowserAccess: async () => setup ? await client.getServiceState(projectId, 'iap.googleapis.com') === 'ENABLED'
      : (await observe()).matches,
  });
  if (!result.success) throw new HvError('PROVIDER_ERROR', result.error ?? 'Google browser access setup failed.');
  const subject = owner.name + ' / ' + environment + ' / ' + service;
  if (authorization.mode === 'preview') {
    if (!result.planId) throw new HvError('PROVIDER_ERROR', 'Google browser setup did not return a saved review.');
    const message = setup ? 'Prepare Google sign-in for ' + subject + ' in ' + projectId + '? This enables the Identity-Aware Proxy API and its Google identity. It grants no browser access.'
      : clients ? (adding ? 'Allow desktop sign-in and worker health checks for ' : 'Remove desktop sign-in and worker health checks for ')
        + subject + ' in ' + projectId + '? Google access is still required. ' + (adding ? 'Confirm this is your desktop client. Hypervibe cannot verify its type. ' : '') + clients.clientId
        + '. The health check covers ' + clients.path + ' for every service using ' + clients.runtime + '.'
      : (adding ? 'Allow the signed-in Google account to open ' : 'Remove the signed-in Google account’s direct access to ')
        + subject + ' in ' + projectId + '? Other Google permissions and the app’s own sign-in stay in place.';
    return { projectId, cloudTarget: { provider: 'gcp' as const, projectId }, message, planId: result.planId, htmlPath: result.htmlPath, actions: result.actions };
  }
  return { projectId, applied: true as const, action, service, environment };
}
