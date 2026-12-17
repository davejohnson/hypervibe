import { createHash } from 'node:crypto';
import { localPageTheme, localTaskHeader, wordmark } from './local-page-theme.js';
import { localFormProgressStyle } from '../utils/local-form-progress.js';
import { LOCAL_PAGE_ICON_LINK } from '../utils/local-page-icon.js';

export function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

export interface RenderedLocalPage {
  html: string;
  csp: string;
}

export interface LocalPageScript {
  code: string;
  nonce?: string;
}

export interface LocalPageOptions {
  tabTitle: string;
  /** Optional custom brand markup in the top masthead (defaults to the Hypervibe wordmark). */
  brandHtml?: string;
  /** Optional skip link rendered before the masthead. */
  skipLink?: { href: string; label: string };
  /** Primary page body rendered inside `<main>`. */
  mainHtml: string;
  /** Optional navigation or trust panel rendered after `<main>`. */
  afterMainHtml?: string;
  /** Optional class name(s) applied to `<body>`. */
  bodyClass?: string;
  /** Base stylesheet; defaults to `localPageTheme`. */
  baseStyle?: string;
  /** Additional `<style>` blocks, each automatically SHA-256 hashed into `style-src`. */
  extraStyles?: string[];
  /** Inline scripts, authorized via SHA-256 hash or per-response nonce in `script-src`. */
  scripts?: LocalPageScript[];
  connectSrcSelf?: boolean;
  formActionSelf?: boolean;
  referrerMeta?: 'same-origin' | 'no-referrer';
}

const sha256Source = (text: string): string => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;

/** Shared layout styles for all local task, approval, review, secret, and sign-in pages. */
export const localShellStyle = `
${localFormProgressStyle}
:root { --page-width: 800px; }
body { font-size: 14px; line-height: 1.55; overflow-wrap: anywhere; }
.local-mast, main, .page-footer { width: min(var(--page-width), calc(100% - 28px)); margin-inline: auto; }
.local-mast { margin-top: clamp(20px, 7vh, 56px); }
main { padding: 0; }
.page-footer { margin-block: 1rem 3rem; }
.brand { text-decoration: none; }
a { color: var(--signal); text-underline-offset: .2em; }
strong { color: #fff; font-weight: 600; }
.nowrap { white-space: nowrap; }
.muted { color: var(--muted); }
.small { font-size: .82rem; }
.lead { margin: 0 0 1.25rem; }
.primary-actions button[aria-busy=true] { border-style: dashed; opacity: 1; }
button[hidden], [hidden] { display: none !important; }
.done { text-align: center; padding: .5rem 0; }
.done h1 { margin-bottom: .5rem; }
.done p { margin: .45rem 0 0; }
.tick { width: 2.75rem; height: 2.75rem; margin: 0 auto .75rem; border: 1px solid var(--signal-700); border-radius: 2px; background: var(--signal-950); color: var(--signal-300); font-size: 1.4rem; display: grid; place-items: center; }
.trust { font-size: .82rem; }
.trust ul { margin: .4rem 0 0; padding-left: 1.15rem; }
.trust li { margin: .22rem 0; }
.trust strong { font-family: var(--mono); font-size: .72rem; letter-spacing: .08em; text-transform: uppercase; color: var(--signal-300); font-weight: 500; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
`;

/** Who asked and why, so the person knows exactly what they are approving or signing in for. */
export interface ConnectContext {
  /** Coding agent product name, for example "Claude Code" or "Codex". */
  agent: string;
  project?: string;
  repository?: string;
  environment?: string;
  /** Expected account when re-signing into a project's chosen cloud login. */
  account?: string;
  /** What Hypervibe will do with the access, as a phrase after "to", for example "move staging.example.com to Google Cloud". */
  purpose?: string;
}

/** The rows every local task page shows: who asked, for which project, environment and expected account. */
export function contextRows(context: ConnectContext): Array<[string, string]> {
  return [
    ['Requested by', context.agent],
    ...(context.project ? [['Project', context.repository ? `${context.project} (${context.repository})` : context.project] as [string, string]] : []),
    ...(context.environment ? [['Environment', context.environment] as [string, string]] : []),
    ...(context.account ? [['Account', context.account] as [string, string]] : []),
  ];
}

