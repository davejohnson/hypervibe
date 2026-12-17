import crypto from 'crypto';
import { escapeHtml, launchBrowserPage, localPageWaitMs, renderTaskPage, withSshHint } from './local-paste-page.js';
import { mountLocalTaskRoute } from './local-web-server.js';
import { canAutoOpenBrowser, preferLinkInChat } from './requesting-agent.js';
import { renderContextList, type RenderedLocalPage } from '../presentation/local-page-shell.js';

/**
 * A local page where the owner copies one secret Hypervibe keeps for their app.
 * The value travels from the store to this computer's browser and nowhere else:
 * it is never in the page's HTML, the command result or any log, and only a
 * click on the page itself can fetch it.
 */
export interface RevealPageSpec {
  tabTitle: string;
  /** The setting's name, for example FLOW_SCRIPT_KEY. */
  name: string;
  leadHtml: string;
  rows: Array<[string, string]>;
  agent: string;
  /** "Read from Google Secret Manager for staging" */
  readFrom: string;
}

export interface LocalRevealResult {
  status: 'viewed' | 'waiting';
  url?: string;
  message: string;
}

const LIFETIME_MINUTES = 10;

interface ActiveReveal { url: string; result: Promise<LocalRevealResult>; settled?: LocalRevealResult; dispose: () => void }
const active = new Map<string, ActiveReveal>();

function renderRevealPageView(spec: RevealPageSpec, state: { nonce: string; scriptNonce: string }): RenderedLocalPage {
  const rows = renderContextList(spec.rows);
  const body = `<p class="eyebrow">Copy a key</p>
<h1>Copy <span class="nowrap">${escapeHtml(spec.name)}</span></h1>
<p class="lead">${spec.leadHtml}</p>
${rows}
<p><button type="button" id="copy">Copy to clipboard</button> <button type="button" id="show">Show it</button></p>
<p id="status" class="muted" role="status"></p>
<p><code id="value" class="copy" hidden></code></p>`;
  const script = `(function(){
var status=document.getElementById('status'),out=document.getElementById('value');
function fetchValue(){return fetch(location.pathname,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:'nonce=${state.nonce}'}).then(function(r){if(!r.ok)throw new Error();return r.json();}).then(function(j){return j.value;});}
function failed(){status.textContent='Hypervibe could not read the key. Close this tab and ask again.';status.className='error';}
function copied(){status.textContent='Copied. Paste it where it is needed, then close this tab.';status.className='muted';}
function plainCopy(){return fetchValue().then(function(v){return navigator.clipboard.writeText(v);});}
document.getElementById('copy').addEventListener('click',function(){
// Safari only allows a clipboard write that starts inside the click, so hand it the pending value.
if(window.ClipboardItem&&navigator.clipboard&&navigator.clipboard.write){var blob=fetchValue().then(function(v){return new Blob([v],{type:'text/plain'});});
navigator.clipboard.write([new ClipboardItem({'text/plain':blob})]).then(copied).catch(function(){plainCopy().then(copied).catch(failed);});return;}
plainCopy().then(copied).catch(failed);});
document.getElementById('show').addEventListener('click',function(){fetchValue().then(function(v){out.textContent=v;out.hidden=false;status.textContent='Shown below. Close this tab when you are done.';}).catch(failed);});
})();`;
  return renderTaskPage({
    tabTitle: spec.tabTitle,
    body,
    agent: spec.agent,
    storedWhere: spec.readFrom,
    extraScripts: [{ code: script, nonce: state.scriptNonce }],
    connectSrcSelf: true,
    expiresMinutes: LIFETIME_MINUTES,
  });
}

export function renderRevealPage(spec: RevealPageSpec, state: { nonce: string; scriptNonce: string }): string {
  return renderRevealPageView(spec, state).html;
}

/**
 * Opens (or reuses) a reveal page on Hypervibe's shared local task server and waits
 * up to `waitMs` for the owner to fetch the value. The result says only whether it was viewed.
 */
export async function serveRevealPage(params: {
  key: string;
  spec: RevealPageSpec;
  /** Reads the value at the moment the owner asks for it. */
  read: () => Promise<{ value: string } | { error: string }>;
  waitMs?: number;
  openBrowser?: (url: string) => void;
}): Promise<LocalRevealResult> {
  let entry = active.get(params.key);
  const isNew = !entry;
  if (!entry) {
    const nonce = crypto.randomBytes(24).toString('base64url');
    let resolve!: (result: LocalRevealResult) => void;
    const result = new Promise<LocalRevealResult>((done) => { resolve = done; });
    let created: ActiveReveal;

    const mounted = await mountLocalTaskRoute({
      referrerPolicy: 'same-origin',
      matches: (url) => url.pathname === `/view/${nonce}`,
      handle: async (ctx) => {
        if (ctx.method === 'GET') {
          const scriptNonce = crypto.randomBytes(16).toString('base64');
          const rendered = renderRevealPageView(params.spec, { nonce, scriptNonce });
          ctx.sendHtml(rendered.html, rendered.csp);
          return;
        }
        if (ctx.method !== 'POST' || !ctx.isSameOriginPost()) { ctx.sendStatus(403); return; }
        const form = await ctx.readForm(1024);
        if (form?.get('nonce') !== nonce) { ctx.sendStatus(403); return; }
        const read = await params.read().catch(() => ({ error: 'unavailable' }));
        if ('error' in read) { ctx.sendStatus(502); return; }
        ctx.sendJson({ value: read.value });
        if (!created.settled) {
          created.settled = { status: 'viewed', message: `${params.spec.name} was copied or shown on the local page.` };
          resolve(created.settled);
          // Stay up briefly so "Show it" still works after "Copy", then stop listening.
          setTimeout(() => { mounted.dispose(); active.delete(params.key); }, 30 * 1000).unref();
        }
      },
    });
    created = { url: `${mounted.origin}/view/${nonce}`, result, dispose: mounted.dispose };
    setTimeout(() => { if (!created.settled) { mounted.dispose(); active.delete(params.key); } }, LIFETIME_MINUTES * 60 * 1000).unref();
    entry = created;
    active.set(params.key, entry);
    launchBrowserPage(entry.url, params.openBrowser);
  }
  if (entry.settled) return entry.settled;
  const waitMs = localPageWaitMs({
    created: isNew,
    ...(params.waitMs !== undefined ? { explicitWaitMs: params.waitMs } : {}),
    companionMs: 60 * 1000,
    cliMs: LIFETIME_MINUTES * 60 * 1000,
  });
  const waited = waitMs === 0 ? entry.settled : await Promise.race([
    entry.result,
    new Promise<undefined>((done) => setTimeout(() => done(undefined), waitMs).unref()),
  ]);
  const baseMessage = !canAutoOpenBrowser() || preferLinkInChat()
    ? `Open this link in your browser to copy ${params.spec.name}: ${entry.url} (closes in ${LIFETIME_MINUTES} minutes).`
    : `A page to copy ${params.spec.name} is open in your browser (${entry.url}). It closes in ${LIFETIME_MINUTES} minutes.`;
  return waited ?? {
    status: 'waiting', url: entry.url,
    message: withSshHint(baseMessage, entry.url),
  };
}

/** Test hook: forget open pages so each test starts clean. */
export function resetRevealPagesForTests(): void {
  for (const entry of active.values()) entry.dispose();
  active.clear();
}
