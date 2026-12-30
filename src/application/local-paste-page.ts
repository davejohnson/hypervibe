import { execFile } from 'child_process';
import crypto from 'crypto';
import { PASTE_FORM_SCRIPT } from './local-paste-form-script.js';
import { mountLocalTaskRoute } from './local-web-server.js';
import { canAutoOpenBrowser, isNonInteractiveAgentCli, NON_INTERACTIVE_AGENT_CLI_MESSAGE, preferLinkInChat, servingMcpClient, sshForwardHint } from './requesting-agent.js';
import {
  escapeHtml,
  renderContextList,
  renderDoneCard,
  renderLocalPage,
  renderTrustPanel,
  type RenderedLocalPage,
} from '../presentation/local-page-shell.js';

export { escapeHtml };

/**
 * A one-time local page that takes a credential pasted by a person: Hypervibe
 * serves it on 127.0.0.1 behind an unguessable path, links to the provider's
 * page for creating the credential, and receives the value directly. It never
 * passes through chat, a file the person edits, or any remote server. Each
 * caller checks the value against the real service before saving it.
 */
export interface LocalPasteResult {
  status: 'connected' | 'waiting' | 'failed';
  provider: string;
  scope: string;
  url?: string;
  message: string;
}

export interface PastePageSpec {
  /** Browser tab title, for example "Connect Cloudflare". */
  tabTitle: string;
  eyebrow: string;
  /** Heading; may contain trusted HTML built from escaped values. */
  titleHtml: string;
  leadHtml: string;
  rows: Array<[string, string]>;
  /** Where the person gets the value; omitted when Hypervibe knows no page for it. */
  link?: { url: string; label: string; hintHtml: string; copy?: { label: string; value: string } };
  /** Shown in step 1 when there is no link. */
  sourceHintHtml?: string;
  sourceCopy?: { label: string; value: string };
  /** Optional non-secret companion field shown above the secret input (for example a namespace or account ID). */
  extraInput?: { name: string; label: string; placeholder: string; missing: string; value?: string };
  input: { label: string; placeholder: string; button: string; missing: string };
  details?: { summary: string; items: Array<{ name: string; why: string }>; note: string };
  done: { title: string; note: string };
  /** Who the trust panel says the value is never sent to, for example "Claude Code". */
  agent: string;
  /** What the value is checked against before saving, for example "usebillforge.com"; omitted when there is no check. */
  checkedAgainst?: string;
  /** Where it is stored, for example "Saved encrypted on this computer". */
  storedWhere: string;
}

type CopyPageSpec = Pick<PastePageSpec, 'tabTitle' | 'titleHtml' | 'leadHtml' | 'rows' | 'done' | 'agent' | 'storedWhere'> & {
  confirmCopy: true;
  extraInput?: never;
  link?: never;
};

