import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { UserRefreshClient } from 'google-auth-library';
import { z } from 'zod';
import { requireSameOperator, signInNeeded, type OperatorLogin } from '../../../lib/operator-login.js';
import { saveSignIn, savedSession, signInIsSaved } from '../../../application/saved-sign-ins.js';
import { configuredGoogleOAuthClient, signInWithGoogle, type GoogleRenewal } from './google-browser-signin.js';

type Session = { token: string; email: string; expiresAt: number; saved?: boolean };
const sessions = new Map<string, Session>();
const pending = new Map<string, Promise<Session>>();

/** A project's Google sign-in as kept on this computer. The renewal fields are what the sign-in's own client issued. */
const savedGoogleSession = z.object({
  id: z.string().min(1), email: z.string(), token: z.string().min(1), expiresAt: z.string(),
  clientId: z.string().min(1), clientSecret: z.string().optional(), refreshToken: z.string().min(1),
});
type SavedGoogleSession = z.infer<typeof savedGoogleSession>;

async function renewGoogleSession(session: SavedGoogleSession): Promise<SavedGoogleSession | 'refused'> {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, redirect: 'error', signal: AbortSignal.timeout(15_000),
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: session.refreshToken, client_id: session.clientId,
      ...(session.clientSecret ? { client_secret: session.clientSecret } : {}) }),
  });
  const body = z.object({ access_token: z.string().min(1).optional(), expires_in: z.number().optional(), error: z.string().optional() })
    .safeParse(await response.json().catch(() => null));
  // Google names a credential it will not honour (expired, revoked, blocked by policy) with an OAuth error on a client-error status.
  // Treating one too many as a refusal costs a sign-in; treating one too few leaves every command failing.
  if (response.status >= 400 && response.status < 500 && response.status !== 429 && body.success && body.data.error) return 'refused';
  if (!response.ok || !body.success || !body.data.access_token) throw new Error(`Google did not renew your sign-in (HTTP ${response.status}). Try again.`);
  return { ...session, token: body.data.access_token, expiresAt: new Date(Date.now() + (body.data.expires_in ?? 3600) * 1000).toISOString() };
}

const savedGoogle = { schema: savedGoogleSession, identity: (session: SavedGoogleSession) => session.id, renew: renewGoogleSession };

export function currentGoogleLogin(login: OperatorLogin) {
  const session = sessions.get(login.key);
  // A sign-out in any process on this computer ends the copy held here too.
  if (session?.saved && login.identity && !signInIsSaved('cloudrun', login.identity)) {
    sessions.delete(login.key);
    return undefined;
  }
  return session && session.expiresAt > Date.now() + 60_000 ? session : undefined;
}

/** Forgets this process's copy of a project's sign-in. */
export function forgetGoogleLogin(login: OperatorLogin): void {
  sessions.delete(login.key);
}

/** Forgets every in-memory sign-in, as a new process starts (tests). */
export function resetGoogleLogins(): void {
  sessions.clear();
  pending.clear();
}

/** Local builds without the desktop registration can use an installed gcloud solely for browser login.
 * Never overwrite the user's ADC, inherit a selected credential file or expose CLI output to the agent. */