export function renderContextList(rows: ReadonlyArray<readonly [string, string]>): string {
  if (!rows.length) return '';
  return `<dl class="context">${rows.map(([key, value]) => `<dt>${escapeHtml(key)}</dt><dd>${escapeHtml(value)}</dd>`).join('')}</dl>`;
}

export function renderDoneCard(params: { title: string; messageHtml?: string; noteHtml?: string }): string {
  return `<section class="done"><div class="tick" aria-hidden="true">✓</div><h1>${escapeHtml(params.title)}</h1>${params.messageHtml ? `<p>${params.messageHtml}</p>` : ''}${params.noteHtml ? `<p class="muted">${params.noteHtml}</p>` : ''}</section>`;
}

export function renderTrustPanel(params: {
  storedWhere: string;
  agent: string;
  checkedAgainst?: string;
  expiresMinutes?: number;
}): string {
  const expiry = params.expiresMinutes !== undefined ? `Link expires in ${params.expiresMinutes} minutes.` : '';
  const checked = params.checkedAgainst ? `Checked against ${escapeHtml(params.checkedAgainst)} before saving. ` : '';
  const third = checked || expiry ? `<li>${checked}${expiry}</li>` : '';
  return `<section class="trust support-panel" aria-label="How this is handled"><strong>How this is handled</strong><ul>
<li>Served on this computer only (127.0.0.1); loads nothing from the internet.</li>
<li>${escapeHtml(params.storedWhere)}. Never sent to chat, ${escapeHtml(params.agent)} or any Hypervibe server.</li>
${third}</ul></section>`;
}

/**
 * Renders every Hypervibe local browser page (plan approvals, saved reviews,
 * credential paste, multi-secret collection, secret reveal, and cloud OAuth
 * sign-in) through one shared shell and computes the exact matching strict CSP
 * with zero `unsafe-inline`.
 */
export function renderLocalPage(options: LocalPageOptions): RenderedLocalPage {
  const styles = [options.baseStyle ?? localPageTheme, localShellStyle, ...(options.extraStyles ?? [])];
  const scripts = options.scripts ?? [];
  const styleSources = styles.map(sha256Source).join(' ');
  const scriptSources = scripts.length
    ? scripts.map((script) => script.nonce ? `'nonce-${script.nonce}'` : sha256Source(script.code)).join(' ')
    : '';
  const directives = [
    "default-src 'none'",
    'img-src data:',
    `style-src ${styleSources}`,
    ...(scriptSources ? [`script-src ${scriptSources}`] : []),
    ...(options.connectSrcSelf ? ["connect-src 'self'"] : []),
    "frame-ancestors 'none'",
    ...(options.formActionSelf ? ["form-action 'self'"] : []),
    "base-uri 'none'",
  ];
  const csp = directives.join('; ');
  const referrerTag = options.referrerMeta ? `<meta name="referrer" content="${options.referrerMeta}">` : '';
  const styleTags = styles.map((css) => `<style>${css}</style>`).join('');
  const scriptTags = scripts.map((script) => script.nonce
    ? `<script nonce="${script.nonce}">${script.code}</script>`
    : `<script>${script.code}</script>`).join('');
  const skip = options.skipLink ? `<a class="skip" href="${escapeHtml(options.skipLink.href)}">${escapeHtml(options.skipLink.label)}</a>` : '';
  const bodyAttr = options.bodyClass ? ` class="${escapeHtml(options.bodyClass)}"` : '';
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${referrerTag}
<title>${escapeHtml(options.tabTitle)} · Hypervibe</title>${LOCAL_PAGE_ICON_LINK}${styleTags}</head><body${bodyAttr}>
${skip}${localTaskHeader(options.brandHtml ?? wordmark)}
<main>${options.mainHtml}</main>${options.afterMainHtml ? `<div class="page-footer">${options.afterMainHtml}</div>` : ''}${scriptTags}</body></html>`;
  return { html, csp };
}