const COPY_ICON = `<svg viewBox="0 0 20 20" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M13 7V4.5A1.5 1.5 0 0 0 11.5 3h-7A1.5 1.5 0 0 0 3 4.5v7A1.5 1.5 0 0 0 4.5 13H7" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>`;
const CHECK_ICON = `<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m4 10.5 4 4 8-9" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

const TASK_FORM_STYLE = `
.steps{list-style:none;padding:0;margin:0 0 1rem}
.steps>li{display:flex;gap:.75rem;margin-bottom:1.1rem}
.steps p{margin:.4rem 0 0}
.num{flex:none;width:1.5rem;height:1.5rem;border:1px solid var(--signal-700);border-radius:2px;color:var(--signal-300);font-family:var(--mono);font-size:.75rem;display:grid;place-items:center;margin-top:.1rem}
.steps>li>div{flex:1;min-width:0}
form{display:flex;gap:.5rem;margin:.6rem 0 .25rem;flex-wrap:wrap}
input[type=password]{flex:1 1 14rem;min-width:0;padding:.5rem .75rem;border:1px solid var(--frame);border-radius:2px;background:var(--ink-950);color:var(--cloud-100);font:.875rem var(--mono)}
input[type=password]::placeholder{color:rgb(147 161 169/.7);font-family:ui-sans-serif,system-ui,sans-serif}
input[type=password]:focus{outline:none;border-color:var(--signal-300);box-shadow:0 0 0 3px rgb(121 217 139/.2)}
.error{color:var(--err);margin:.45rem 0 0}
details{border-top:1px solid var(--frame);padding-top:.85rem}
summary{cursor:pointer;color:#fff}
.perms{margin:.6rem 0;padding-left:1.1rem}
.perms li{margin:.25rem 0}
.copyrow{display:flex;align-items:center;gap:.5rem;flex-wrap:wrap}
.copy{font:.8rem var(--mono);color:#fff;background:var(--ink-950);border:1px solid var(--frame);border-radius:2px;padding:.2rem .45rem;overflow-wrap:anywhere}
.icon-button{min-height:0;width:1.7rem;height:1.7rem;padding:0;justify-content:center;border-color:var(--frame);color:var(--cloud-300)}
.icon-button:hover{color:var(--signal-300)}
.icon-button svg{width:14px;height:14px}
.review{padding-left:1.25rem;margin:0 0 1.25rem}
.review li+li{margin-top:.45rem}
.review-approval{display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px;margin-top:1.25rem;padding-top:1rem;border-top:1px solid var(--frame)}
.review-approval form{margin:0}
.review-approval p{margin:0}
`;

const MULTI_PASTE_STYLE = `
.fields{list-style:none;padding:0;margin:0}
.field{border-top:1px solid var(--frame);padding:.9rem 0}
.field.saved{opacity:.8}
.uselocal{margin:1rem 0}
.donelist{margin-top:1.2rem}
.donelist summary{cursor:pointer}
.fieldname{margin:0 0 .4rem}
.fieldname code,.fromfile code,.sources code,.ok{overflow-wrap:anywhere}
.uselocal h2{font-size:1rem;margin:0}
.sources,.sources ul{list-style:none;padding:0}
.file-source{margin:.75rem 0}
.file-source>code{color:#fff}
.file-source li{display:inline;font-size:.8rem;color:var(--cloud-300)}
.file-source li:not(:last-child)::after{content:", "}
.fieldname code{font-family:var(--mono);color:#fff}
.ok{color:var(--signal-300);font-size:.8rem}
button.secondary{border-color:var(--frame);color:var(--cloud-100)}
#keys{display:block;margin:0}
.inputrow{display:flex;gap:.5rem;margin:.6rem 0 .25rem;flex-wrap:wrap}
.saveall{border-top:1px solid var(--frame);padding-top:.9rem;margin:0}
`;

const COPY_BUTTON_SCRIPT = `document.querySelectorAll('[data-copy]').forEach(function(b){b.addEventListener('click',function(){navigator.clipboard.writeText(b.getAttribute('data-copy')).then(function(){var i=b.innerHTML;b.innerHTML=${JSON.stringify(CHECK_ICON)};b.title='Copied';setTimeout(function(){b.innerHTML=i;b.title='Copy'},1500)})})})`;

export interface TaskPageParams {
  tabTitle: string;
  body: string;
  agent: string;
  storedWhere: string;
  checkedAgainst?: string;
  scriptNonce?: string;
  extraScripts?: Array<{ code: string; nonce?: string }>;
  extraStyles?: string[];
  connectSrcSelf?: boolean;
  expiresMinutes?: number;
  referrerMeta?: 'same-origin' | 'no-referrer';
}

export function renderTaskPage(params: TaskPageParams): RenderedLocalPage {
  const scripts = [
    ...(params.scriptNonce ? [{ code: `${PASTE_FORM_SCRIPT}\n${COPY_BUTTON_SCRIPT}`, nonce: params.scriptNonce }] : []),
    ...(params.extraScripts ?? []),
  ];
  return renderLocalPage({
    tabTitle: params.tabTitle,
    mainHtml: `<div class="task-panel">${params.body}<p id="form-status" class="sr" role="status" aria-atomic="true"></p></div>`,
    afterMainHtml: renderTrustPanel({
      storedWhere: params.storedWhere,
      agent: params.agent,
      checkedAgainst: params.checkedAgainst,
      expiresMinutes: params.expiresMinutes ?? 30,
    }),
    bodyClass: 'primary-actions',
    extraStyles: [TASK_FORM_STYLE, ...(params.extraStyles ?? [])],
    scripts,
    connectSrcSelf: params.connectSrcSelf,
    formActionSelf: true,
    referrerMeta: params.referrerMeta ?? 'same-origin',
  });
}

export function pageShell(params: TaskPageParams): string {
  return renderTaskPage(params).html;
}

function renderPastePageView(spec: PastePageSpec | CopyPageSpec, state: { nonce: string; scriptNonce?: string; csrf?: string; error?: string; connected?: string }): RenderedLocalPage {
  const rows = renderContextList(spec.rows);
  if ('confirmCopy' in spec) {
    const body = state.connected
      ? renderDoneCard({ title: spec.done.title, messageHtml: escapeHtml(state.connected), noteHtml: escapeHtml(spec.done.note) })
      : `<h1>${spec.titleHtml}</h1><p class="lead">${spec.leadHtml}</p>${rows}
<form method="post" action="/connect/${state.nonce}">
<input type="hidden" name="csrf" value="${state.csrf}">
<button type="submit" name="copy" value="yes" data-busy="Copying…">Copy key</button></form>
${state.error ? `<p class="error" role="alert">${escapeHtml(state.error)}</p>` : ''}`;
    return renderTaskPage({ tabTitle: spec.tabTitle, body, agent: spec.agent, storedWhere: spec.storedWhere, scriptNonce: state.scriptNonce });
  }
  const copy = spec.link?.copy ?? spec.sourceCopy;
  const body = state.connected
    ? renderDoneCard({
      title: spec.done.title,
      messageHtml: escapeHtml(state.connected),
      noteHtml: `${escapeHtml(spec.done.note)} You can close this tab; ${escapeHtml(spec.agent)} continues from here.`,
    })
    : `<p class="eyebrow">${escapeHtml(spec.eyebrow)}</p>
<h1>${spec.titleHtml}</h1>
<p class="lead">${spec.leadHtml}</p>
${rows}
<ol class="steps">
  <li><span class="num">1</span><div>${spec.link ? `<a class="button" href="${escapeHtml(spec.link.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(spec.link.label)} ↗</a>
    <p class="muted">${spec.link.hintHtml}</p>` : `<p>${spec.sourceHintHtml ?? 'Copy the value from the service that issued it.'}</p>`}${copy ? `
    <p class="copyrow"><span class="muted">${escapeHtml(copy.label)}</span> <code class="copy">${escapeHtml(copy.value)}</code> <button type="button" class="icon-button" data-copy="${escapeHtml(copy.value)}" aria-label="Copy" title="Copy">${COPY_ICON}</button></p>` : ''}</div></li>
  <li><span class="num">2</span><div><p>Paste it here:</p>
<form method="post" action="/connect/${state.nonce}" autocomplete="off">
  <input type="hidden" name="nonce" value="${state.nonce}">
  ${spec.extraInput ? `<label class="sr" for="extra">${escapeHtml(spec.extraInput.label)}</label>
  <input id="extra" type="text" name="${escapeHtml(spec.extraInput.name)}" placeholder="${escapeHtml(spec.extraInput.placeholder)}"${spec.extraInput.value ? ` value="${escapeHtml(spec.extraInput.value)}"` : ''} required spellcheck="false" autocapitalize="off" style="margin-bottom:.6rem">` : ''}
  <label class="sr" for="token">${escapeHtml(spec.input.label)}</label>
  <input id="token" type="password" name="token" placeholder="${escapeHtml(spec.input.placeholder)}" required spellcheck="false" autocapitalize="off"${spec.extraInput && !spec.extraInput.value ? '' : ' autofocus'}>
  <button type="submit">${escapeHtml(spec.input.button)}</button>
</form>
${state.error ? `<p class="error" role="alert">${escapeHtml(state.error)}</p>` : ''}</div></li>
</ol>
${spec.details ? `<details><summary>${escapeHtml(spec.details.summary)}</summary><ul class="perms">
${spec.details.items.map((entry) => `  <li><strong>${escapeHtml(entry.name)}</strong> <span class="muted">to ${escapeHtml(entry.why)}</span></li>`).join('\n')}
</ul><p class="muted small">${escapeHtml(spec.details.note)}</p></details>` : ''}`;
  return renderTaskPage({
    tabTitle: spec.tabTitle, body, agent: spec.agent, storedWhere: spec.storedWhere,
    ...(spec.checkedAgainst ? { checkedAgainst: spec.checkedAgainst } : {}),
    ...(state.scriptNonce ? { scriptNonce: state.scriptNonce } : {}),
  });
}

export function renderPastePage(spec: PastePageSpec, state: { nonce: string; scriptNonce?: string; error?: string; connected?: string }): string {
  return renderPastePageView(spec, state).html;
}

const SAVE_IN_PROGRESS = 'Another save is in progress. Check the tab where you started it or ask your agent for the result.';
async function acceptValue(accept: () => Promise<{ ok: true; message: string; scope?: string } | { ok: false; error: string }>) {
  try { return await accept(); }
  catch { return { ok: false as const, error: 'Hypervibe could not confirm this save. Check whether the value was saved before trying again.' }; }
}

interface ActivePage {
  url: string;
  result: Promise<LocalPasteResult>;
  settled?: LocalPasteResult;
}

const active = new Map<string, ActivePage>();

export function openInBrowser(url: string): void {
  if (!servingMcpClient()) {
    const ssh = sshForwardHint(url);
    process.stderr.write(`Open this link in your browser: ${url}${ssh ? `\n${ssh}` : ''}\n`);
  }
  if (!canAutoOpenBrowser()) return;
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  execFile(command, [url], () => {});
}

/** Opens a local or provider page in the browser unless the caller is a coding agent that receives links in chat. */
export function launchBrowserPage(url: string, override?: (url: string) => void): void {
  if (preferLinkInChat()) return;
  (override ?? openInBrowser)(url);
}

/** How long to wait before returning a waiting link. Coding agents over MCP get newly opened links straight away. */
export function localPageWaitMs(options: { created: boolean; explicitWaitMs?: number; companionMs?: number; cliMs?: number; followUpMs?: number }): number {
  if (options.explicitWaitMs !== undefined) return options.explicitWaitMs;
  if (preferLinkInChat()) return options.created ? 0 : (options.followUpMs ?? 30_000);
  return servingMcpClient() ? (options.companionMs ?? 4 * 60 * 1000) : (options.cliMs ?? 30 * 60 * 1000);
}

/** Appends a one-line port-forwarding hint when running over SSH. */
export function withSshHint(message: string, url: string): string {
  const ssh = sshForwardHint(url);
  return ssh ? `${message} ${ssh}` : message;
}

/**
 * Opens (or reuses) a paste page on Hypervibe's shared local task server and waits
 * up to `waitMs` for the person to finish. Under MCP the page keeps listening
 * afterwards, so a later call picks up the result; a CLI command waits for the
 * page's whole lifetime.
 */
export async function servePastePage(params: {
  /** One page per key; a second request reuses it. */
  key: string;
  provider: string;
  scope: string;
  spec: PastePageSpec | CopyPageSpec;
  /** Checks and saves the pasted value (plus optional extraInput value). Its message is shown on success. */
  accept: (value: string, extraValue?: string) => Promise<{ ok: true; message: string; scope?: string } | { ok: false; error: string }>;
  waitMs?: number;
  openBrowser?: (url: string) => void;
}): Promise<LocalPasteResult> {
  if (!params.openBrowser && params.waitMs === undefined && isNonInteractiveAgentCli()) {
    return { status: 'failed', provider: params.provider, scope: params.scope, message: NON_INTERACTIVE_AGENT_CLI_MESSAGE };
  }
  let entry = active.get(params.key);
  if (entry?.settled?.status === 'connected') return entry.settled;
  const created = !entry;
  if (!entry) {
    const nonce = crypto.randomBytes(24).toString('base64url');
    const csrf = crypto.randomBytes(32).toString('base64url');
    let resolve!: (result: LocalPasteResult) => void;
    const result = new Promise<LocalPasteResult>((done) => { resolve = done; });
    let saving = false;
    let disposeRoute: (() => void) | undefined;

    const mounted = await mountLocalTaskRoute({
      referrerPolicy: 'same-origin',
      matches: (url) => url.pathname === `/connect/${nonce}`,
      handle: async (ctx) => {
        const scriptNonce = crypto.randomBytes(16).toString('base64');
        const send = (state: { error?: string; connected?: string }, status = 200) => {
          const rendered = renderPastePageView(params.spec, { nonce, scriptNonce, csrf, ...state });
          ctx.sendHtml(rendered.html, rendered.csp, status);
        };
        if (ctx.method === 'GET') {
          send(entry?.settled?.status === 'connected' ? { connected: entry.settled.message } : {});
          return;
        }
        if (ctx.method !== 'POST' || !ctx.isSameOriginPost()) { ctx.sendStatus(403); return; }
        const form = await ctx.readForm(8192);
        const copy = 'confirmCopy' in params.spec;
        const value = copy ? (form?.get('copy') === 'yes' && !form.has('token') ? 'yes' : '') : form?.get('token')?.trim() ?? '';
        const extraValue = params.spec.extraInput ? (form?.get(params.spec.extraInput.name)?.trim() ?? '') : undefined;
        if (!(copy ? form?.get('csrf') === csrf : form?.get('nonce') === nonce) || !value) {
          send({ error: 'confirmCopy' in params.spec ? 'Confirm the copy on this page.' : params.spec.input.missing }, 400);
          return;
        }
        if (params.spec.extraInput && !extraValue) { send({ error: params.spec.extraInput.missing }, 400); return; }
        if (entry?.settled) { send({ connected: entry.settled.message }); return; }
        if (saving) { send({ error: SAVE_IN_PROGRESS }, 409); return; }
        saving = true;
        const outcome = await acceptValue(() => params.accept(value, extraValue));
        saving = false;
        if (!outcome.ok) { send({ error: outcome.error }, 400); return; }
        const settled: LocalPasteResult = { status: 'connected', provider: params.provider, scope: outcome.scope ?? params.scope, message: outcome.message };
        entry!.settled = settled;
        send({ connected: outcome.message });
        resolve(settled);
        setTimeout(() => { disposeRoute?.(); active.delete(params.key); }, 2000).unref();
      },
    });
    disposeRoute = mounted.dispose;
    const url = `${mounted.origin}/connect/${nonce}`;
    // Give up quietly after 30 minutes; a new request opens a fresh page.
    setTimeout(() => { if (!entry?.settled) { mounted.dispose(); active.delete(params.key); } }, 30 * 60 * 1000).unref();
    entry = { url, result };
    active.set(params.key, entry);
    launchBrowserPage(url, params.openBrowser);
  }
  const waitMs = localPageWaitMs({ created, ...(params.waitMs !== undefined ? { explicitWaitMs: params.waitMs } : {}) });
  const waited = waitMs === 0 ? entry.settled : await Promise.race([
    entry.result,
    new Promise<undefined>((done) => setTimeout(() => done(undefined), waitMs).unref()),
  ]);
  const pageName = params.spec.tabTitle.replace(/^Connect /, '');
  const open = !canAutoOpenBrowser() || preferLinkInChat()
    ? `Open this link in your browser for ${pageName}: ${entry.url} — finish there, then ${params.spec.agent} continues.`
    : `A ${pageName} page is open in your browser (${entry.url}). Finish there, then ${params.spec.agent} continues.`;
  return waited ?? {
    status: 'waiting', provider: params.provider, scope: params.scope,
    ...unfinishedPage({ url: entry.url, staysOpen: servingMcpClient() || params.waitMs !== undefined,
      open: withSshHint(open, entry.url) }),
  };
}

// ---------------------------------------------------------------- Several keys on one page

export interface PasteField {
  /** Form field id; also the setting name shown, for example ANTHROPIC_API_KEY. */
  id: string;
  /** The project's explanation of what uses this key. */
  description?: string;
  /** Where the value is created, with an optional suggested name to copy. */
  link?: { url: string; label: string; hintHtml: string; copy?: { label: string; value: string } };
  /** Offer "Generate a random value" only when the caller has established app ownership. */
  allowGenerate?: boolean;
  /** A note such as "Delete the old key in Anthropic after this". */
  noteHtml?: string;
  /** A local file that already has this value (".env.staging"); the page offers to use it without showing it. */
  fromFile?: string;
  /** The app runs without this value, so the page offers "Skip for now". */
  optional?: boolean;
}

export interface MultiPastePageSpec {
  tabTitle: string;
  eyebrow: string;
  titleHtml: string;
  leadHtml: string;
  rows: Array<[string, string]>;
  fields: PasteField[];
  agent: string;
  storedWhere: string;
  doneTitle: string;
}

function renderMultiPastePageView(spec: MultiPastePageSpec, state: { nonce: string; scriptNonce: string; saved: Record<string, string>; errors: Record<string, string>; message?: string; finished?: string }): RenderedLocalPage {
  const rows = renderContextList(spec.rows);
  const remaining = spec.fields.filter((field) => !state.saved[field.id]).length;
  const items = spec.fields.map((field) => {
    const saved = state.saved[field.id];
    const id = escapeHtml(field.id);
    const head = `<p class="fieldname"><code>${id}</code>${field.optional && !saved ? ' <span class="muted small">optional</span>' : ''}${saved ? ` <span class="ok">✓ ${escapeHtml(saved)}</span>` : ''}</p>`;
    if (saved) return `<li class="field saved" data-field="${id}">${head}${field.noteHtml ? `<p class="muted small">${field.noteHtml}</p>` : ''}</li>`;
    const description = field.description ? `<p>${escapeHtml(field.description)}</p>` : '';
    const link = field.link ? `<p><a class="button" href="${escapeHtml(field.link.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(field.link.label)} ↗</a></p>
<p class="muted">${field.link.hintHtml}</p>${field.link.copy ? `<p class="copyrow"><span class="muted">${escapeHtml(field.link.copy.label)}</span> <code class="copy">${escapeHtml(field.link.copy.value)}</code> <button type="button" class="icon-button" data-copy="${escapeHtml(field.link.copy.value)}" aria-label="Copy" title="Copy">${COPY_ICON}</button></p>` : ''}`
      : `<p class="muted">Paste the new value from wherever it was issued${field.allowGenerate ? ', or generate one if it is a secret only your app uses' : ''}.</p>`;
    const fromFile = field.fromFile
      ? `<p class="fromfile">Source file <code>${escapeHtml(field.fromFile)}</code></p>
<button type="submit" name="fromfile" value="${id}" class="secondary" data-busy="Saving file value…">Save file value</button>`
      : '';
    return `<li class="field" data-field="${id}">${head}<div class="entry">${description}${fromFile}${link}
<div class="inputrow">
  <label class="sr" for="v-${id}">${id}</label>
  <input id="v-${id}" type="password" name="value:${id}" placeholder="Paste the new ${id}" spellcheck="false" autocapitalize="off">
  <button type="submit" name="save" value="${id}">Save</button>${field.allowGenerate ? `<button type="submit" name="generate" value="${id}" class="secondary" data-busy="Generating…">Generate</button>` : ''}${field.optional ? `<button type="submit" name="skip" value="${id}" class="secondary" data-busy="Skipping…">Skip for now</button>` : ''}
</div></div>
<p class="error" role="alert"${state.errors[field.id] ? '' : ' hidden'}>${escapeHtml(state.errors[field.id] ?? '')}</p></li>`;
  });
  // Finished keys are tucked away so what is left to do is all that shows.
  const done = spec.fields.length - remaining;
  const openItems = items.filter((_, index) => !state.saved[spec.fields[index]!.id]).join('\n');
  const doneItems = items.filter((_, index) => state.saved[spec.fields[index]!.id]).join('\n');
  const local = spec.fields.filter((field) => field.fromFile && !state.saved[field.id]);
  const groups = new Map<string, string[]>();
  for (const field of local) {
    const file = field.fromFile!;
    if (!groups.has(file)) groups.set(file, []);
    groups.get(file)!.push(field.id);
  }
  const sources = [...groups].map(([file, keys]) => `<li class="file-source"><code>${escapeHtml(file)}</code>
<ul>${keys.map(key => `<li data-source-key="${escapeHtml(key)}"><code>${escapeHtml(key)}</code></li>`).join('')}</ul></li>`).join('');
  const body = state.finished
    ? renderDoneCard({
      title: spec.doneTitle,
      messageHtml: escapeHtml(state.finished),
      noteHtml: `You can close this tab; ${escapeHtml(spec.agent)} continues from here.`,
    })
    : `<p class="eyebrow">${escapeHtml(spec.eyebrow)}</p>
<h1>${spec.titleHtml}</h1>
<p class="lead">${spec.leadHtml}</p>
${rows}
<p class="muted small">Save each key as you go, or fill them in and save all at once.</p>
<form id="keys" method="post" action="/connect/${state.nonce}" autocomplete="off"><input type="hidden" name="nonce" value="${state.nonce}">
<noscript><button type="submit" hidden disabled></button></noscript>
${local.length > 1 ? `<section class="uselocal" aria-label="Values found on this computer"><h2>Values found on this computer</h2>
<ul class="sources">${sources}</ul><button type="submit" name="fromfile" value="*" data-busy="Saving ${local.length} file values…">Save ${local.length} file values</button></section>` : ''}
<p class="error" id="save-error" role="alert"${state.message ? '' : ' hidden'}>${escapeHtml(state.message ?? '')}</p>
<ol class="fields">${openItems}</ol>
${remaining > 1 ? '<p class="saveall"><button type="submit" name="save" value="*" data-busy="Saving values…">Save all</button></p>' : ''}
<details class="donelist"${done ? '' : ' hidden'}><summary><span class="ok">✓</span> <span id="donecount">${done}</span> of ${spec.fields.length} done</summary><ol class="fields" id="donefields">${doneItems}</ol></details>
</form>`;
  return renderTaskPage({
    tabTitle: spec.tabTitle, body, agent: spec.agent, storedWhere: spec.storedWhere,
    scriptNonce: state.scriptNonce, extraStyles: [MULTI_PASTE_STYLE], connectSrcSelf: true, expiresMinutes: 60,
  });
}

/**
 * What to report when the person did not finish the page in time. An MCP server
 * keeps serving the page, so its address is still good. A single CLI command
 * ends when it returns and its page ends with it, so the address is left out
 * rather than pointing at nothing.
 */
export function unfinishedPage(params: { url: string; staysOpen: boolean; open: string }): { url?: string; message: string } {
  return params.staysOpen ? { url: params.url, message: params.open }
    : { message: 'The page in your browser was not finished and has now closed. Run the same command again to reopen it.' };
}

/**
 * One local page for several values, each saved independently (so a long
 * rotation survives a mistake on one key). Resolves when every field is saved.
 */
export async function serveMultiPastePage(params: {
  key: string;
  provider: string;
  scope: string;
  spec: MultiPastePageSpec;
  /** Checks and saves one field; generate=true asks Hypervibe to create a random value. */
  accept: (field: string, value: string | { generate: true } | { fromFile: true }) => Promise<{ ok: true; message: string } | { ok: false; error: string }>;
  waitMs?: number;
  openBrowser?: (url: string) => void;
}): Promise<LocalPasteResult & { saved?: string[]; skipped?: string[] }> {
  if (!params.openBrowser && params.waitMs === undefined && isNonInteractiveAgentCli()) {
    return { status: 'failed', provider: params.provider, scope: params.scope, message: NON_INTERACTIVE_AGENT_CLI_MESSAGE };
  }
  let entry = active.get(params.key);
  if (entry?.settled?.status === 'connected') return entry.settled;
  const created = !entry;
  if (!entry) {
    const nonce = crypto.randomBytes(24).toString('base64url');
    const saved: Record<string, string> = {};
    const skipped = new Set<string>();
    const errors: Record<string, string> = {};
    let resolve!: (result: LocalPasteResult) => void;
    const result = new Promise<LocalPasteResult>((done) => { resolve = done; });
    let saving = false;
    let disposeRoute: (() => void) | undefined;

    const mounted = await mountLocalTaskRoute({
      referrerPolicy: 'same-origin',
      matches: (url) => url.pathname === `/connect/${nonce}`,
      handle: async (ctx) => {
        const scriptNonce = crypto.randomBytes(16).toString('base64');
        const sendHtml = (status = 200, finished?: string, message?: string) => {
          const rendered = renderMultiPastePageView(params.spec, {
            nonce, scriptNonce, saved, errors,
            ...(message ? { message } : {}), ...(finished ? { finished } : {}),
          });
          ctx.sendHtml(rendered.html, rendered.csp, status);
        };
        if (ctx.method === 'GET') { sendHtml(200, entry?.settled?.message); return; }
        if (ctx.method !== 'POST' || !ctx.isSameOriginPost()) { ctx.sendStatus(403); return; }
        const form = await ctx.readForm(8192);
        const asJson = ctx.request.headers['x-hv-fetch'] === '1';
        const reply = (status: number, finished?: string, message?: string) => asJson
          ? ctx.sendJson({ saved, errors, ...(message ? { message } : {}), ...(finished ? { finished } : {}) }, status)
          : sendHtml(status, finished, message);
        if (!form || form.get('nonce') !== nonce) { reply(400); return; }
        if (entry?.settled) { reply(200, entry.settled.message); return; }
        if (saving) { reply(409, undefined, SAVE_IN_PROGRESS); return; }
        const open = params.spec.fields.filter((candidate) => !saved[candidate.id]);
        const generateId = form.get('generate');
        const fromFileId = form.get('fromfile');
        const saveId = form.get('save');
        const skipId = form.get('skip');
        if (skipId) {
          const target = open.find((candidate) => candidate.id === skipId && candidate.optional);
          if (!target) { reply(400); return; }
          delete errors[target.id];
          saved[target.id] = 'skipped for now';
          skipped.add(target.id);
        }
        const targets = skipId ? [] : generateId
          ? open.filter((candidate) => candidate.id === generateId && candidate.allowGenerate)
          : fromFileId
            ? open.filter((candidate) => candidate.fromFile && (fromFileId === '*' || candidate.id === fromFileId))
            : saveId === '*' ? open.filter((candidate) => form.get(`value:${candidate.id}`)?.trim()) : open.filter((candidate) => candidate.id === saveId);
        if (!targets.length && !skipId) {
          const first = saveId === '*' ? open[0] : undefined;
          if (first) errors[first.id] = 'Paste at least one value, then save.';
          reply(400); return;
        }
        saving = true;
        let failed = false;
        for (const target of targets) {
          const value = form.get(`value:${target.id}`)?.trim() ?? '';
          if (!generateId && !fromFileId && !value) { errors[target.id] = `Paste the new ${target.id}, or leave it for later.`; failed = true; continue; }
          const outcome = await acceptValue(() => params.accept(target.id, generateId ? { generate: true } : fromFileId ? { fromFile: true } : value));
          if (!outcome.ok) { errors[target.id] = outcome.error; failed = true; continue; }
          delete errors[target.id];
          saved[target.id] = outcome.message;
        }
        saving = false;
        if (params.spec.fields.every((candidate) => saved[candidate.id])) {
          const kept = Object.keys(saved).filter((id) => !skipped.has(id));
          const message = skipped.size ? `${kept.length} saved, ${skipped.size} skipped for now.` : `All ${params.spec.fields.length} values are saved.`;
          const settled: LocalPasteResult & { saved?: string[]; skipped?: string[] } = { status: 'connected', provider: params.provider, scope: params.scope, message, saved: kept,
            ...(skipped.size ? { skipped: [...skipped] } : {}) };
          entry!.settled = settled;
          reply(200, message);
          resolve(settled);
          setTimeout(() => { disposeRoute?.(); active.delete(params.key); }, 2000).unref();
          return;
        }
        reply(failed ? 400 : 200);
      },
    });
    disposeRoute = mounted.dispose;
    const url = `${mounted.origin}/connect/${nonce}`;
    setTimeout(() => { if (!entry?.settled) { mounted.dispose(); active.delete(params.key); } }, 60 * 60 * 1000).unref();
    entry = { url, result };
    active.set(params.key, entry);
    launchBrowserPage(url, params.openBrowser);
  }
  const waitMs = localPageWaitMs({ created, ...(params.waitMs !== undefined ? { explicitWaitMs: params.waitMs } : {}), cliMs: 60 * 60 * 1000 });
  const waited = waitMs === 0 ? entry.settled : await Promise.race([
    entry.result,
    new Promise<undefined>((done) => setTimeout(() => done(undefined), waitMs).unref()),
  ]);
  const open = !canAutoOpenBrowser() || preferLinkInChat()
    ? `Open this link in your browser to enter the new values: ${entry.url} — finish there, then ${params.spec.agent} continues.`
    : `A page for the new values is open in your browser (${entry.url}). Finish there, then ${params.spec.agent} continues.`;
  return waited ?? {
    status: 'waiting', provider: params.provider, scope: params.scope,
    ...unfinishedPage({ url: entry.url, staysOpen: servingMcpClient() || params.waitMs !== undefined,
      open: withSshHint(open, entry.url) }),
  };
}
