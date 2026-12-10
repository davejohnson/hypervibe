import { z } from 'zod';
import { fetchWithRetry } from '../../../utils/fetch-retry.js';
import { googleOperatorSchema, type GoogleProjectOperator } from '../../../domain/spec/project-engine-state.js';
import { ciReleaseIdentity } from './tofu/gcp-ci.backend.js';

export async function readGoogleProjectOperator(project: string, number: string, deployment: string, runtime: string | undefined, token: string, read: typeof fetch = fetchWithRetry) {
  if (!runtime || deployment === runtime || deployment === ciReleaseIdentity(project) || runtime === ciReleaseIdentity(project)) {
    throw new Error('Google project state requires distinct deployment, runtime and GitHub release service accounts.');
  }
  const headers = {Authorization: 'Bearer ' + token};
  const account = async (email: string) => {
    if (!email.endsWith('@' + project + '.iam.gserviceaccount.com')) throw new Error('The Google identity belongs to a different project.');
    const name = 'projects/' + project + '/serviceAccounts/' + email;
    const response = await read('https://iam.googleapis.com/v1/' + name, { headers });
    const result = response.ok && z.object({ name: z.literal(name), projectId: z.literal(project), email: z.literal(email),
      uniqueId: z.string().regex(/^[1-9][0-9]{5,29}$/), disabled: z.literal(false).optional() }).safeParse(await response.json().catch(() => null));
    if (!result || !result.success) throw new Error('Google could not verify the original deployment and runtime service account identities.');
    return { email, id: result.data.uniqueId };
  };
  const api = 'projects/' + number + '/services/iamcredentials.googleapis.com';
  const enabled = async () => {
    const response = await read('https://serviceusage.googleapis.com/v1/' + api, { headers });
    const service = response.ok && z.object({name: z.literal(api), state: z.enum(['ENABLED','DISABLED'])}).safeParse(await response.json().catch(() => null));
    if (!service || !service.success) throw new Error('Google could not verify the Service Account Credentials API for this project.');
    return service.data.state === 'ENABLED';
  };
  const [deployAccount, runtimeAccount, apiEnabled] = await Promise.all([account(deployment), account(runtime), enabled()]);
  const identities = googleOperatorSchema.parse({deployment: deployAccount, runtime: runtimeAccount});
  if (identities.deployment.id === identities.runtime.id) throw new Error('Deployment and application access must use distinct Google identities.');
  return { identities, apiEnabled };
}

export const IMPERSONATION_DENIED_PREFIX = 'Your Google sign-in could not impersonate ';

export function isImpersonationDeniedError(message: string | undefined): boolean {
  return typeof message === 'string' && message.startsWith(IMPERSONATION_DENIED_PREFIX);
}

export interface GcpImpersonationCredential {
  type: 'service_account';
  project_id: string;
  client_email: string;
  auth_mode: 'impersonation';
  service_account_unique_id: string;
}

export function parseImpersonationCredential(value: unknown): GcpImpersonationCredential | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.type !== 'service_account'
    || record.auth_mode !== 'impersonation'
    || record.private_key !== undefined
    || typeof record.project_id !== 'string'
    || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(record.project_id)
    || typeof record.client_email !== 'string'
    || !record.client_email.endsWith(`@${record.project_id}.iam.gserviceaccount.com`)
    || typeof record.service_account_unique_id !== 'string'
    || !/^[1-9][0-9]{5,29}$/.test(record.service_account_unique_id)) {
    return null;
  }
  return {
    type: 'service_account',
    project_id: record.project_id,
    client_email: record.client_email,
    auth_mode: 'impersonation',
    service_account_unique_id: record.service_account_unique_id,
  };
}

/** The exchange is for the immutable service account ID. Each fresh operation
 * requires this caller's native impersonation permission. Nothing long-lived
 * is issued to or recovered from another operator. */
export async function googleOperatorToken(operator: Pick<GoogleProjectOperator, 'deployment'>, personalToken: string, scope: string, read: typeof fetch = fetchWithRetry) {
  if (!['https://www.googleapis.com/auth/cloud-platform', 'https://www.googleapis.com/auth/siteverification'].includes(scope)) throw new Error('Unsupported Google identity scope.');
  const response = await read('https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/' + operator.deployment.id + ':generateAccessToken', {
    method: 'POST', headers: { Authorization: 'Bearer ' + personalToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({scope:[scope], lifetime:'3600s'}),
  });
  if (!response.ok) throw new Error(IMPERSONATION_DENIED_PREFIX + operator.deployment.email + '. It needs Service Account Token Creator on that deployment account.');
  const issued = z.object({accessToken: z.string().min(1), expireTime: z.iso.datetime({offset:true})}).safeParse(await response.json().catch(() => null));
  if (!issued.success || Date.parse(issued.data.expireTime) <= Date.now() + 60_000) throw new Error('Google did not return a usable project-management session.');
  return {token: issued.data.accessToken, expiresAt: Date.parse(issued.data.expireTime)};
}
