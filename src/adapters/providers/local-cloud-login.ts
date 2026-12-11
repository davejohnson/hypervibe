import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { defaultProvider } from '@aws-sdk/credential-provider-node';
import { DefaultAzureCredential } from '@azure/identity';
import { GoogleAuth } from 'google-auth-library';
import { z } from 'zod';
import type { ReportCloudTarget } from '../../domain/plan/plan-report.js';

/**
 * Who is signed in on this machine for a plan's cloud, and whether that login can see the
 * plan's target. Hypervibe makes the change as its own deployment identity, so this names the
 * person at the keyboard, not the actor.
 */
export type LocalCloudLogin =
  | { status: 'signed_in'; user: string; reachesTarget: boolean; targetName?: string }
  | { status: 'not_signed_in' }
  | { status: 'unknown'; reason: string };

export interface LocalCloudLoginSources {
  googleLogin(projectId: string): Promise<{ token: string; serviceAccount?: string }>;
  awsCaller(region: string): Promise<{ Arn?: string; Account?: string }>;
  azureToken(): Promise<string>;
  fetch: typeof fetch;
}

const machineLogins: LocalCloudLoginSources = {
  async googleLogin(projectId) {
    // Without a project the library spends seconds detecting one (a gcloud subprocess and a metadata-server probe).
    const auth = new GoogleAuth({ projectId, scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
    const [client, credentials] = await Promise.all([auth.getClient(), auth.getCredentials()]);
    const { token } = await client.getAccessToken();
    if (!token) throw new Error('Google Application Default Credentials did not supply an access token.');
    return { token, ...(credentials.client_email && { serviceAccount: credentials.client_email }) };
  },
  awsCaller: region => new STSClient({ region, credentials: defaultProvider() }).send(new GetCallerIdentityCommand({})),
  async azureToken() {
    const access = await new DefaultAzureCredential().getToken('https://management.azure.com/.default');
    return access.token;
  },
  fetch,
};

/** A target the login cannot open answers 403 or 404 on both Google and Azure. */
async function namedTarget(response: Response, user: string, cloud: string): Promise<LocalCloudLogin> {
  if (response.status === 403 || response.status === 404) return { status: 'signed_in', user, reachesTarget: false };
  if (!response.ok) return { status: 'unknown', reason: `${cloud} answered HTTP ${response.status} when checking the target.` };
  const named = z.object({ displayName: z.string().min(1) }).safeParse(await response.json());
  return { status: 'signed_in', user, reachesTarget: true, ...(named.success && { targetName: named.data.displayName }) };
}

async function google(projectId: string, sources: LocalCloudLoginSources): Promise<LocalCloudLogin> {
  let login;
  try { login = await sources.googleLogin(projectId); } catch { return { status: 'not_signed_in' }; }
  const headers = { Authorization: `Bearer ${login.token}`, Accept: 'application/json' };
  const named = async () => {
    const response = await sources.fetch('https://www.googleapis.com/oauth2/v2/userinfo', { headers });
    return z.object({ email: z.string().min(1) }).safeParse(response.ok ? await response.json() : null).data?.email;
  };
  const [user, project] = await Promise.all([login.serviceAccount ?? named(),
    sources.fetch(`https://cloudresourcemanager.googleapis.com/v3/projects/${encodeURIComponent(projectId)}`, { headers })]);
  if (!user) return { status: 'unknown', reason: 'Google did not name the signed-in account.' };
  return namedTarget(project, user, 'Google Cloud');
}

async function aws(accountId: string, region: string | undefined, sources: LocalCloudLoginSources): Promise<LocalCloudLogin> {
  let caller;
  try { caller = await sources.awsCaller(region ?? 'us-east-1'); } catch { return { status: 'not_signed_in' }; }
  // arn:partition:service:region:account:resource — the resource names the user or assumed role.
  const user = caller.Arn?.split(':').slice(5).join(':');
  if (!user || !caller.Account) return { status: 'unknown', reason: 'AWS did not name the signed-in identity.' };
  return { status: 'signed_in', user, reachesTarget: caller.Account === accountId };
}

async function azure(subscriptionId: string, sources: LocalCloudLoginSources): Promise<LocalCloudLogin> {
  let token;
  try { token = await sources.azureToken(); } catch { return { status: 'not_signed_in' }; }
  // Read for display only; Azure verifies the token itself on the subscription request below.
  const claims = z.object({ upn: z.string().optional(), email: z.string().optional(), preferred_username: z.string().optional(),
    unique_name: z.string().optional(), appid: z.string().optional() }).safeParse(JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')));
  const user = claims.success
    ? claims.data.upn ?? claims.data.email ?? claims.data.preferred_username ?? claims.data.unique_name ?? (claims.data.appid && `application ${claims.data.appid}`)
    : undefined;
  if (!user) return { status: 'unknown', reason: 'Azure did not name the signed-in account.' };
  return namedTarget(await sources.fetch(`https://management.azure.com/subscriptions/${encodeURIComponent(subscriptionId)}?api-version=2022-12-01`,
    { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } }), user, 'Azure');
}

export async function readLocalCloudLogin(target: ReportCloudTarget, sources: LocalCloudLoginSources = machineLogins,
  timeoutMs = 8000): Promise<LocalCloudLogin> {
  const read = () => {
    switch (target.provider) {
      case 'gcp': return google(target.projectId, sources);
      case 'aws': return aws(target.accountId, target.region, sources);
      case 'azure': return azure(target.subscriptionId, sources);
    }
  };
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<LocalCloudLogin>(resolve => {
    timer = setTimeout(() => resolve({ status: 'unknown', reason: 'The sign-in check timed out.' }), timeoutMs);
  });
  // The plan or apply this decorates already happened; a failed lookup is reported on the line, never thrown.
  try { return await Promise.race([read(), late]); }
  catch (error) { return { status: 'unknown', reason: error instanceof Error ? error.message : String(error) }; }
  finally { clearTimeout(timer); }
}
