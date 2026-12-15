import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { UserRefreshClient } from 'google-auth-library';
import { z } from 'zod';
import { requireSameOperator, type OperatorLogin } from '../../../lib/operator-login.js';
import { configuredGoogleOAuthClient, signInWithGoogle } from './google-browser-signin.js';

type Session = { token: string; email: string; expiresAt: number };
type Remember = (identity: string, account: string, session: Session) => OperatorLogin;
const pending = new Map<string, Promise<Session>>();

/** Local builds without the desktop registration can use an installed gcloud solely for browser login.
 * Never overwrite the user's ADC, inherit a selected credential file or expose CLI output to the agent. */
async function googleCliLogin(accept: (token: string, expiresIn?: number) => Promise<string>) {
  const dir = await mkdtemp(join(tmpdir(), 'hv-google-'));
  const client = new UserRefreshClient();
  let cancelled = false;
  let child: ReturnType<typeof execFile> | undefined;
  // The Mac window cancels its private runtime with SIGTERM. Keep it alive
  // until gcloud has stopped writing and the temporary refresh token is gone.
  const cancel = () => {
    cancelled = true;
    child?.kill('SIGKILL');
  };
  process.on('SIGTERM', cancel);
  try {
    const env: NodeJS.ProcessEnv = { CLOUDSDK_CONFIG: dir };
    for (const [name, value] of Object.entries(process.env)) {
      if (/^(PATH|HOME|USER|LANG|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|DBUS_SESSION_BUS_ADDRESS|XDG_RUNTIME_DIR|SYSTEMROOT|APPDATA|LOCALAPPDATA|TEMP|TMP)$/i.test(name)) env[name] = value;
    }
    const incomplete = new Error('Google sign-in did not finish. Ask to sign in again on the computer running Hypervibe.');
    try {
      const pending = promisify(execFile)('gcloud', ['auth', 'application-default', 'login', '--launch-browser', '--disable-quota-project', '--quiet'],
        { env, cwd: dir, timeout: 300_000, killSignal: 'SIGKILL' });
      child = pending.child;
      await pending;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error('Use a Hypervibe build with Google browser sign-in configured or install the Google Cloud CLI, then ask to sign in again.');
      }
      throw incomplete;
    }
    try { client.fromJSON(JSON.parse(await readFile(join(dir, 'application_default_credentials.json'), 'utf8'))); }
    catch { throw incomplete; }
  } finally {
    try { await rm(dir, { recursive: true, force: true }); }
    finally {
      process.off('SIGTERM', cancel);
      if (cancelled && !process.listenerCount('SIGTERM')) process.kill(process.pid, 'SIGTERM');
    }
  }
  if (cancelled) throw new Error('Google sign-in was cancelled.');
  const { token } = await client.getAccessToken().catch(() => { throw new Error('Google could not complete sign-in. Please try again.'); });
  if (!token) throw new Error('Google did not supply an access token. Please sign in again.');
  await accept(token, ((client.credentials.expiry_date ?? 0) - Date.now()) / 1000);
}

async function browserLogin(options: { previous?: OperatorLogin; project?: string; remember?: Remember; email?: string }): Promise<Session> {
  const { previous, remember, email } = options;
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
    accepted = { token, email: user.data.email, expiresAt: Date.now() + (expiresIn ?? 0) * 1000 };
    if (remember) remember(user.data.id, user.data.email, accepted);
    else previous?.saveAccess?.(accepted);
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

export async function chooseGoogleLogin(project: string, remember: Remember) {
  return (await browserLogin({ project, remember })).email;
}

export async function renewGoogleUser(email?: string) {
  return (await browserLogin({ email })).token;
}

export async function selectedGoogleToken(login: OperatorLogin, interactive: boolean): Promise<string> {
  const session = login.readAccess?.();
  if (session?.provider === 'cloudrun') return session.token;
  if (!interactive) throw new Error('Sign in to Google for this project with hv_connections action="login" provider="cloudrun" first.');
  if (!pending.has(login.key)) {
    pending.set(login.key, browserLogin({ previous: login }).finally(() => pending.delete(login.key)));
  }
  return pending.get(login.key)!.then(result => result.token);
}
