import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { UserRefreshClient } from 'google-auth-library';
import { z } from 'zod';
import { requireSameOperator, signInNeeded, SignInWaitingError, type OperatorLogin } from '../../../lib/operator-login.js';
import type { ConnectContext } from '../../../presentation/local-page-shell.js';
import { localPageWaitMs, withSshHint } from '../../../application/local-paste-page.js';
import { isNonInteractiveAgentCli, isSshSession, NON_INTERACTIVE_AGENT_CLI_MESSAGE, preferLinkInChat } from '../../../application/requesting-agent.js';
import { saveSignIn, savedSession, signInIsSaved } from '../../../application/saved-sign-ins.js';
import { configuredGoogleOAuthClient, signInWithGoogle, type GoogleRenewal } from './google-browser-signin.js';

type Session = { token: string; email: string; expiresAt: number; saved?: boolean };
type PendingGoogleLogin = {
  url?: string;
  handedOff: boolean;
  cancel: () => void;
  urlReady: Promise<string | undefined>;
  promise: Promise<Session>;
  settled?: { ok: true; session: Session } | { ok: false; error: unknown };
};
const sessions = new Map<string, Session>();
/** In-memory sessions not tied to a remembered project choice (expired ADC renewal or ad-hoc setup). */
const ephemeralSessions = new Map<string, Session>();
const pending = new Map<string, PendingGoogleLogin>();

export type GoogleLoginResult =
  | { status: 'signed_in'; account: string }
  | { status: 'waiting'; url: string; message: string }
  | { status: 'failed'; message: string };

export type RememberGoogleLogin = {
  key: string;
  save: (identity: string, account: string) => OperatorLogin;
};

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

/** Non-interactive lookup of the project's live or saved renewable Google sign-in. Never opens a browser. */
export async function savedGoogleLogin(login: OperatorLogin): Promise<{ token: string; email: string } | undefined> {
  const current = currentGoogleLogin(login);
  if (current) return { token: current.token, email: current.email };
  if (!login.identity) return undefined;
  const saved = await savedSession('cloudrun', login.identity, savedGoogle, 60_000);
  if (!saved) return undefined;
  sessions.set(login.key, { token: saved.token, email: saved.email, expiresAt: Date.parse(saved.expiresAt), saved: true });
  return { token: saved.token, email: saved.email };
}

/** Forgets this process's copy of a project's sign-in and invalidates any open sign-in page for it. */
export function forgetGoogleLogin(login: OperatorLogin): void {
  sessions.delete(login.key);
  const open = pending.get(login.key);
  if (open) {
    pending.delete(login.key);
    open.cancel();
  }
}

/** Forgets every in-memory sign-in, as a new process starts (tests). */
export function resetGoogleLogins(): void {
  for (const open of pending.values()) open.cancel();
  sessions.clear();
  ephemeralSessions.clear();
  pending.clear();
}

/** Local builds without the desktop registration can use an installed gcloud solely for browser login.
 * Never overwrite the user's ADC, inherit a selected credential file or expose CLI output to the agent. */
