import { createHash } from 'node:crypto';
import type { ReviewArtifact } from '../adapters/storage/local-review-catalog.js';
import { lightToneFor, onlyPullRequestFiles, proposedActions, renderPlanActions, renderPlanFacts, renderPlanNotices, renderPlanOverview, renderPlanTarget, repositoryPullRequestReview } from './plan-report-html.js';
import { describePlanAction } from './plan-action-copy.js';
import { transferAccessCheckScope, transferFileAccessCheckScope } from '../domain/plan/plan-report.js';
import { planReportBrowser } from './plan-report-browser.js';
import { localPageTheme, localTaskHeader, wordmark } from './local-page-theme.js';
import { planReportStyle } from './plan-report-style.js';
import { localFormProgressStyle } from '../utils/local-form-progress.js';
import { LOCAL_PAGE_ICON_LINK } from '../utils/local-page-icon.js';
import { localTimeScript, timeTag } from './local-time.js';

const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');

const style = `
${localFormProgressStyle}
body, h1, h2, p, ul, dl, dd { margin: 0 }
body { font-size: 1rem; overflow-wrap: anywhere }
header:has(.bar) { border-bottom: 1px solid var(--frame) }
.bar, main { width: min(1080px, calc(100% - 40px)); margin: auto }
.bar, nav, .review-meta { display: flex; align-items: center; gap: 12px; flex-wrap: wrap }
.bar { min-height: 58px; justify-content: space-between }
.brand { text-decoration: none }
a { color: var(--signal) }
a { text-underline-offset: .2em }
nav { font-size: .9rem }
main { padding: clamp(28px, 5vw, 58px) 0 64px }
h1 { font-size: clamp(2rem, 4vw, 3rem); line-height: 1.12; letter-spacing: -.045em }
h2 { font-size: 1.2rem; letter-spacing: -.02em }
main > section { margin-top: 28px }
.review-meta { margin-top: 12px; color: var(--muted); font-size: .9rem; gap: 8px 18px }
.review-meta div { display: flex; gap: 6px }
.review-meta dt { color: var(--muted) }
.current-state { margin-top: 14px }
.state { display: inline-flex; align-items: center; gap: 8px; color: var(--text); font-size: .88rem; font-weight: 600 }
.state:before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: currentColor; flex: none }
.pending { color: #ffd48a }
.done { color: var(--signal) }
.failed { color: #ffb0a0 }
.records { list-style: none; padding: 0; margin-top: 20px; border-top: 1px solid var(--frame) }
.records li { border-bottom: 1px solid var(--frame) }
.record { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; align-items: center; gap: 8px 20px; padding: 16px 4px; color: inherit; text-decoration: none }
.record:hover .name { text-decoration: underline; text-underline-offset: .2em }
.name { display: block; color: white; font-weight: 600 }
.sub { display: block; color: var(--muted); font-size: .85rem; margin-top: 3px }
.arrow { color: var(--signal); font-size: 1.3rem }
.evidence { padding: 20px clamp(14px, 3vw, 26px); background: var(--surface); border: 1px solid var(--frame); border-radius: 2px }
.plan-page > .local-mast, .plan-page main, .review-back { width: min(var(--review-width), calc(100% - 28px)); margin-inline: auto }
.plan-page > .local-mast { margin-top: clamp(20px, 7vh, 64px) }
.plan-page main { padding: 0 }
.review-back { margin-block: .9rem 3rem; font-size: .85rem }
.review-decision .repository-review { padding: 0; border: 0; background: none }
.review-decision .repository-review summary { display: list-item; width: fit-content; color: var(--signal) }
.task-panel h1 { text-wrap: balance; letter-spacing: normal }
.review-context { color: var(--muted); font-size: .95rem; margin-bottom: .75rem }
.review-decision .single-effect { margin-top: 1rem }
.decision { margin: 1.6rem 0 }
.decision p { margin-top: 6px; color: var(--muted); font-size: .9rem }
.decision p:empty { display: none }
.review-approval { position: sticky; bottom: 0; z-index: 2; display: flex; flex-wrap: wrap; align-items: center; gap: 6px 14px; margin-bottom: 0; padding: 12px 0 max(12px, env(safe-area-inset-bottom)); background: var(--surface); border-top: 1px solid var(--frame) }
.review-approval p { margin: 0 }
html:has(.review-approval) { scroll-padding-bottom: 8rem }
#feedback:not(:empty) { flex-basis: 100% }
.decision form { display: flex; align-items: center; gap: 10px 16px; flex-wrap: wrap }
.evidence { margin-top: 28px }
.support-panel .notices { margin: 0 0 .9rem }
.support-panel .notice.info { background: transparent; border: 0; padding: 0 }
.plan-details > summary { cursor: pointer; font-family: var(--mono); font-size: .82rem; color: var(--signal) }
.plan-details[open] > summary { margin-bottom: 1rem }
.task-panel .plan-overview ul { padding: 0; list-style: none }
.task-panel .plan-overview li + li { border-top: 1px solid var(--frame); margin-top: .65rem; padding-top: .65rem }
.plan-details > summary:hover { color: var(--text) }
.plan-details .review-meta { margin: 0 0 10px }
.plan-details summary:focus-visible { outline: 2px solid var(--signal); outline-offset: 3px }
.evidence ul { padding-left: 1.2rem; margin-top: 8px }
.evidence li+li { margin-top: .4rem }
.search { display: grid; gap: 5px; margin: 24px 0 0; max-width: 30rem; font-weight: 600 }
.search input { width: 100%; padding: 9px 12px; background: var(--surface); border: 1px solid #52636b; border-radius: 2px; color: var(--text); font: inherit; font-weight: 400 }
.search input:focus { outline: 2px solid var(--signal); outline-offset: 2px }
[hidden] { display: none!important }
.empty { margin: 12px 0; color: var(--muted) }
@media(max-width:570px) { .bar, main { width: calc(100% - 28px) }
.record { grid-template-columns: minmax(0, 1fr) auto; gap: 5px 12px }
.record .state { grid-row: 2 }
.arrow { grid-column: 2; grid-row: 1/3 }
.review-meta { align-items: flex-start; column-gap: 10px }
}
@media print { #approval, .review-approval, nav, #feedback { display: none } .review-decision h1 { color: inherit } }
`;

