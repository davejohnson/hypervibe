import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { defaultProvider } from '@aws-sdk/credential-provider-node';
import { AggregateAuthenticationError, CredentialUnavailableError, DefaultAzureCredential } from '@azure/identity';
import { GoogleAuth } from 'google-auth-library';
import { z } from 'zod';
import { stsAccountId } from './aws/aws-account-id.js';
import type { ReportCloudTarget } from '../../domain/plan/plan-report.js';

/**
 * Who is signed in on this machine for a plan's cloud, and whether that login can see the
 * plan's target. Hypervibe makes the change as its own deployment identity, so this names the
 * person at the keyboard, not the actor.
 */
export type LocalCloudLogin =
  | { status: 'signed_in'; user: string; reachesTarget: boolean; targetName?: string }
  | { status: 'not_signed_in'; account?: string }
  | { status: 'unknown'; reason: string; account?: string };

type GoogleLogin = { token: string; email?: string; serviceAccount?: string };
type AzureLogin = string | { token: string; user?: string };

export interface LocalCloudLoginSources {
  googleLogin(projectId?: string): Promise<GoogleLogin>;
  awsCaller(region: string): Promise<{ Arn?: string; Account?: string }>;
  azureToken(): Promise<AzureLogin>;
  fetch: typeof fetch;
}

export const machineLogins: LocalCloudLoginSources = {
  async googleLogin(projectId) {
    // Without a project the library spends seconds detecting one (a gcloud subprocess and a metadata-server probe).
    const auth = new GoogleAuth({ ...(projectId && { projectId }), scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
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
  fetch: (...args) => globalThis.fetch(...args),
};

/** A target the login cannot open answers 403 or 404 on both Google and Azure. */
async function namedTarget(response: Response, user: string, cloud: string): Promise<LocalCloudLogin> {
  if (response.status === 403 || response.status === 404) return { status: 'signed_in', user, reachesTarget: false };
  if (!response.ok) return { status: 'unknown', reason: `${cloud} answered HTTP ${response.status} when checking the target.` };
  const named = z.object({ displayName: z.string().min(1) }).safeParse(await response.json());
  return { status: 'signed_in', user, reachesTarget: true, ...(named.success && { targetName: named.data.displayName }) };
}

async function googleUser(login: GoogleLogin, sources: LocalCloudLoginSources) {
  if (login.email || login.serviceAccount) return login.email ?? login.serviceAccount;
  const response = await sources.fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
    headers: { Authorization: `Bearer ${login.token}`, Accept: 'application/json' },
  });
  return z.object({ email: z.string().trim().min(1) }).safeParse(response.ok ? await response.json() : null).data?.email;
}

async function google(projectId: string, sources: LocalCloudLoginSources): Promise<LocalCloudLogin> {
  let login;
  try { login = await sources.googleLogin(projectId); } catch { return { status: 'not_signed_in' }; }
  const headers = { Authorization: `Bearer ${login.token}`, Accept: 'application/json' };
  const [user, project] = await Promise.all([googleUser(login, sources),
    sources.fetch(`https://cloudresourcemanager.googleapis.com/v3/projects/${encodeURIComponent(projectId)}`, { headers })]);
  if (!user) return { status: 'unknown', reason: 'Google did not name the signed-in account.' };
  return namedTarget(project, user, 'Google Cloud');
}

function awsUser(caller: { Arn?: string; Account?: string }) {
  // arn:partition:service:region:account:resource — the resource names the user or assumed role.
  const user = caller.Arn?.split(':').slice(5).join(':');
  return user && caller.Account ? { user, accountId: caller.Account } : undefined;
}

async function aws(accountId: string, region: string | undefined, sources: LocalCloudLoginSources): Promise<LocalCloudLogin> {
  let caller;
  try { caller = awsUser(await sources.awsCaller(region ?? 'us-east-1')); } catch { return { status: 'not_signed_in' }; }
  if (!caller) return { status: 'unknown', reason: 'AWS did not name the signed-in identity.' };
  return { status: 'signed_in', user: caller.user, reachesTarget: caller.accountId === accountId };
}

// Display only. Access to a subscription is checked separately by Azure.
function azureUser(token: string) {
  const claims = z.object({ upn: z.string().optional(), email: z.string().optional(), preferred_username: z.string().optional(),
    unique_name: z.string().optional(), appid: z.string().optional() }).safeParse(JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')));
  return claims.success
    ? claims.data.upn ?? claims.data.email ?? claims.data.preferred_username ?? claims.data.unique_name ?? (claims.data.appid && `application ${claims.data.appid}`)
    : undefined;
}

async function azure(subscriptionId: string, sources: LocalCloudLoginSources): Promise<LocalCloudLogin> {
  let login;
  try { login = await sources.azureToken(); } catch { return { status: 'not_signed_in' }; }
  const token = typeof login === 'string' ? login : login.token;
  const user = azureUser(token) ?? (typeof login === 'string' ? undefined : login.user);
  if (!user) return { status: 'unknown', reason: 'Azure did not name the signed-in account.' };
  return namedTarget(await sources.fetch(`https://management.azure.com/subscriptions/${encodeURIComponent(subscriptionId)}?api-version=2022-12-01`,
    { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } }), user, 'Azure');
}

async function bounded<T>(read: () => Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('The sign-in check timed out.')), timeoutMs);
  });
  try { return await Promise.race([read(), late]); }
  finally { clearTimeout(timer); }
}