async function googleCliLogin(signal: AbortSignal) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'hv-google-')));
  const client = new UserRefreshClient();
  let renewal: GoogleRenewal | undefined;
  let cancelled = false;
  let child: ReturnType<typeof execFile> | undefined;
  // A host cancels a sign-in runtime with SIGTERM. Keep it alive until gcloud
  // has stopped writing and the temporary refresh token is gone.
  const cancel = () => {
    cancelled = true;
    child?.kill('SIGKILL');
  };
  process.on('SIGTERM', cancel);
  const stopChild = () => child?.kill('SIGKILL');
  signal.addEventListener('abort', stopChild, { once: true });
  try {
    signal.throwIfAborted();
    const env: NodeJS.ProcessEnv = { CLOUDSDK_CONFIG: dir };
    for (const [name, value] of Object.entries(process.env)) {
      if (/^(PATH|HOME|USER|LANG|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|DBUS_SESSION_BUS_ADDRESS|XDG_RUNTIME_DIR|SYSTEMROOT|APPDATA|LOCALAPPDATA|TEMP|TMP)$/i.test(name)) env[name] = value;
    }
    const incomplete = new Error('Google sign-in did not finish. Ask to sign in again on the computer running Hypervibe.');
    try {
      const running = promisify(execFile)('gcloud', ['auth', 'application-default', 'login', '--launch-browser', '--disable-quota-project', '--quiet'],
        { env, cwd: dir, timeout: 300_000, killSignal: 'SIGKILL' });
      child = running.child;
      await running;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error('Use a Hypervibe build with Google browser sign-in configured or install the Google Cloud CLI, then ask to sign in again.');
      }
      throw incomplete;
    }
    try {
      const text = await readFile(join(dir, 'application_default_credentials.json'), 'utf8');
      client.fromJSON(JSON.parse(text));
      const credentials: unknown = JSON.parse(text);
      const parsed = z.object({ client_id: z.string().min(1), client_secret: z.string().optional(), refresh_token: z.string().min(1) }).safeParse(credentials);
      if (parsed.success) renewal = { clientId: parsed.data.client_id, clientSecret: parsed.data.client_secret, refreshToken: parsed.data.refresh_token };
    } catch { throw incomplete; }
  } finally {
    signal.removeEventListener('abort', stopChild);
    try { await rm(dir, { recursive: true, force: true }); }
    finally {
      process.off('SIGTERM', cancel);
      if (cancelled && !process.listenerCount('SIGTERM')) process.kill(process.pid, 'SIGTERM');
    }
  }
  if (cancelled) throw new Error('Google sign-in was cancelled.');
  signal.throwIfAborted();
  const { token } = await client.getAccessToken().catch(() => { throw new Error('Google could not complete sign-in. Please try again.'); });
  if (!token) throw new Error('Google did not supply an access token. Please sign in again.');
  return { token, expiresIn: ((client.credentials.expiry_date ?? 0) - Date.now()) / 1000, renewal };
}

