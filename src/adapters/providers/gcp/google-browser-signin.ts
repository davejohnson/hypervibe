import { execFile } from 'child_process';
import crypto from 'crypto';
import { startLocalWebServer, type LocalWebServer } from '../../../application/local-web-server.js';
import { requestingAgent } from '../../../application/requesting-agent.js';
import { escapeHtml, renderDoneCard, renderLocalPage, renderTrustPanel } from '../../../presentation/local-page-shell.js';
import { SIGN_IN_CALLBACK_UNAVAILABLE } from '../../../utils/sign-in-callback.js';
import packagedClient from './google-desktop-client.json' with { type: 'json' };

/**
 * One-time Google sign-in for GCP setup without gcloud: the OAuth 2.0
 * installed-app flow with a loopback redirect and PKCE (RFC 8252). The user
 * signs in in their own browser. Setup receives a short-lived access token
 * in memory. A sign-in for a project's chosen account also asks for a renewal
 * credential, which the caller keeps encrypted on this computer.
 *
 * Requires Hypervibe's registered "Desktop app" OAuth client. Google treats
 * desktop client secrets as non-confidential; PKCE protects the exchange.
 */
export interface GoogleOAuthClient {
  clientId: string;
  clientSecret?: string;
}

export const GOOGLE_ADMIN_SCOPES = ['https://www.googleapis.com/auth/cloud-platform', 'openid', 'email'];

export function configuredGoogleOAuthClient(env: NodeJS.ProcessEnv = process.env): GoogleOAuthClient | undefined {
  const clientId = env.HYPERVIBE_GOOGLE_OAUTH_CLIENT_ID?.trim();
  if (!clientId) return packagedClient.clientId ? packagedClient : undefined;
  const clientSecret = env.HYPERVIBE_GOOGLE_OAUTH_CLIENT_SECRET?.trim();
  return { clientId, ...(clientSecret ? { clientSecret } : {}) };
}