// A fetch in CORS mode retains the browser's exact Origin with a no-referrer policy.
const approvalScript = `
const form = document.querySelector('#approval');
form.hidden = false;
form.addEventListener('submit', async event => {
  event.preventDefault();
  const button = form.querySelector('button');
  if (button.disabled) return;
  const status = document.querySelector('#feedback');
  const label = button.textContent;
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  form.setAttribute('aria-busy', 'true');
  button.textContent = 'Saving approval…';
  status.textContent = 'Saving approval…';
  try {
    const reply = await fetch(form.action, {method:'POST', mode:'cors', referrerPolicy:'no-referrer',
      body:new URLSearchParams(new FormData(form))});
    if (reply.status === 204) { location.reload(); return; }
    status.textContent = reply.status === 409 ? 'This plan changed. Reload the page to review its current status.' : 'Approval was not saved. Reload the page and try again.';
  } catch { status.textContent = 'The local service could not be reached. Reload to check whether approval was saved.'; }
  button.disabled = false;
  button.removeAttribute('aria-busy');
  button.textContent = label;
  form.removeAttribute('aria-busy');
  button.focus();
});
`;
const filterScript = `
const input = document.querySelector('#query');
const rows = Array.from(document.querySelectorAll('.records li'));
document.querySelector('.search').hidden = false;
function filter() {
  const parts = input.value.toLowerCase().trim().split(/\\s+/);
  let visible = 0;
  for (const row of rows) {
    const text = row.textContent.toLowerCase() + ' ' + row.querySelector('a').pathname.split('/').pop().toLowerCase();
    row.hidden = !parts.every(part => text.includes(part));
    if (!row.hidden) visible++;
  }
  document.querySelector('#no-matches').hidden = visible !== 0;
}
input.addEventListener('input', filter);
filter();
`;
const hashSource = (text: string) => "'sha256-" + createHash('sha256').update(text).digest('base64') + "'";
export function reviewPagePolicy(withReport = false) {
  const styles = [withReport ? planReportStyle : localPageTheme, style];
  // The report's own script already sets local times.
  const scripts = withReport ? [approvalScript, filterScript, planReportBrowser] : [approvalScript, filterScript, localTimeScript];
  return `default-src 'none'; img-src data:; style-src ${styles.map(hashSource).join(' ')}; script-src ${scripts.map(hashSource).join(' ')}; connect-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'`;
}

