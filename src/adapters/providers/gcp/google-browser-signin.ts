import crypto from 'crypto';
import { launchBrowserPage, renderTaskPage } from '../../../application/local-paste-page.js';
import { startLocalWebServer, type LocalWebServer } from '../../../application/local-web-server.js';
import { canAutoOpenBrowser, isNonInteractiveAgentCli, NON_INTERACTIVE_AGENT_CLI_MESSAGE, preferLinkInChat, requestingAgent } from '../../../application/requesting-agent.js';
import { contextRows, escapeHtml, renderContextList, renderDoneCard, renderLocalPage, renderTrustPanel, type ConnectContext } from '../../../presentation/local-page-shell.js';
import { SIGN_IN_CALLBACK_UNAVAILABLE } from '../../../utils/sign-in-callback.js';
import packagedClient from './google-desktop-client.json' with { type: 'json' };

/**
 * One-time Google sign-in for GCP setup without gcloud: the OAuth 2.0
 * installed-app flow with a loopback redirect and PKCE (RFC 8252). The user
 * sees Hypervibe's local project context page first, then signs in on Google's
 * own page. Setup receives a short-lived access token in memory. A sign-in for
 * a project's chosen account also asks for a renewal credential, which the
 * caller keeps encrypted on this computer.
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

const savedSignInNotice = 'Ask your assistant to sign you out. Your sign-in credentials are saved encrypted on this computer';

function renderGoogleCallbackPage(title: string, body: string, agent: string, done = false, saved = false) {
  const panelBody = done
    ? renderDoneCard({ title, messageHtml: escapeHtml(body) })
    : `<p class="eyebrow">Google Cloud sign-in</p><h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p>`;
  return renderLocalPage({
    tabTitle: title,
    mainHtml: `<div class="task-panel">${panelBody}</div>`,
    afterMainHtml: renderTrustPanel({
      storedWhere: saved
        ? savedSignInNotice
        : 'Sign-in tokens stay in memory. If you choose an account for a project, Hypervibe remembers that choice on this computer',
      agent,
      checkedAgainst: 'Google',
    }),
    referrerMeta: 'no-referrer',
  });
}

/** What renews a Google sign-in: the client that obtained it and its refresh token. */
export interface GoogleRenewal { clientId: string; clientSecret?: string; refreshToken: string }

type GoogleLoginSource =
  | { client: GoogleOAuthClient; localLogin?: never }
  | { client?: never; localLogin: (signal: AbortSignal) => Promise<{ token: string; expiresIn: number; renewal?: GoogleRenewal }> };

export type BrowserSignInOptions = GoogleLoginSource & {
  loginHint?: string;
  /** Who asked, for which project and expected account; shown on Hypervibe's intro page before Google opens. */
  context?: Partial<ConnectContext>;
  /** True when the user is choosing or switching the account saved for a project. */
  remember?: boolean;
  accept?: (token: string, expiresIn?: number, active?: () => boolean, renewal?: GoogleRenewal) => Promise<string | void>;
  /** Ask Google for a renewal credential, for a sign-in the caller will keep. */
  offline?: boolean;
  /** Called with Hypervibe's local sign-in page URL so callers can show it as a link. */
  onUrl?: (url: string) => void;
  /** Called with a cancel function so callers (e.g. logout) can immediately invalidate and close the pending server. */
  onCancel?: (cancel: () => void) => void;
  openBrowser?: (url: string) => void;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
};