function startPendingGoogleLogin(key: string, options: {
  previous?: OperatorLogin;
  context?: Partial<ConnectContext>;
  remember?: (identity: string, account: string) => OperatorLogin;
  email?: string;
  anonymous?: boolean;
  ephemeralCacheKey?: string;
}): { entry: PendingGoogleLogin; created: boolean } {
  const existing = pending.get(key);
  if (existing && (!options.remember || existing.handedOff)) return { entry: existing, created: false };
  // A new foreground choice supersedes the previous tab before we lose its cancellation handle.
  existing?.cancel();

  let resolveUrl!: (url: string | undefined) => void;
  const urlReady = new Promise<string | undefined>(done => { resolveUrl = done; });

  let url: string | undefined;
  let settled: PendingGoogleLogin['settled'];
  let cancelled = false;
  let abortServer: (() => void) | undefined;
  const run = async (): Promise<Session> => {
    const { previous, remember, email } = options;
    const blocked = signInNeeded('cloudrun');
    if (blocked) throw new Error(blocked);
    let accepted: Session | undefined;
    const project = previous?.project ?? options.context?.project;
    const repository = previous?.repository ?? options.context?.repository;
    const expectedAccount = previous?.account ?? email;
    const context: Partial<ConnectContext> = {
      ...options.context,
      ...(project ? { project } : {}),
      ...(repository ? { repository } : {}),
      ...(!remember && expectedAccount ? { account: expectedAccount } : {}),
    };

    const accept = options.anonymous
      ? async (token: string, expiresIn?: number, active?: () => boolean) => {
        if (cancelled || (active && !active()) || (previous?.isCurrent && !previous.isCurrent())) {
          throw new Error('This sign-in expired or the account changed. Ask to sign in again.');
        }
        accepted = { token, email: '', expiresAt: Date.now() + (expiresIn ?? 3600) * 1000 };
        if (options.ephemeralCacheKey) ephemeralSessions.set(options.ephemeralCacheKey, accepted);
        return project ? `Signed in to Google Cloud for ${project}. You can close this tab.` : 'Signed in to Google Cloud. You can close this tab.';
      }
      : async (token: string, expiresIn?: number, active?: () => boolean, renewal?: GoogleRenewal) => {
        const response = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
          headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(15_000),
        });
        const user = z.object({ id: z.string().min(1), email: z.string().email(), verified_email: z.literal(true) })
          .safeParse(response.ok ? await response.json() : null);
        if (!user.success) throw new Error('Google did not confirm the account. Please sign in again.');
        requireSameOperator(previous?.identity, user.data.id, 'cloudrun');
        if (email) requireSameOperator(email.toLowerCase(), user.data.email.toLowerCase(), 'cloudrun');
        if (cancelled || (active && !active()) || (previous?.isCurrent && !previous.isCurrent())) {
          throw new Error('This sign-in expired or the account changed. Ask to sign in again.');
        }
        const login = remember ? remember(user.data.id, user.data.email) : previous;
        accepted = { token, email: user.data.email, expiresAt: Date.now() + (expiresIn ?? 0) * 1000 };
        // Only a project's chosen account is kept, and only when the sign-in can be renewed.
        if (login?.identity && renewal) {
          const kept: SavedGoogleSession = { id: user.data.id, email: user.data.email, token, expiresAt: new Date(accepted.expiresAt).toISOString(), ...renewal };
          saveSignIn('cloudrun', login.identity, kept);
          accepted.saved = true;
        }
        if (login) sessions.set(login.key, accepted);
        else if (options.ephemeralCacheKey) ephemeralSessions.set(options.ephemeralCacheKey, accepted);
        return project ? `Signed in as ${accepted.email} for ${project} on this computer. Ask to sign in again to switch accounts.`
          : `Signed in as ${accepted.email}. You can close this tab.`;
      };

    const client = configuredGoogleOAuthClient();
    if (!client && isSshSession()) {
      throw new Error('Google sign-in over SSH requires a Hypervibe build with Google browser sign-in configured. The local browser cannot open on the remote host.');
    }
    if (client || preferLinkInChat()) {
      const token = await signInWithGoogle({
        ...(client ? { client } : { localLogin: googleCliLogin }),
        loginHint: expectedAccount,
        context,
        remember: Boolean(remember),
        accept,
        offline: Boolean(remember || previous?.identity),
        onUrl: value => { url = value; resolveUrl(value); },
        onCancel: cancel => { abortServer = cancel; if (cancelled) cancel(); },
      });
      if (!accepted && options.anonymous && !cancelled) {
        accepted = { token, email: '', expiresAt: Date.now() + 3600 * 1000 };
        if (options.ephemeralCacheKey) ephemeralSessions.set(options.ephemeralCacheKey, accepted);
      }
    } else {
      if (isNonInteractiveAgentCli()) throw new Error(NON_INTERACTIVE_AGENT_CLI_MESSAGE);
      const controller = new AbortController();
      abortServer = () => controller.abort();
      const { token, expiresIn, renewal } = await googleCliLogin(controller.signal);
      await accept(token, expiresIn, undefined, renewal);
    }
    if (!accepted) throw new Error('Google sign-in did not finish. Please sign in again.');
    return accepted;
  };

  const promise = run().then(
    session => { settled = { ok: true, session }; return session; },
    error => { settled = { ok: false, error }; throw error; },
  );
  // Keep background link-in-chat attempts from surfacing unhandled rejections if they time out or are cancelled.
  promise.catch(() => {});
  const entry: PendingGoogleLogin = {
    urlReady,
    promise,
    // Under MCP link-in-chat, publish deduplication immediately so overlapping calls share one page.
    handedOff: preferLinkInChat(),
    cancel: () => {
      cancelled = true;
      abortServer?.();
    },
    get url() { return url; },
    get settled() { return settled; },
  };
  promise.finally(() => {
    resolveUrl(undefined);
    if (pending.get(key) === entry) pending.delete(key);
  }).catch(() => {});
  pending.set(key, entry);
  return { entry, created: true };
}