function page(title: string, home: string, body: string, script?: string, withReport = false) {
  const brand = `<a class="brand" href="${home}">${wordmark}</a>`;
  const navigation = `<nav${withReport ? ' class="review-back"' : ''} aria-label="Review navigation"><a href="${home}">${withReport ? 'Back to saved reviews' : 'Saved reviews'}</a></nav>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)} · Hypervibe</title>${LOCAL_PAGE_ICON_LINK}<style>${withReport ? planReportStyle : localPageTheme}</style><style>${style}</style></head><body${withReport ? ' class="plan-page"' : ''}>
${withReport ? '<a class="skip" href="#review">Skip to plan actions</a>' + localTaskHeader(brand) : `<header><div class="bar">${brand}${navigation}</div></header>`}
<main>${body}</main>${withReport ? navigation : ''}${withReport ? `<script>${planReportBrowser}</script>` : `<script>${localTimeScript}</script>`}${script ? `<script>${script}</script>` : ''}</body></html>`;
}
function state(item: ReviewArtifact, detail = false) {
  const status = item.status;
  const label = detail && item.kind === 'access' && status === 'Approved · No completion recorded'
    ? 'You approved this setup. Hypervibe hasn’t confirmed that access is ready.'
    : item.previouslyApproved && status !== 'Approved' ? 'Approved · ' + status : status;
  const tone = /fail|block|cancel|error/i.test(status) ? 'failed' : /await|pending|running|no completion recorded/i.test(status) ? 'pending'
    : /approved|applied|success|completed|passed/i.test(status) ? 'done' : '';
  return `<span class="state ${tone}">${escape(label)}</span>`;
}
const kind = (item: ReviewArtifact) => ({ plan: 'Plan', result: 'Result', access: 'Access review' })[item.kind];