/** Runs the sign-in on Hypervibe's local task server behind a project context page and resolves with an access token. */
export async function signInWithGoogle(options: BrowserSignInOptions): Promise<string> {
  if (!options.openBrowser && options.timeoutMs === undefined && isNonInteractiveAgentCli()) {
    throw new Error(NON_INTERACTIVE_AGENT_CLI_MESSAGE);
  }
  const nonce = crypto.randomBytes(24).toString('base64url');
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const state = crypto.randomBytes(16).toString('base64url');
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const context: ConnectContext = {
    agent: requestingAgent(),
    ...options.context,
    ...(!options.context?.account && options.loginHint ? { account: options.loginHint } : {}),
  };

  let settled = false;
  let exchanging = false;
  let finishedMessage: string | undefined;
  let resolve!: (token: string) => void;
  let reject!: (error: Error) => void;
  const result = new Promise<string>((res, rej) => { resolve = res; reject = rej; });
  let server: LocalWebServer | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const finish = (error: Error | null, token?: string, delayClose = false) => {
    if (settled) return;
    settled = true;
    controller.abort();
    if (timer) clearTimeout(timer);
    if (delayClose) setTimeout(() => { void server?.close(); }, 500).unref();
    else void server?.close();
    if (error) reject(error); else resolve(token!);
  };

  try {
    server = await startLocalWebServer({
      port: 0,
      referrerPolicy: options.localLogin ? 'same-origin' : 'no-referrer',
      handle: async (ctx) => {
        const redirectUri = `${ctx.origin}/callback`;
        const start = `/start/${nonce}`;
        if (options.client && ctx.url.pathname === start) {
          if (ctx.method !== 'GET') { ctx.sendStatus(405); return; }
          ctx.sendRedirect(buildAuthorizationUrl({
            client: options.client, redirectUri, state, codeChallenge: challenge,
            loginHint: options.loginHint, offline: options.offline,
          }));
          return;
        }
        if (ctx.url.pathname === `/connect/${nonce}`) {
          if (ctx.method !== 'GET') { ctx.sendStatus(405); return; }
          const tabTitle = context.project ? `Sign in to Google Cloud · ${context.project}` : 'Sign in to Google Cloud';
          const closeTab = `You can close this tab; ${escapeHtml(context.agent)} continues from here.`;
          const purpose = context.purpose ?? (context.project ? `access Google Cloud for ${context.project}` : 'set up Hypervibe on Google Cloud');
          const lead = options.remember
            ? `Choose the Google account you use for ${escapeHtml(context.project ?? 'this project')} on this computer. This won’t change infrastructure or anyone else’s access.`
            : context.account
              ? `${escapeHtml(context.agent)} needs you to sign in as <strong>${escapeHtml(context.account)}</strong> to ${escapeHtml(purpose)}.`
              : `${escapeHtml(context.agent)} needs one sign-in to ${escapeHtml(purpose)}.`;
          const body = finishedMessage !== undefined
            ? renderDoneCard({ title: 'Signed in to Google Cloud', messageHtml: escapeHtml(finishedMessage), noteHtml: closeTab })
            : `<p class="eyebrow">Connect Google Cloud</p><h1>Sign in to your Google account</h1>
<p class="lead">${lead}</p>
${renderContextList(contextRows(context))}
${options.localLogin
  ? `<form method="post" action="${start}"><button type="submit">Sign in with Google ↗</button></form>
<p class="muted small">Google opens in your default browser. Finish there, then return here to check the account. Your Google defaults stay the same.</p>`
  : `<p><a class="button" href="${start}">Sign in with Google ↗</a></p>
<p class="muted small">Opens Google’s own sign-in page (accounts.google.com). Use the Google account that owns or can manage this project.</p>`}
${options.remember ? '<p class="muted small">Hypervibe saves your choice when Google confirms it. To stop, close this tab before starting or cancel on Google’s page.</p>' : ''}`;
          const rendered = renderTaskPage({
            tabTitle,
            body,
            agent: context.agent,
            storedWhere: options.offline
              ? savedSignInNotice
              : 'Sign-in tokens stay in memory for this project only',
            checkedAgainst: 'Google',
            extraScripts: options.localLogin && finishedMessage === undefined ? [{ code: `
document.querySelector('form').addEventListener('submit', function () {
  const button = this.querySelector('button');
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  button.textContent = 'Waiting for Google…';
  document.getElementById('form-status').textContent = 'Finish signing in with Google in your default browser.';
});` }] : [],
            referrerMeta: options.localLogin ? 'same-origin' : 'no-referrer',
          });
          ctx.sendHtml(rendered.html, rendered.csp, 200);
          return;
        }
        if (ctx.url.pathname !== (options.localLogin ? start : '/callback')) { ctx.sendStatus(404); return; }
        if (ctx.method !== (options.localLogin ? 'POST' : 'GET')) { ctx.sendStatus(405); return; }
        if (options.localLogin && !ctx.isSameOriginPost()) { ctx.sendStatus(403); return; }
        const send = (status: number, title: string, message: string, done = false, saved = false) => {
          const rendered = renderGoogleCallbackPage(title, message, context.agent, done, saved);
          ctx.sendHtml(rendered.html, rendered.csp, status);
        };
        if (options.client && ctx.url.searchParams.get('state') !== state) {
          send(400, 'Sign-in not accepted', 'This response did not come from the sign-in Hypervibe started. You can close this tab.');
          return;
        }
        if (settled) { ctx.sendStatus(409); return; }
        const code = ctx.url.searchParams.get('code') ?? '';
        if (options.client && !code) {
          send(200, 'Sign-in cancelled', 'Nothing was changed. You can close this tab and ask your assistant to try again.');
          finish(new Error('Google sign-in was cancelled.'), undefined, true);
          return;
        }
        if (exchanging) { ctx.sendStatus(409); return; }
        exchanging = true;
        const complete = async (token: string, expiresIn?: number, renewal?: GoogleRenewal) => {
          if (settled) { ctx.sendStatus(409); return; }
          const message = await options.accept?.(token, expiresIn, () => !settled, renewal);
          if (settled) { ctx.sendStatus(409); return; }
          finishedMessage = message || 'You can close this tab and return to your assistant.';
          send(200, 'Signed in', finishedMessage, true, Boolean(options.offline && renewal));
          finish(null, token, true);
        };
        try {
          if (options.localLogin) {
            const result = await options.localLogin(controller.signal);
            await complete(result.token, result.expiresIn, result.renewal);
            return;
          }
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
          await complete(body.access_token, body.expires_in,
            body.refresh_token ? { ...options.client, refreshToken: body.refresh_token } : undefined);
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Nothing was changed. You can close this tab and ask your assistant to try again.';
          send(400, 'Sign-in did not finish', message);
          finish(error instanceof Error ? error : new Error(String(error)), undefined, true);
        }
      },
    });
  } catch {
    throw new Error(SIGN_IN_CALLBACK_UNAVAILABLE);
  }
  const timeoutMs = options.timeoutMs ?? (preferLinkInChat() || !canAutoOpenBrowser() ? 30 * 60 * 1000 : 5 * 60 * 1000);
  timer = setTimeout(() => finish(new Error('Google sign-in timed out. Ask your assistant to try again.')), timeoutMs);
  timer.unref();
  options.onCancel?.(() => finish(new Error('Google sign-in was cancelled.')));
  const url = `${server.origin}/connect/${nonce}`;
  options.onUrl?.(url);
  launchBrowserPage(url, options.openBrowser);
  return result;
}
