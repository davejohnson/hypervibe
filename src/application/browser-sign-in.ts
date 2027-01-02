import { operatorLogin, requireSameOperator, signInNeeded, type OperatorLogin } from '../lib/operator-login.js';
import crypto from 'crypto';
import { escapeHtml, launchBrowserPage, localPageWaitMs, renderTaskPage, withSshHint } from './local-paste-page.js';
import { startLocalWebServer, type LocalWebServer } from './local-web-server.js';
import { canAutoOpenBrowser, isNonInteractiveAgentCli, NON_INTERACTIVE_AGENT_CLI_MESSAGE, preferLinkInChat, requestingAgent } from './requesting-agent.js';
import { SIGN_IN_CALLBACK_UNAVAILABLE } from '../utils/sign-in-callback.js';
import { contextRows, renderContextList, renderDoneCard, type ConnectContext } from '../presentation/local-page-shell.js';
import { saveSignIn, savedSession, signInIsSaved, type SavedSignInCloud } from './saved-sign-ins.js';

/**
 * The loopback browser sign-in every cloud shares: an OAuth authorization-code
 * flow with PKCE, served on Hypervibe's shared local task server behind an
 * unguessable path. The person signs in on the cloud's own page. A cloud that
 * can renew keeps the session for the project's chosen account on this
 * computer; otherwise it stays in memory. A cloud supplies its authorize URL,
 * code exchange and wording.
 */
export type BrowserSignInResult<TSession> =
  | { status: 'signed_in'; session: TSession; /** Set when the person approved the review on the page. */ applied?: { ok: boolean; message: string } }
  | { status: 'waiting'; url: string; project?: string; account?: string; message: string }
  | { status: 'failed'; message: string };

/** What the person approves on the page right after signing in, so setup needs one sign-in and one click. */
export interface BrowserSignInReview {
  titleHtml: string;
  leadHtml: string;
  items: string[];
  approveLabel: string;
  apply: () => Promise<{ ok: boolean; message: string }>;
}

/** One cloud's live sign-in, held by that cloud's module for the life of the process. */
export interface BrowserSignInState<TSession> {
  current?: TSession | undefined;
  cancel?: () => void;
  pending?: Promise<{ url: string; result: Promise<BrowserSignInResult<TSession>> } | { status: 'failed'; message: string }>;
}

export type RememberLogin = { key: string; save: (identity: string, account?: string) => OperatorLogin };

export class ProjectSignIns<T extends { expiresAt: string }> {
  private sessions = new Map<string, BrowserSignInState<T>>();
  constructor(
    private provider: 'aws' | 'azure',
    private identity: (session: T) => string,
    private account?: (session: T) => string,
  ) {}

  forProject(project?: string, remember?: RememberLogin) {
    const login = remember ? undefined : operatorLogin(this.provider, project);
    const key = remember?.key ?? login?.key ?? JSON.stringify([project]);
    const held: BrowserSignInState<T> = this.sessions.get(key) ?? {};
    this.sessions.set(key, held);
    // Known once an account is chosen for the project: before sign-in, or by this sign-in.
    let chosen = login?.identity;
    return {
      held, isCurrent: login?.isCurrent, identity: () => chosen,
      expectedAccount: login?.account,
      repository: login?.repository,
      accept: (session: T) => {
        if (!remember && !login?.identity) return;
        const identity = this.identity(session);
        requireSameOperator(login?.identity, identity, this.provider);
        chosen = identity;
        if (remember) {
          const saved = remember.save(identity, this.account?.(session));
          this.sessions.delete(key);
          this.sessions.set(saved.key, held);
        }
      },
    };
  }

  current(login: OperatorLogin) {
    const held = this.sessions.get(login.key);
    const session = held?.current;
    if (session && login.identity && !signInIsSaved(this.provider, login.identity)) {
      held.current = undefined;
      return undefined;
    }
    return session && Date.parse(session.expiresAt) > Date.now() ? session : undefined;
  }

