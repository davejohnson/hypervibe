import { z } from 'zod';
import { GoogleAuth } from 'google-auth-library';
import { operatorLogin } from '../../../lib/operator-login.js';
import { providerRegistry } from '../../../domain/registry/provider.registry.js';
import { GCP_PROJECT_ID_PATTERN, gcpCredentialsMatchProject } from '../../../domain/services/gcp-environment-target.js';
import { readGcpProjectLifecycle } from './gcp-project-removal.client.js';
import { GoogleRecaptcha, RecaptchaServiceDisabled } from './recaptcha.client.js';
import { recaptchaApiSetupGuidance, recaptchaProvider, scopedRecaptchaProject } from '../../../domain/spec/recaptcha.js';

const serviceAccount = z.object({ type: z.literal('service_account'), project_id: z.string().regex(GCP_PROJECT_ID_PATTERN),
  client_email: z.email(), private_key: z.string().min(1) });
const credentialTypes = z.union([z.object({ authMode: z.literal('default') }).strict(), serviceAccount]);
const authentication = z.unknown().transform((input, ctx) => {
  const parsed = credentialTypes.safeParse(input);
  if (parsed.success) return parsed.data;
  ctx.addIssue({ code: 'custom', message: 'Use the app’s Google sign-in, Google Application Default Credentials or a private reference to a Google service-account JSON file.' });
  return z.NEVER;
});
export type RecaptchaToken = { token: string; quotaProject?: string };

/** A saved service account is explicit. Personal access follows the app's Google sign-in. */
export async function recaptchaAccessToken(saved: unknown, projectId: string): Promise<RecaptchaToken> {
  const parsed = authentication.safeParse(saved);
  if (!parsed.success || !GCP_PROJECT_ID_PATTERN.test(projectId)) throw new Error('Select a valid Google reCAPTCHA project connection.');
  const native = 'type' in parsed.data ? parsed.data : undefined;
  if (native && !gcpCredentialsMatchProject({ projectId, credentials: JSON.stringify(native) }, projectId)) throw new Error('The Google service account does not belong to the selected project.');
  const selected = native ? undefined : operatorLogin('cloudrun')?.googleToken;
  if (selected) return { token: await selected(false), quotaProject: projectId };
  const auth = new GoogleAuth({ projectId, scopes: ['https://www.googleapis.com/auth/cloud-platform'], ...(native && { credentials: native }) });
  const token = await auth.getAccessToken();
  if (!token) throw new Error('Google did not return an access token.');
  return native ? { token } : { token, quotaProject: projectId };
}

providerRegistry.register({
  metadata: { name: recaptchaProvider, displayName: 'Google reCAPTCHA', category: 'security',
    credentialsSchema: authentication, credentials: { supportsNativeCliAuth: true },
    maturity: { integration: { connection: { status: 'live-unverified', access: 'read', summary: 'Checks the selected Google project and its reCAPTCHA key inventory.' } } } },
  factory: saved => ({
    async verify(scope?: string) {
      const project = scopedRecaptchaProject(scope);
      if (!scope || !project) return { success: false, error: 'Select the repository and Google project for this reCAPTCHA connection.' };
      try {
        const { token, quotaProject } = await recaptchaAccessToken(saved, project);
        const request: typeof fetch = (url, options) => {
          const headers = new Headers(options?.headers);
          if (quotaProject) headers.set('x-goog-user-project', quotaProject);
          return fetch(url, { ...options, headers, redirect: 'error', signal: options?.signal ?? AbortSignal.timeout(30_000) });
        };
        const current = await readGcpProjectLifecycle(request, token, project);
        if (current.state !== 'active') return { success: false, error: 'Google did not confirm access to the selected active project. Check the project and resourcemanager.projects.get permission.' };
        await new GoogleRecaptcha(project, current.projectNumber, token, request).list();
        return { success: true };
      } catch (error) {
        return { success: false, error: error instanceof RecaptchaServiceDisabled ? error.message + ' ' + recaptchaApiSetupGuidance('<app>', { scope }) :
          'Google could not verify reCAPTCHA access. Check the app’s Google sign-in, selected project and permission to list keys.' };
      }
    },
  }),
});
