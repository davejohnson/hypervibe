// Hypercloud's assets/styles/app.css defines the hosted palette and typography.
// Local pages embed this small subset so they also work offline.
export const wordmark = '<span class="wordmark" aria-label="Hypervibe">hyper<span>vibe</span></span>';

const LOCK = `<svg class="icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M6 9V7a4 4 0 1 1 8 0v2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><rect x="4" y="9" width="12" height="9" rx="2.2" fill="currentColor"/></svg>`;

export function localTaskHeader(brand = wordmark): string {
  return `<header class="local-mast">${brand}<div class="local" title="Served by Hypervibe on 127.0.0.1">${LOCK}<span>Running on this computer</span></div></header>`;
}

export const localPageTheme = `
:root {
  color-scheme: dark;
  --ink-950: #080b0d; --ink-900: #0d1215; --ink-800: #10171b;
  --cloud-100: #c8d1d6; --cloud-300: #93a1a9;
  --signal-300: #79d98b; --signal-700: #3a7047; --signal-950: #15221a;
  --frame: #26333a; --err: #f2a7a7;
  --sans: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
  --page: var(--ink-950); --surface: var(--ink-900); --text: var(--cloud-100);
  --muted: var(--cloud-300); --signal: var(--signal-300);
}
* { box-sizing: border-box }
body { margin: 0; color: var(--text); background-color: var(--page); font-family: var(--sans); line-height: 1.5; -webkit-font-smoothing: antialiased }
@media screen {
  body { min-height: 100vh; background-image: linear-gradient(rgb(121 217 139/.022) 1px, transparent 1px), linear-gradient(90deg, rgb(121 217 139/.018) 1px, transparent 1px); background-size: 32px 32px }
}
.local-mast { display: flex; align-items: center; justify-content: space-between; gap: .75rem; margin-bottom: .9rem }
.local-mast .local { display: flex; align-items: center; gap: .4rem; font: .75rem/1.55 var(--mono); color: var(--muted); border: 1px solid var(--frame); border-radius: 2px; padding: .2rem .55rem; background: var(--surface) }
.local-mast .icon { width: 12px; height: 12px; color: var(--signal) }
.task-panel, .support-panel, .context { border: 1px solid var(--frame); border-radius: 2px }
.task-panel { font-size: 14px; line-height: 1.55; background: var(--surface); padding: 1.5rem }
.task-panel h1 { font-size: 1.15rem; line-height: 1.35; margin: 0 0 .6rem; font-weight: 600; color: white }
.eyebrow { margin: 0 0 .35rem; font: 500 .72rem/1.55 var(--mono); letter-spacing: .08em; text-transform: uppercase; color: var(--signal) }
.context { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: .3rem 1rem; margin: 0 0 1.25rem; padding: .75rem .9rem; background: var(--page); font-size: .82rem }
.context dt { padding-top: .12rem; font: .7rem/1.55 var(--mono); letter-spacing: .06em; text-transform: uppercase; color: var(--muted) }
.context dd { margin: 0; color: white; overflow-wrap: anywhere }
.support-panel { margin-top: 1rem; background: var(--ink-800); padding: .8rem 1rem; color: var(--muted) }
.wordmark { font: 600 1.125rem var(--mono); letter-spacing: -.025em; color: white }
.wordmark > span { color: var(--signal) }
:where(.primary-actions) :is(button, .button) { display: inline-flex; align-items: center; justify-content: center; gap: .5rem; min-height: 2.5rem; padding: .4rem .8rem; border: 1px solid var(--signal-700); border-radius: 2px; background: var(--ink-900); color: var(--signal); font: 600 .875rem/1.3 var(--sans); text-decoration: none; cursor: pointer }
:where(.primary-actions) :is(button:enabled, a.button):hover { border-color: var(--signal); background: var(--signal-950) }
:where(.primary-actions) button:disabled { opacity: .6; cursor: wait }
a:focus-visible, button:focus-visible { outline: 2px solid var(--signal); outline-offset: 4px }
`;