  /** Non-interactive lookup of the project's live or saved renewable sign-in. Never opens a browser. */
  async saved(login: OperatorLogin, cloud: SavedSignInCloud<T>, reuseMarginMs: number): Promise<T | undefined> {
    const live = this.current(login);
    if (live && Date.parse(live.expiresAt) - Date.now() > reuseMarginMs) return live;
    if (!login.identity) return live;
    const restored = await savedSession(this.provider, login.identity, cloud, reuseMarginMs);
    if (!restored) return undefined;
    const held: BrowserSignInState<T> = this.sessions.get(login.key) ?? {};
    held.current = restored;
    this.sessions.set(login.key, held);
    return restored;
  }

  forget(login: OperatorLogin) {
    const held = this.sessions.get(login.key);
    held?.cancel?.();
    this.sessions.delete(login.key);
  }

  discard(session: T) {
    for (const [key, held] of this.sessions) if (held.current === session) this.sessions.delete(key);
  }

  clear() {
    for (const held of this.sessions.values()) held.cancel?.();
    this.sessions.clear();
  }
}

export interface BrowserSignInCloud<TSession extends { expiresAt: string }> {
  /** Shown to the person: "AWS", "Azure". */
  cloud: string;
  /** Who runs the sign-in page: "AWS", "Microsoft". */
  identityProvider: string;
  /** Prefix for diagnostics on stderr: "aws", "azure". */
  logName: 'aws' | 'azure';
  /** A session this close to expiry is not reused. */
  reuseMarginMs: number;
  newState: () => string;
  /** Origins the local page answers to, for a port. */
  origins: (port: number) => string[];
  redirectUri: (port: number) => string;
  authorizeUrl: (params: { redirectUri: string; state: string; challenge: string }) => string;
  isCallback: (url: URL) => boolean;
  exchange: (params: { code: string; verifier: string; redirectUri: string }) => Promise<TSession>;
  /** Completes "needs one sign-in to ...". */
  defaultPurpose: string;
  /** 'authorize' links the button straight to the cloud; 'start' goes through the local redirect. */
  signInLink: 'authorize' | 'start';
  /** Where "Try again" returns after a failed sign-in. */
  retryLink: 'connect' | 'start';
  /** Extra paragraphs under the sign-in button (trusted HTML). */
  connectNotesHtml: string;
  /**
   * Shown in place of the first sign-in step when the person opens the page again without having
   * signed in: the cloud's own page stranded them. Receives the link that starts the sign-in.
   */
  returnedHtml?: (signInHref: string) => string;
  /** Trims the provider's error description for display. */
  errorDescription?: (description: string) => string;
  /** Identifies the signed-in session on the review page, for example "account 123456789012". */
  sessionLabel: (session: TSession) => string;
  /** Shown alone on the confirmation page, for example "Account 123456789012". */
  sessionSummary: (session: TSession) => string;
  logReviewFailure?: boolean;
  /** Present when the cloud can renew a sign-in, which is then shared across processes. */
  saved?: SavedSignInCloud<TSession>;
}

const base64url = (value: Buffer) => value.toString('base64url');

/**
 * Opens Hypervibe's sign-in page and waits for the person to sign in. Reuses a
 * live session from this process. Under MCP a later call picks up a sign-in that
 * finished after the wait.
 */
