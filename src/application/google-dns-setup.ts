import { setTimeout as sleep } from 'node:timers/promises';
import { GcpBootstrapClient } from '../adapters/providers/gcp/gcp-bootstrap.client.js';
import { currentGoogleLogin } from '../adapters/providers/gcp/google-operator-login.js';
import { buildGcpPreparationConfiguration } from '../adapters/providers/gcp/tofu/gcp-setup.backend.js';
import type { SetupAuthorization } from '../domain/plan/setup-authorization.js';
import { getCloudPreparation } from '../domain/services/cloud-prepare.js';
import { getGcpProjectSetupContribution, runGcpProjectSetup } from '../domain/services/gcp-project-setup.service.js';
import { canonicalJsonSha256 } from '../lib/canonical-json.js';
import { operatorLogin } from '../lib/operator-login.js';
import { googleAccessTarget } from './cloud-login.js';
import type { CommandContext } from './context.js';
import { HvError } from './results.js';

const service = 'dns.googleapis.com';

/** Turning on the API does not authorize zone creation, adoption or record changes. */
export async function prepareGoogleDnsApi(ctx: CommandContext, project: string, environment: string, authorization: SetupAuthorization) {
  const { owner, projectId, declared, selected } = googleAccessTarget(ctx, project, environment);
  const deploy = getCloudPreparation(owner, 'cloudrun', projectId)?.deployServiceAccountEmail;
  if (!selected || declared?.hosting.gcpProjectId !== projectId || !deploy ||
      !getGcpProjectSetupContribution(owner.id, projectId, 'bootstrap')?.resources['google_project.hypervibe']) {
    throw new HvError('VALIDATION', 'Select an environment with its original Hypervibe Google project setup.');
  }
  const login = operatorLogin('cloudrun', owner.name);
  if (!login?.googleToken || !login.identity) throw new HvError('VALIDATION', 'Sign in to Google for this project first.');
  const token = await login.googleToken(false);
  const client = new GcpBootstrapClient({ accessToken: token, sleep,
    fetch: (url, init) => fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(15_000) }) });
  const account = await client.getAuthenticatedUserEmail(login.identity);
  const target = await client.getProject(projectId);
  if (!account || target?.state !== 'ACTIVE' || target.projectId !== projectId) {
    throw new HvError('VALIDATION', 'Google could not verify the selected account and active project.');
  }
  const observeApiEnabled = async () => {
    const state = await client.getServiceState(projectId, service);
    const current = googleAccessTarget(ctx, project, environment);
    if (!login.isCurrent?.() || currentGoogleLogin(login)?.token !== token || current.owner.id !== owner.id ||
        current.selected?.id !== selected.id || current.projectId !== projectId || current.declared?.hosting.gcpProjectId !== projectId) {
      throw new HvError('VALIDATION', 'The Google sign-in or project changed. Review Cloud DNS again.');
    }
    if (state !== 'ENABLED' && state !== 'DISABLED') throw new HvError('PROVIDER_ERROR', 'Google could not confirm whether Cloud DNS is enabled.');
    return state === 'ENABLED';
  };
  if (authorization.mode === 'preview' && await observeApiEnabled()) return { projectId, enabled: true as const };
  const configuration = buildGcpPreparationConfiguration({ gcpProjectId: projectId, deployServiceAccountEmail: deploy,
    enableApis: [service], grantRoles: [], runtimeGrantRoles: [], runtimeServiceAccountGrantRoles: [] });
  const result = await runGcpProjectSetup({
    projectId: owner.id, projectName: owner.name, gcpProjectId: projectId,
    contribution: { id: 'dns-api', configuration },
    authenticationScope: canonicalJsonSha256({ operator: login.identity, project: target.name, environment: selected.id, service }),
    auth: { env: { GOOGLE_OAUTH_ACCESS_TOKEN: token, GOOGLE_PROJECT: projectId }, redact: [token] },
    authorization, authorizationPolicy: 'browser_only', observeApiEnabled,
  });
  if (!result.success) throw new HvError('PROVIDER_ERROR', result.error ?? 'Cloud DNS setup failed.');
  if (authorization.mode === 'preview') {
    if (!result.actions?.some(action => action.type !== 'noop')) {
      if (await observeApiEnabled()) return { projectId, enabled: true as const };
      throw new HvError('PROVIDER_ERROR', 'The plan has no changes but Google still reports Cloud DNS is off. Check this project again.');
    }
    if (!result.planId) throw new HvError('PROVIDER_ERROR', 'Cloud DNS setup did not return a saved review.');
    const message = 'Turn on Cloud DNS in ' + projectId + '? This creates no zones and leaves live DNS and permissions unchanged.';
    return { projectId, message, planId: result.planId, htmlPath: result.htmlPath, actions: result.actions };
  }
  return { projectId, enabled: true as const };
}
