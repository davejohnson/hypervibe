import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { UserRefreshClient } from 'google-auth-library';
import { z } from 'zod';
import { requireSameOperator, signInNeeded, type OperatorLogin } from '../../../lib/operator-login.js';
import { configuredGoogleOAuthClient, signInWithGoogle } from './google-browser-signin.js';

type Session = { token: string; email: string; expiresAt: number };
const sessions = new Map<string, Session>();
const pending = new Map<string, Promise<Session>>();

export function currentGoogleLogin(login: OperatorLogin) {
  const session = sessions.get(login.key);
  return session && session.expiresAt > Date.now() + 60_000 ? session : undefined;
}

/** Local builds without the desktop registration can use an installed gcloud solely for browser login.
 * Never overwrite the user's ADC, inherit a selected credential file or expose CLI output to the agent. */
async function googleCliLogin(accept: (token: string, expiresIn?: number) => Promise<string>) {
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
    try { client.fromJSON(JSON.parse(await readFile(join(dir, 'application_default_credentials.json'), 'utf8'))); }
    catch { throw incomplete; }
    const { token } = await client.getAccessToken().catch(() => { throw new Error('Google could not complete sign-in. Please try again.'); });
    if (!token) throw new Error('Google did not supply an access token. Please sign in again.');
    await accept(token, ((client.credentials.expiry_date ?? 0) - Date.now()) / 1000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function browserLogin(options: { previous?: OperatorLogin; project?: string; remember?: (identity: string) => OperatorLogin; email?: string }): Promise<Session> {
  const { previous, remember, email } = options;
  const blocked = signInNeeded('cloudrun');
  if (blocked) throw new Error(blocked);
  let accepted: Session | undefined;
  const accept = async (token: string, expiresIn?: number, active?: () => boolean) => {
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
    if (login) sessions.set(login.key, accepted);
    const project = previous?.project ?? options.project;
    return project ? `Signed in as ${accepted.email} for ${project} on this computer. Ask to sign in again to switch accounts.`
      : `Signed in as ${accepted.email}. You can close this tab.`;
  };
  const client = configuredGoogleOAuthClient();
  if (client) await signInWithGoogle({ client, loginHint: previous?.identity ?? email, accept });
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

export function selectedGoogleToken(login: OperatorLogin, interactive: boolean): Promise<string> {
  const session = currentGoogleLogin(login);
  if (session) return Promise.resolve(session.token);
  if (!interactive) throw new Error('Sign in to Google for this project with hv_connections action="login" provider="cloudrun" first.');
  if (!pending.has(login.key)) {
    pending.set(login.key, browserLogin({ previous: login }).finally(() => pending.delete(login.key)));
  }
  return pending.get(login.key)!.then(result => result.token);
}