async function waitForTokenOrLink(entry: PendingGoogleLogin, details: { project?: string; account?: string }): Promise<string> {
  if (!preferLinkInChat()) return (await entry.promise).token;
  await Promise.race([entry.promise.then(() => undefined, () => undefined), entry.urlReady]);
  if (entry.settled) {
    if (entry.settled.ok) return entry.settled.session.token;
    throw entry.settled.error;
  }
  const url = entry.url;
  if (!url) return (await entry.promise).token;
  entry.handedOff = true;
  const where = details.project ? ` for ${details.project}` : '';
  const who = details.account ? ` as ${details.account}` : '';
  throw new SignInWaitingError(
    { provider: 'cloudrun', url, ...(details.project ? { project: details.project } : {}), ...(details.account ? { account: details.account } : {}) },
    withSshHint(`Open this link to sign in to Google Cloud${where}${who}: ${url}`, url),
  );
}

export async function chooseGoogleLogin(
  context: Partial<ConnectContext> & { project: string },
  remember: RememberGoogleLogin,
  waitMs?: number,
): Promise<GoogleLoginResult> {
  const { entry, created } = startPendingGoogleLogin(remember.key, {
    context,
    remember: remember.save,
  });
  if (!preferLinkInChat() && waitMs === undefined) {
    try {
      const session = await entry.promise;
      return { status: 'signed_in', account: session.email };
    } catch (error) {
      return { status: 'failed', message: error instanceof Error ? error.message : 'Google sign-in failed.' };
    }
  }
  await Promise.race([entry.promise.then(() => undefined, () => undefined), entry.urlReady]);
  if (entry.settled) {
    return entry.settled.ok
      ? { status: 'signed_in', account: entry.settled.session.email }
      : { status: 'failed', message: entry.settled.error instanceof Error ? entry.settled.error.message : 'Google sign-in failed.' };
  }
  const ms = localPageWaitMs({ created, ...(waitMs !== undefined ? { explicitWaitMs: waitMs } : {}) });
  if (ms > 0) {
    const raced = await Promise.race([
      entry.promise.then(
        session => ({ status: 'signed_in' as const, account: session.email }),
        error => ({ status: 'failed' as const, message: error instanceof Error ? error.message : 'Google sign-in failed.' }),
      ),
      new Promise<undefined>(done => setTimeout(() => done(undefined), ms).unref()),
    ]);
    if (raced) return raced;
  }
  const url = entry.url;
  if (!url) {
    try {
      const session = await entry.promise;
      return { status: 'signed_in', account: session.email };
    } catch (error) {
      return { status: 'failed', message: error instanceof Error ? error.message : 'Google sign-in failed.' };
    }
  }
  entry.handedOff = true;
  return {
    status: 'waiting',
    url,
    message: withSshHint(`Open this link to choose the Google account for ${context.project}: ${url}`, url),
  };
}

function currentEphemeral(key: string): Session | undefined {
  const session = ephemeralSessions.get(key);
  return session && session.expiresAt > Date.now() + 60_000 ? session : undefined;
}

export async function renewGoogleUser(email?: string, login?: OperatorLogin) {
  const key = 'renew:' + (login?.key ?? '') + ':' + (email?.toLowerCase() ?? '');
  const cached = currentEphemeral(key);
  if (cached) return cached.token;
  const { entry } = startPendingGoogleLogin(key, {
    email,
    ephemeralCacheKey: key,
    context: login ? { project: login.project, ...(login.repository ? { repository: login.repository } : {}), ...(email ? { account: email } : {}) } : undefined,
  });
  return waitForTokenOrLink(entry, { ...(login?.project ? { project: login.project } : {}), ...(email ? { account: email } : {}) });
}

export async function signInGoogleForCommand(login: OperatorLogin): Promise<string> {
  const key = 'adhoc:' + login.key;
  const cached = currentEphemeral(key);
  if (cached) return cached.token;
  const { entry } = startPendingGoogleLogin(key, {
    previous: login,
    anonymous: true,
    ephemeralCacheKey: key,
    context: { project: login.project, ...(login.repository ? { repository: login.repository } : {}) },
  });
  return waitForTokenOrLink(entry, { project: login.project });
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
  const { entry } = startPendingGoogleLogin(login.key, { previous: login });
  return waitForTokenOrLink(entry, { project: login.project, ...(login.account ? { account: login.account } : {}) });
}