function recordList(items: ReviewArtifact[], home: string) {
  return `<ul class="records">${items.map(item => {
    const context = [escape(kind(item)), item.project && escape(item.project), item.accessScope && escape(item.accessScope), timeTag(item.createdAt)].filter(Boolean).join(' · ');
    const slug = encodeURIComponent(item.aliases[0] ?? item.id);
    return `<li><a class="record" href="${home}r/${slug}"><span><span class="name">${escape(item.title)}</span><span class="sub">${context}</span></span>${state(item)}<span class="arrow" aria-hidden="true">→</span></a></li>`;
  }).join('')}</ul>`;
}
export function reviewIndex(items: ReviewArtifact[], home: string) {
  const search = '<label class="search" hidden>Find a review<input type="search" id="query" placeholder="Search by name, project or status"></label>';
  return page('Saved reviews', home, '<h1>Saved reviews</h1>' + (items.length
    ? search + recordList(items, home) + '<p class="empty" id="no-matches" role="status" hidden>No reviews match this search.</p>'
    : '<p class="empty">Plans and results saved by Hypervibe will appear here.</p>'), items.length ? filterScript : undefined);
}
export function reviewDetail(item: ReviewArtifact, home: string, path: string, related: ReviewArtifact[], csrf?: string) {
  const report = item.report;
  const pending = report ? proposedActions(report) : [];
  const sole = pending.length === 1 ? pending[0] : undefined;
  const accessCheck = report?.scope === transferFileAccessCheckScope || report?.scope === transferAccessCheckScope;
  const single = item.kind === 'plan' && report && sole && !sole.repositoryFiles?.length && !accessCheck
    ? describePlanAction(sole, lightToneFor(report), report) : undefined;
  const rename = report?.setupPurpose === 'google-project-rename' && single && sole?.type === 'update';
  const repositoryOnly = item.kind === 'plan' && sole?.kind === 'repo' && sole.provider === 'github' && sole.repositoryFiles?.length;
  const title = repositoryOnly ? 'Review changes to ' + sole.name : single?.title ?? item.title;
  const time = timeTag(item.createdAt);
  const saved = time ? `<dl class="review-meta"><div><dt>Saved</dt><dd>${time}</dd></div></dl>` : '';
  const details = item.details.length ? `<section class="evidence"><h2>${item.kind === 'access' ? 'Requested access' : item.kind === 'result' ? 'Recorded outcome' : 'Plan summary'}</h2>
<ul>${item.details.map(detail => `<li>${escape(detail)}</li>`).join('')}</ul></section>` : '';
  const approveLabel = report?.externalInboxMx === 'publish' ? 'Approve MX publication'
    : report?.externalInboxMx === 'recover' ? 'Approve saving the MX receipt'
    : rename ? 'Approve rename' : report && onlyPullRequestFiles(report.actions)?.length ? 'Approve pull request plan'
    : pending.length > 1 && !report?.approval ? `Approve all ${pending.length} actions` : 'Approve plan';
  const canApprove = Boolean(csrf && item.approval);
  const approval = csrf && item.approval ? `<div class="decision${report ? ' review-approval' : ''}"><form hidden id="approval" class="primary-actions" method="post" action="${path}/approve">
<input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="digest" value="${escape(item.approval.digest)}"><button type="submit" aria-describedby="approval-note">${approveLabel}</button></form>
<p id="approval-note">Approval gives your agent permission to carry out this plan.</p><p id="feedback" role="status" aria-live="polite"></p><noscript>Enable JavaScript to approve this plan.</noscript></div>`
    : item.status === 'Approved' && item.approval?.approvedAt ? `<div class="decision"><h2>Approval recorded</h2><p>Approved ${timeTag(item.approval.approvedAt)}. Your agent can now apply this plan.</p></div>` : '';
  const status = (canApprove && item.status === 'Awaiting approval') || (item.status === 'Approved' && approval)
    ? '' : `<div class="current-state">${state(item, true)}</div>`;
  const context = report ? renderPlanTarget(report) : item.project ? `<p class="review-context">${escape(item.project)}${item.accessScope ? ' · ' + escape(item.accessScope) : ''}</p>` : '';
  const heading = `<h1>${escape(title)}</h1>${status}`;
  const links = related.length ? `<section><h2>Related reviews</h2>${recordList(related, home)}</section>` : '';
  const facts = report ? renderPlanFacts(report, true) : '';
  const summary = report ? (repositoryOnly ? '' : renderPlanOverview(report, single)) + repositoryPullRequestReview(report, Boolean(repositoryOnly)) : '';
  const notices = report && renderPlanNotices(report);
  // Exact provider identifiers and the saved record stay available beneath the decision.
  const record = report && item.kind === 'plan';
  const hasMap = accessCheck ? Boolean(report?.actions.length) : pending.length > 0;
  const disclosure = report ? `<details class="plan-details"><summary>${hasMap ? 'Resource map and plan details' : 'Plan details'}</summary>${renderPlanActions(report)}${saved}${facts}${record ? details : ''}</details>` : '';
  const body = report
    ? `<div class="task-panel"><p class="eyebrow">${canApprove ? 'Plan approval' : kind(item)}</p>${heading}${context}${summary}${notices?.decision ?? ''}${record ? '' : details}${approval}</div><div class="support-panel">${notices?.followUp ?? ''}${disclosure}</div>`
    : `${context}${heading}${saved}${details}${approval}`;
  return page(title, home, `<div class="review-decision">${body}${links}</div>`, canApprove ? approvalScript : undefined, Boolean(report));
}
