import { setTimeout as sleep } from 'node:timers/promises';
import { GcpBootstrapClient } from '../adapters/providers/gcp/gcp-bootstrap.client.js';
import { gcpProjectResourceKey } from '../adapters/providers/gcp/tofu/gcp-setup.backend.js';
import type { Project } from '../domain/entities/project.entity.js';
import {
  isConfirmedAuthorization,
  PREVIEW_AUTHORIZATION,
  type SetupAuthorization,
} from '../domain/plan/setup-authorization.js';
import { getDefaultAdminAccessToken } from '../domain/services/cloud-prepare.execute.js';
import { runGcpProjectSetup } from '../domain/services/gcp-project-setup.service.js';
import { scopedRecaptchaProject } from '../domain/spec/recaptcha.js';
import { HvError } from './results.js';

const service = 'recaptchaenterprise.googleapis.com';

export async function prepareRecaptchaApi(
  project: Project,
  scope: string,
  authorization: SetupAuthorization = PREVIEW_AUTHORIZATION
) {
  const gcpProjectId = scopedRecaptchaProject(scope)!;
  const confirming = isConfirmedAuthorization(authorization);
  const token = await getDefaultAdminAccessToken();
  const google = new GcpBootstrapClient({
    accessToken: token, sleep,
    fetch: (url, init) => fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(30_000) }),
  });
  const target = await google.getProject(gcpProjectId);
  if (!target || target.state !== 'ACTIVE') throw new HvError('VALIDATION', 'Google did not confirm the selected project is active.');
  const observeRecaptchaApiEnabled = async () => {
    const state = await google.getServiceState(gcpProjectId, service);
    if (state !== 'ENABLED' && state !== 'DISABLED') throw new HvError('PROVIDER_ERROR', 'Google did not confirm whether the reCAPTCHA API is enabled.');
    return state === 'ENABLED';
  };
  if (!confirming && await observeRecaptchaApiEnabled()) return { gcpProjectId, enabled: true as const };

  const name = gcpProjectResourceKey(service);
  const address = 'google_project_service.' + name;
  const setup = await runGcpProjectSetup({
    projectId: project.id, projectName: project.name, gcpProjectId, authenticationScope: scope + ':' + target.name,
    auth: { env: { GOOGLE_OAUTH_ACCESS_TOKEN: token, GOOGLE_PROJECT: gcpProjectId }, redact: [token] },
    contribution: { id: 'recaptcha-api', configuration: {
      files: {
        'provider.tf.json': { provider: { google: [{ project: gcpProjectId }], 'google-beta': [{ project: gcpProjectId }] } },
        'recaptcha-api.tf.json': { resource: { google_project_service: { [name]: { project: gcpProjectId, service, disable_on_destroy: false } } } },
      },
      resources: { [address]: { actionId: 'project-setup:' + address, kind: 'project', name: 'Enable the Google reCAPTCHA API' } },
    } },
    authorization,
    authorizationPolicy: 'browser_only',
    observeRecaptchaApiEnabled,
  });
  if (!setup.success) throw new HvError('PROVIDER_ERROR', setup.error ?? 'Google reCAPTCHA API setup failed.');
  if (!confirming) return { gcpProjectId, planId: setup.planId, htmlPath: setup.htmlPath, actions: setup.actions };
  return { gcpProjectId, enabled: true as const };
}