type CloudAccount =
  | { status: 'signed_in'; user: string; accountId?: string }
  | { status: 'not_signed_in' | 'unknown' };

// Azure also wraps network errors and arbitrary CLI stderr in CredentialUnavailableError.
function azureLoginRequired(error: unknown): boolean {
  if (error instanceof AggregateAuthenticationError) {
    return error.errors.length > 0 && error.errors.every(azureLoginRequired);
  }
  return error instanceof CredentialUnavailableError
    && /^Please run '(az login|azd auth login|Connect-AzAccount)' from /.test(error.message);
}

/** A failed network or identity check is not evidence that the user signed out. */
async function account(read: () => Promise<{ user: string | undefined; accountId?: string } | undefined>, timeoutMs: number): Promise<CloudAccount> {
  try {
    const identity = await bounded(read, timeoutMs);
    if (!identity?.user?.trim()) return { status: 'unknown' };
    return { status: 'signed_in', user: identity.user, ...(identity.accountId && { accountId: identity.accountId }) };
  } catch (error) {
    const unavailable = error instanceof Error && (
      (error.name === 'CredentialsProviderError' && error.message === 'Could not load credentials from any providers')
      || error.message.startsWith('Could not load the default credentials.')
      || azureLoginRequired(error)
    );
    return { status: unavailable ? 'not_signed_in' : 'unknown' };
  }
}

/** No project, subscription, saved connection or target access check is needed to name these accounts. */
export async function readLocalCloudAccounts(sources: LocalCloudLoginSources = machineLogins, timeoutMs = 8000) {
  const [aws, azure, gcp] = await Promise.all([
    account(async () => {
      const caller = await sources.awsCaller('us-east-1');
      const identity = awsUser(caller);
      if (!identity || caller.Arn?.split(':')[4] !== stsAccountId(caller)) return;
      // A role session can have an arbitrary name. Keep the role visible alongside it.
      const user = identity.user.startsWith('user/')
        ? identity.user.slice(5) : identity.user.replace(/^assumed-role\/([^/]+)\/([^/]+)$/, '$2 (session for $1)');
      return { user, accountId: identity.accountId };
    }, timeoutMs),
    account(async () => {
      const login = await sources.azureToken();
      const token = typeof login === 'string' ? login : login.token;
      return { user: azureUser(token) ?? (typeof login === 'string' ? undefined : login.user) };
    }, timeoutMs),
    account(async () => {
      const login = await sources.googleLogin();
      const user = await googleUser(login, sources);
      return user?.includes(login.token) ? undefined : { user };
    }, timeoutMs),
  ]);
  return { aws, azure, gcp };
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
  // The plan or apply this decorates already happened; a failed lookup is reported on the line, never thrown.
  try { return await bounded(read, timeoutMs); }
  catch (error) { return { status: 'unknown', reason: error instanceof Error ? error.message : String(error) }; }
}