export async function browserSignIn<TSession extends { expiresAt: string }>(cloud: BrowserSignInCloud<TSession>, held: BrowserSignInState<TSession>, params: {
  context?: Partial<ConnectContext>;
  isCurrent?: () => boolean;
  accept?: (session: TSession) => void;
  /** The project's chosen account, when it has one. */
  identity?: () => string | undefined;
  remember?: RememberLogin;
  waitMs?: number;
  openBrowser?: (url: string) => void;
  /** Skip Hypervibe's intro page and open the cloud's sign-in directly. */
  direct?: boolean;
  review?: (session: TSession) => Promise<BrowserSignInReview | undefined>;
}): Promise<BrowserSignInResult<TSession>> {
  type Result = BrowserSignInResult<TSession>;
  const identity = params.identity?.();
  // A sign-out in any process on this computer ends the copy held here too.
  if (cloud.saved && identity && held.current && !signInIsSaved(cloud.logName, identity)) held.current = undefined;
  if (held.current && Date.parse(held.current.expiresAt) - Date.now() > cloud.reuseMarginMs) return { status: 'signed_in', session: held.current };
  // Renewing needs nobody, so a read-only command may do it.
  if (cloud.saved && identity) {
    let saved: TSession | undefined;
    try { saved = await savedSession(cloud.logName, identity, cloud.saved, cloud.reuseMarginMs); }
    catch (error) { return { status: 'failed', message: error instanceof Error ? error.message : `${cloud.cloud} sign-in could not be renewed.` }; }
    if (saved) {
      held.current = saved;
      return { status: 'signed_in', session: saved };
    }
  }
  const blocked = signInNeeded(cloud.logName);
  if (blocked) return { status: 'failed', message: blocked };
  if (!params.openBrowser && params.waitMs === undefined && isNonInteractiveAgentCli()) {
    return { status: 'failed', message: NON_INTERACTIVE_AGENT_CLI_MESSAGE };
  }
  // Publish the pending attempt before the listener binds so concurrent retries share it.
  const created = !held.pending;
  const attempt = held.pending ??= openPage();
  async function openPage(): Promise<{ url: string; result: Promise<Result> } | { status: 'failed'; message: string }> {
    const nonce = crypto.randomBytes(24).toString('base64url');
    const state = cloud.newState();
    const verifier = base64url(crypto.randomBytes(48));
    const challenge = base64url(crypto.createHash('sha256').update(verifier).digest());
    const context: ConnectContext = { agent: requestingAgent(), ...params.context };
    const allowLocalhost = cloud.origins(0).some((origin) => origin.includes('localhost'));
    let settle!: (result: Result) => void;
    const result = new Promise<Result>((done) => { settle = done; });
    let finished: Result | undefined;
    let review: BrowserSignInReview | undefined;
    let applying = false;
    let views = 0;
    let exchanging = false;
    let server: LocalWebServer | undefined;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    const close = (outcome: Result, immediate = false) => {
      if (held.pending !== attempt) return;
      held.pending = undefined;
      held.cancel = undefined;
      clearTimeout(expiry);
      settle(outcome);
      if (immediate) void server?.close();
      else setTimeout(() => { void server?.close(); }, 2000).unref();
    };
    const cancelled = { status: 'failed', message: `${cloud.cloud} sign-in was cancelled.` } as const;
    held.cancel = () => close(cancelled, true);

    try {
      server = await startLocalWebServer({
        port: 0,
        allowLocalhost,
        referrerPolicy: 'no-referrer',
        handle: async (ctx) => {
          const approving = ctx.method === 'POST' && ctx.url.pathname === `/approve/${nonce}`;
          if (ctx.method !== 'GET' && !approving) { ctx.sendStatus(405); return; }
          const redirectUri = cloud.redirectUri(ctx.port);
          const scriptNonce = crypto.randomBytes(16).toString('base64');
          const sendPage = (status: number, body: string) => {
            const rendered = renderTaskPage({
              tabTitle: context.project ? `Sign in to ${cloud.cloud} · ${context.project}` : `Sign in to ${cloud.cloud}`,
              body,
              agent: context.agent,
              storedWhere: cloud.saved && (params.remember || params.identity?.())
                ? 'Your account choice and sign-in are saved encrypted on this computer, so you stay signed in. Sign out with hv_connections action="logout"'
                : params.remember ? 'Your account choice is saved on this computer. Sign-in tokens stay in memory'
                : 'Sign-in tokens stay in memory for this project only',
              checkedAgainst: cloud.identityProvider,
              scriptNonce,
              referrerMeta: 'no-referrer',
            });
            ctx.sendHtml(rendered.html, rendered.csp, status);
          };
          const stalePage = () => {
            if (held.pending === attempt && (!params.isCurrent || params.isCurrent())) return false;
            const message = 'This sign-in expired or your account choice changed. Ask for a fresh preview.';
            sendPage(409, '<h1>Start again</h1><p>' + message + '</p>');
            close({ status: 'failed', message });
            return true;
          };
          const authorize = cloud.authorizeUrl({ redirectUri, state, challenge });
          const closeTab = `You can close this tab; ${escapeHtml(context.agent)} continues from here.`;
          if (ctx.url.pathname === `/start/${nonce}`) { ctx.sendRedirect(authorize); return; }
          if (ctx.url.pathname === `/connect/${nonce}`) {
            const signInHref = cloud.signInLink === 'authorize' ? escapeHtml(authorize) : `/start/${nonce}`;
            const lead = params.remember
              ? `Choose the account you use for ${escapeHtml(context.project ?? 'this project')} on this computer. This won’t change infrastructure or anyone else’s access.`
              : context.account
                ? `${escapeHtml(context.agent)} needs you to sign in as <strong>${escapeHtml(context.account)}</strong> to ${escapeHtml(context.purpose ?? cloud.defaultPurpose)}.`
                : `${escapeHtml(context.agent)} needs one sign-in to ${escapeHtml(context.purpose ?? cloud.defaultPurpose)}.`;
            sendPage(200, finished?.status === 'signed_in'
              ? renderDoneCard({ title: `Signed in to ${cloud.cloud}`, noteHtml: closeTab })
              : views++ > 0 && cloud.returnedHtml ? `<p class="eyebrow">Connect ${cloud.cloud}</p>${cloud.returnedHtml(signInHref)}${renderContextList(contextRows(context))}`
              : `<p class="eyebrow">Connect ${cloud.cloud}</p><h1>Sign in to your ${cloud.cloud} account</h1>
<p class="lead">${lead}</p>
${renderContextList(contextRows(context))}
<p><a class="button" href="${signInHref}">Sign in with ${cloud.identityProvider} ↗</a></p>
${cloud.connectNotesHtml}
${params.remember ? '<p class="muted small">Close this tab to keep your current choice. To switch later, ask to sign in again.</p>' : ''}`);
            return;
          }
          if (approving) {
            const form = await ctx.readForm(4096);
            if (!ctx.isSameOriginPost() || form?.get('nonce') !== nonce || !review || !held.current || applying) { ctx.sendStatus(403); return; }
            if (stalePage()) return;
            applying = true;
            const applied = await review.apply().catch((error: unknown) => ({ ok: false, message: error instanceof Error ? error.message : 'Setup failed.' }));
            sendPage(applied.ok ? 200 : 502, applied.ok
              ? renderDoneCard({ title: 'Done', messageHtml: escapeHtml(applied.message), noteHtml: closeTab })
              : `<p class="eyebrow">Connect ${cloud.cloud}</p><h1>Setup did not finish</h1><p>${escapeHtml(applied.message)}</p><p class="muted">${escapeHtml(context.agent)} has the details and can run it again; what was created is reused.</p>`);
            close({ status: 'signed_in', session: held.current, applied });
            return;
          }
          if (!finished && cloud.isCallback(ctx.url)) {
            const retry = `<p><a class="button" href="/${cloud.retryLink}/${nonce}">Try again</a></p>`;
            const providerError = ctx.url.searchParams.get('error');
            const stale = ctx.url.searchParams.get('state') !== state;
            if (providerError || stale || !ctx.url.searchParams.get('code')) {
              const description = ctx.url.searchParams.get('error_description');
              const reason = providerError
                ? `${cloud.identityProvider} said: ${providerError}${description ? ` (${cloud.errorDescription ? cloud.errorDescription(description) : description})` : ''}`
                : stale ? 'This sign-in came from an older Hypervibe page.' : `${cloud.identityProvider} did not send a sign-in code.`;
              process.stderr.write(`${cloud.logName} sign-in callback rejected: ${providerError ?? (stale ? 'state mismatch' : 'no code')}\n`);
              sendPage(400, `<p class="eyebrow">Connect ${cloud.cloud}</p><h1>${cloud.cloud} sign-in did not finish</h1><p>${escapeHtml(reason)}</p>${retry}`);
              return;
            }
            if (exchanging) { ctx.sendStatus(409); return; }
            if (held.pending !== attempt) { ctx.sendStatus(409); return; }
            exchanging = true;
            try {
              const session = await cloud.exchange({ code: ctx.url.searchParams.get('code')!, verifier, redirectUri });
              if (stalePage()) return;
              params.accept?.(session);
              held.current = session;
              const account = params.identity?.();
              if (cloud.saved && account) saveSignIn(cloud.logName, account, session);
              finished = { status: 'signed_in', session };
              review = params.review ? await params.review(session).catch((error: unknown) => {
                if (cloud.logReviewFailure) process.stderr.write(`${cloud.logName} setup preview failed: ${error instanceof Error ? error.message : String(error)}\n`);
                return undefined;
              }) : undefined;
              if (review) {
                sendPage(200, `<p class="eyebrow">Signed in to ${cloud.cloud} · ${escapeHtml(cloud.sessionLabel(session))}</p><h1>${review.titleHtml}</h1><p class="lead">${review.leadHtml}</p>
<ol class="review">${review.items.map((item) => `<li>${item}</li>`).join('')}</ol>
<div class="review-approval"><form method="post" action="/approve/${nonce}"><input type="hidden" name="nonce" value="${nonce}"><button type="submit" data-busy="Setting up… this takes about a minute">${escapeHtml(review.approveLabel)}</button></form>
<p class="muted small">Not right? Close this tab; nothing is changed until you approve.</p></div>`);
                return;
              }
              sendPage(200, renderDoneCard({ title: `Signed in to ${cloud.cloud}`, messageHtml: escapeHtml(cloud.sessionSummary(session)), noteHtml: closeTab }));
            } catch (error) {
              exchanging = false;
              // The code is single-use; leave the page open so the person can sign in again.
              const message = error instanceof Error ? error.message : `${cloud.cloud} sign-in failed.`;
              process.stderr.write(`${cloud.logName} sign-in token exchange failed: ${message}\n`);
              sendPage(502, `<p class="eyebrow">Connect ${cloud.cloud}</p><h1>${cloud.cloud} sign-in did not finish</h1><p>${escapeHtml(message)}</p>${retry}`);
              return;
            }
            close(finished);
            return;
          }
          ctx.sendStatus(404);
        },
      });
    } catch {
      held.cancel = undefined;
      return { status: 'failed', message: SIGN_IN_CALLBACK_UNAVAILABLE };
    }
    if (held.pending !== attempt) {
      await server.close();
      return cancelled;
    }
    const url = `${server.origin}/connect/${nonce}`;
    // Unapproved after sign-in: report the session so the agent can ask in chat instead.
    expiry = setTimeout(() => {
      if (held.pending === attempt && (!finished || (review && !applying))) {
        close(finished ?? { status: 'failed', message: `The ${cloud.cloud} sign-in page expired.` });
      }
    }, 30 * 60 * 1000).unref();
    launchBrowserPage(params.direct ? url.replace('/connect/', '/start/') : url, params.openBrowser);
    return { url, result };
  }
  const pending = await attempt;
  if ('status' in pending) {
    if (held.pending === attempt) held.pending = undefined;
    return pending;
  }
  const waitMs = localPageWaitMs({ created, ...(params.waitMs !== undefined ? { explicitWaitMs: params.waitMs } : {}) });
  const waited = waitMs === 0 ? undefined : await Promise.race([pending.result, new Promise<undefined>((done) => setTimeout(() => done(undefined), waitMs).unref())]);
  if (waited) return waited;
  const where = params.context?.project ? ` for ${params.context.project}` : '';
  const who = params.context?.account ? ` as ${params.context.account}` : '';
  const baseMessage = !canAutoOpenBrowser() || preferLinkInChat()
    ? `Open this link to sign in to ${cloud.cloud}${where}${who}: ${pending.url} — sign in there, then ${requestingAgent()} continues.`
    : `${/^[AEIOU]/.test(cloud.cloud) ? 'An' : 'A'} ${cloud.cloud} sign-in page is open in your browser (${pending.url}). Sign in there, then ${requestingAgent()} continues.`;
  return {
    status: 'waiting',
    url: pending.url,
    ...(params.context?.project ? { project: params.context.project } : {}),
    ...(params.context?.account ? { account: params.context.account } : {}),
    message: withSshHint(baseMessage, pending.url),
  };
}