export function buildAuthorizationUrl(params: { client: GoogleOAuthClient; redirectUri: string; state: string; codeChallenge: string; loginHint?: string; offline?: boolean }): string {
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.searchParams.set('client_id', params.client.clientId);
  url.searchParams.set('redirect_uri', params.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', GOOGLE_ADMIN_SCOPES.join(' '));
  url.searchParams.set('state', params.state);
  url.searchParams.set('code_challenge', params.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  // Online access issues nothing long-lived. Google returns a renewal credential only with offline access and fresh consent.
  url.searchParams.set('access_type', params.offline ? 'offline' : 'online');
  url.searchParams.set('prompt', params.offline ? 'select_account consent' : 'select_account');
  if (params.loginHint) url.searchParams.set('login_hint', params.loginHint);
  return url.toString();
}

function openInBrowser(url: string): void {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  execFile(command, [url], () => { /* the URL is also returned for manual opening */ });
}

function renderGoogleCallbackPage(title: string, body: string, done = false, saved = false) {
  const panelBody = done
    ? renderDoneCard({ title, messageHtml: escapeHtml(body) })
    : `<p class="eyebrow">Google Cloud sign-in</p><h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p>`;
  return renderLocalPage({
    tabTitle: title,
    mainHtml: `<div class="task-panel">${panelBody}</div>`,
    afterMainHtml: renderTrustPanel({
      storedWhere: saved
        ? 'Your account choice and sign-in are saved encrypted on this computer, so you stay signed in. Sign out with hv_connections action="logout"'
        : 'Sign-in tokens stay in memory. If you choose an account for a project, Hypervibe remembers that choice on this computer',
      agent: requestingAgent(),
      checkedAgainst: 'Google',
    }),
    referrerMeta: 'no-referrer',
  });
}

/** What renews a Google sign-in: the client that obtained it and its refresh token. */
export interface GoogleRenewal { clientId: string; clientSecret?: string; refreshToken: string }

export interface BrowserSignInOptions {
  client: GoogleOAuthClient;
  loginHint?: string;
  accept?: (token: string, expiresIn?: number, active?: () => boolean, renewal?: GoogleRenewal) => Promise<string | void>;
  /** Ask Google for a renewal credential, for a sign-in the caller will keep. */
  offline?: boolean;
  /** Called with the sign-in URL so callers can also show it as a link. */
  onUrl?: (url: string) => void;
  openBrowser?: (url: string) => void;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/** Runs the sign-in on Hypervibe's shared local task server and resolves with an access token held only in memory. */
export async function signInWithGoogle(options: BrowserSignInOptions): Promise<string> {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const state = crypto.randomBytes(16).toString('base64url');
  const fetchImpl = options.fetchImpl ?? fetch;

  let settled = false;
  let exchanging = false;
  let resolve!: (token: string) => void;
  let reject!: (error: Error) => void;
  const result = new Promise<string>((res, rej) => { resolve = res; reject = rej; });
  let server: LocalWebServer | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const finish = (error: Error | null, token?: string, delayClose = false) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    if (delayClose) setTimeout(() => { void server?.close(); }, 500).unref();
    else void server?.close();
    if (error) reject(error); else resolve(token!);
  };

  try {
    server = await startLocalWebServer({
      port: 0,
      referrerPolicy: 'no-referrer',
      handle: async (ctx) => {
        if (ctx.url.pathname !== '/callback') { ctx.sendStatus(404); return; }
        if (ctx.method !== 'GET') { ctx.sendStatus(405); return; }
        const send = (status: number, title: string, message: string, done = false, saved = false) => {
          const rendered = renderGoogleCallbackPage(title, message, done, saved);
          ctx.sendHtml(rendered.html, rendered.csp, status);
        };
        if (ctx.url.searchParams.get('state') !== state) {
          send(400, 'Sign-in not accepted', 'This response did not come from the sign-in Hypervibe started. You can close this tab.');
          return;
        }
        if (settled) { ctx.sendStatus(409); return; }
        const code = ctx.url.searchParams.get('code');
        if (!code) {
          send(200, 'Sign-in cancelled', 'Nothing was changed. You can close this tab and ask your assistant to try again.');
          finish(new Error('Google sign-in was cancelled.'), undefined, true);
          return;
        }
        if (exchanging) { ctx.sendStatus(409); return; }
        exchanging = true;
        try {
          const redirectUri = `${ctx.origin}/callback`;
          const exchange = await fetchImpl('https://oauth2.googleapis.com/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              code, code_verifier: verifier, grant_type: 'authorization_code', redirect_uri: redirectUri,
              client_id: options.client.clientId,
              ...(options.client.clientSecret ? { client_secret: options.client.clientSecret } : {}),
            }),
          });
          const body = await exchange.json() as { access_token?: string; refresh_token?: string; expires_in?: number; error?: string };
          if (!exchange.ok || !body.access_token) throw new Error(`Google did not complete sign-in (${body.error ?? exchange.status}).`);
          if (settled) { ctx.sendStatus(409); return; }
          const message = await options.accept?.(body.access_token, body.expires_in, () => !settled,
            body.refresh_token ? { ...options.client, refreshToken: body.refresh_token } : undefined);
          if (settled) { ctx.sendStatus(409); return; }
          send(200, 'Signed in', message || 'You can close this tab and return to your assistant.', true, Boolean(options.offline && body.refresh_token));
          finish(null, body.access_token, true);
        } catch (error) {
          send(200, 'Sign-in failed', 'Nothing was changed. You can close this tab and ask your assistant to try again.');
          finish(error instanceof Error ? error : new Error(String(error)), undefined, true);
        }
      },
    });
  } catch {
    throw new Error(SIGN_IN_CALLBACK_UNAVAILABLE);
  }
  timer = setTimeout(() => finish(new Error('Google sign-in timed out. Ask your assistant to try again.')), options.timeoutMs ?? 5 * 60 * 1000);
  const redirectUri = `${server.origin}/callback`;
  const url = buildAuthorizationUrl({ client: options.client, redirectUri, state, codeChallenge: challenge, loginHint: options.loginHint, offline: options.offline });
  options.onUrl?.(url);
  (options.openBrowser ?? openInBrowser)(url);
  return result;
}