async function googleCliLogin(accept: (token: string, expiresIn?: number, active?: () => boolean, renewal?: GoogleRenewal) => Promise<string>) {
  const dir = await mkdtemp(join(tmpdir(), 'hv-google-'));
  try {
    const env: NodeJS.ProcessEnv = { CLOUDSDK_CONFIG: dir };
    for (const [name, value] of Object.entries(process.env)) {
      if (/^(PATH|HOME|USER|LANG|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|DBUS_SESSION_BUS_ADDRESS|XDG_RUNTIME_DIR|SYSTEMROOT|APPDATA|LOCALAPPDATA|TEMP|TMP)$/i.test(name)) env[name] = value;
    }
    const incomplete = new Error('Google sign-in did not finish. Ask to sign in again on the computer running Hypervibe.');
    try {
      await promisify(execFile)('gcloud', ['auth', 'application-default', 'login', '--launch-browser', '--disable-quota-project', '--quiet'],
        { env, cwd: dir, timeout: 300_000 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error('Use a Hypervibe build with Google browser sign-in configured or install the Google Cloud CLI, then ask to sign in again.');
      }
      throw incomplete;
    }
    const client = new UserRefreshClient();
    let renewal: GoogleRenewal | undefined;
    try {
      const text = await readFile(join(dir, 'application_default_credentials.json'), 'utf8');
      client.fromJSON(JSON.parse(text));
      const credentials: unknown = JSON.parse(text);
      const parsed = z.object({ client_id: z.string().min(1), client_secret: z.string().optional(), refresh_token: z.string().min(1) }).safeParse(credentials);
      if (parsed.success) renewal = { clientId: parsed.data.client_id, clientSecret: parsed.data.client_secret, refreshToken: parsed.data.refresh_token };
    } catch { throw incomplete; }
    const { token } = await client.getAccessToken().catch(() => { throw new Error('Google could not complete sign-in. Please try again.'); });
    if (!token) throw new Error('Google did not supply an access token. Please sign in again.');
    await accept(token, ((client.credentials.expiry_date ?? 0) - Date.now()) / 1000, undefined, renewal);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function browserLogin(options: { previous?: OperatorLogin; project?: string; remember?: (identity: string) => OperatorLogin; email?: string }): Promise<Session> {
  const { previous, remember, email } = options;
  const blocked = signInNeeded('cloudrun');
  if (blocked) throw new Error(blocked);
  let accepted: Session | undefined;
  const accept = async (token: string, expiresIn?: number, active?: () => boolean, renewal?: GoogleRenewal) => {
    const response = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(15_000),
    });
    const user = z.object({ id: z.string().min(1), email: z.string().email(), verified_email: z.literal(true) })
      .safeParse(response.ok ? await response.json() : null);
    if (!user.success) throw new Error('Google did not confirm the account. Please sign in again.');
    requireSameOperator(previous?.identity, user.data.id, 'cloudrun');
    if (email) requireSameOperator(email.toLowerCase(), user.data.email.toLowerCase(), 'cloudrun');
    if ((active && !active()) || (previous?.isCurrent && !previous.isCurrent())) {
      throw new Error('This sign-in expired or the account changed. Ask to sign in again.');
    }
    const login = remember ? remember(user.data.id) : previous;
    accepted = { token, email: user.data.email, expiresAt: Date.now() + (expiresIn ?? 0) * 1000 };
    // Only a project's chosen account is kept, and only when the sign-in can be renewed.
    if (login?.identity && renewal) {
      const kept: SavedGoogleSession = { id: user.data.id, email: user.data.email, token, expiresAt: new Date(accepted.expiresAt).toISOString(), ...renewal };
      saveSignIn('cloudrun', login.identity, kept);
      accepted.saved = true;
    }
    if (login) sessions.set(login.key, accepted);
    const project = previous?.project ?? options.project;
    return project ? `Signed in as ${accepted.email} for ${project} on this computer. Ask to sign in again to switch accounts.`
      : `Signed in as ${accepted.email}. You can close this tab.`;
  };
  const client = configuredGoogleOAuthClient();
  if (client) await signInWithGoogle({ client, loginHint: previous?.identity ?? email, accept, offline: Boolean(remember || previous?.identity) });
  else await googleCliLogin(accept);
  if (!accepted) throw new Error('Google sign-in did not finish. Please sign in again.');
  return accepted;
}

export async function chooseGoogleLogin(project: string, remember: (identity: string) => OperatorLogin) {
  return (await browserLogin({ project, remember })).email;
}

export async function renewGoogleUser(email?: string) {
  return (await browserLogin({ email })).token;
}

export async function selectedGoogleToken(login: OperatorLogin, interactive: boolean): Promise<string> {
  const session = currentGoogleLogin(login);
  if (session) return session.token;
  // Renewing needs nobody, so it happens whether or not this command may open a browser.
  const saved = login.identity ? await savedSession('cloudrun', login.identity, savedGoogle, 60_000) : undefined;
  if (saved) {
    sessions.set(login.key, { token: saved.token, email: saved.email, expiresAt: Date.parse(saved.expiresAt), saved: true });
    return saved.token;
  }
  if (!interactive) throw new Error('Sign in to Google for this project with hv_connections action="login" provider="cloudrun" first.');
  if (!pending.has(login.key)) {
    pending.set(login.key, browserLogin({ previous: login }).finally(() => pending.delete(login.key)));
  }
  return pending.get(login.key)!.then(result => result.token);
}
