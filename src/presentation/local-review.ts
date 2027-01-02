import type { ReviewArtifact } from '../adapters/storage/local-review-catalog.js';
import { clientPermission, type PlanReport } from '../domain/plan/plan-report.js';
import { hydratePlanReport, resolveActionReviewFacts } from '../domain/plan/plan-review-facts.js';
import { lightToneFor, onlyPullRequestFiles, proposedActions, renderPlanActions, renderPlanFacts, renderPlanNotices, renderPlanOverview, renderPlanTarget, repositoryPullRequestReview } from './plan-report-html.js';
import { describePlanAction } from './plan-action-copy.js';
import { planReportBrowser } from './plan-report-browser.js';
import { wordmark } from './local-page-theme.js';
import { escapeHtml, renderLocalPage, type RenderedLocalPage } from './local-page-shell.js';
import { planReportStyle } from './plan-report-style.js';
import { localTimeScript, timeTag } from './local-time.js';

const reviewStyle = `
h1, h2, p, ul, dl, dd { margin: 0 }
h2 { font-size: 1.05rem; letter-spacing: -.015em; color: #fff }
.task-panel h1 { text-wrap: balance; letter-spacing: normal }
.review-meta { display: flex; align-items: center; gap: 8px 18px; flex-wrap: wrap; margin-top: 12px; color: var(--muted); font-size: .86rem }
.review-meta div { display: flex; gap: 6px }
.review-meta dt { color: var(--muted) }
.current-state { margin-top: 10px }
.state { display: inline-flex; align-items: center; gap: 8px; color: var(--text); font-size: .86rem; font-weight: 600 }
.state:before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: currentColor; flex: none }
.pending { color: #ffd48a }
.done { color: var(--signal) }
.failed { color: #ffb0a0 }
.records { list-style: none; padding: 0; margin-top: 16px; border-top: 1px solid var(--frame) }
.records li { border-bottom: 1px solid var(--frame) }
.record { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; align-items: center; gap: 8px 20px; padding: 14px 4px; color: inherit; text-decoration: none }
.record:hover .name { text-decoration: underline; text-underline-offset: .2em }
.name { display: block; color: white; font-weight: 600 }
.sub { display: block; color: var(--muted); font-size: .82rem; margin-top: 2px }
.arrow { color: var(--signal); font-size: 1.2rem }
.evidence { margin-top: 16px; padding-top: 14px; border-top: 1px solid var(--frame) }
.evidence ul { padding-left: 1.2rem; margin-top: 8px }
.evidence li + li { margin-top: .4rem }
.related { margin-top: 1rem }
.related h2 { margin-bottom: 6px }
.review-back { font-size: .85rem }
.review-decision .repository-review { padding: 0; border: 0; background: none }
.review-decision .repository-review summary { display: list-item; width: fit-content; color: var(--signal) }
.review-context { color: var(--muted); font-size: .9rem; margin-bottom: .75rem }
.review-decision .single-effect { margin-top: 1rem }
.decision { margin: 1.4rem 0 0 }
.decision p { margin-top: 6px; color: var(--muted); font-size: .88rem }
.decision p:empty { display: none }
.review-approval { position: sticky; bottom: 0; z-index: 2; display: flex; flex-wrap: wrap; align-items: center; gap: 6px 14px; margin-bottom: 0; padding: 12px 0 max(12px, env(safe-area-inset-bottom)); background: var(--surface); border-top: 1px solid var(--frame) }
.review-approval p { margin: 0 }
html:has(.review-approval) { scroll-padding-bottom: 8rem }
#feedback:not(:empty) { flex-basis: 100% }
.decision form { display: flex; align-items: center; gap: 10px 16px; flex-wrap: wrap }
.support-panel .notices { margin: 0 0 .9rem }
.support-panel .notice.info { background: transparent; border: 0; padding: 0 }
.plan-details > summary { cursor: pointer; font-family: var(--mono); font-size: .82rem; color: var(--signal) }
.plan-details[open] > summary { margin-bottom: 1rem }
.task-panel .plan-overview ul { padding: 0; list-style: none }
.task-panel .plan-overview li + li { border-top: 1px solid var(--frame); margin-top: .65rem; padding-top: .65rem }
.plan-details > summary:hover { color: var(--text) }
.plan-details .review-meta { margin: 0 0 10px }
.plan-details summary:focus-visible { outline: 2px solid var(--signal); outline-offset: 3px }
.search { display: grid; gap: 5px; margin: 14px 0 0; max-width: 30rem; font-weight: 600; font-size: .85rem }
.search input { width: 100%; padding: 8px 11px; background: var(--page); border: 1px solid var(--frame); border-radius: 2px; color: var(--text); font: inherit; font-weight: 400 }
.search input:focus { outline: 2px solid var(--signal); outline-offset: 2px }
.empty { margin: 12px 0 0; color: var(--muted) }
@media (max-width: 570px) {
  .record { grid-template-columns: minmax(0, 1fr) auto; gap: 5px 12px }
  .record .state { grid-row: 2 }
  .arrow { grid-column: 2; grid-row: 1/3 }
  .review-meta { align-items: flex-start; column-gap: 10px }
}
@media print { #approval, .review-approval, .review-back, #feedback { display: none } .review-decision h1 { color: inherit } }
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

function renderReviewPage(options: {
  title: string;
  home: string;
  mainHtml: string;
  showBackLink: boolean;
  withReport: boolean;
  extraScript?: string;
}): RenderedLocalPage {
  const brandHtml = `<a class="brand" href="${options.home}">${wordmark}</a>`;
  const afterMainHtml = options.showBackLink
    ? `<nav class="review-back" aria-label="Review navigation"><a href="${options.home}">Back to saved reviews</a></nav>`
    : undefined;
  const scripts = [
    { code: options.withReport ? planReportBrowser : localTimeScript },
    ...(options.extraScript ? [{ code: options.extraScript }] : []),
  ];
  return renderLocalPage({
    tabTitle: options.title,
    brandHtml,
    ...(options.withReport ? { skipLink: { href: '#review', label: 'Skip to plan actions' } } : {}),
    mainHtml: options.mainHtml,
    afterMainHtml,
    bodyClass: options.withReport ? 'plan-page' : undefined,
    baseStyle: options.withReport ? planReportStyle : undefined,
    extraStyles: [reviewStyle],
    scripts,
    connectSrcSelf: true,
    formActionSelf: true,
  });
}

/** Retained for callers/tests inspecting the CSP policy directly. */
export function reviewPagePolicy(withReport = false): string {
  return renderLocalPage({
    tabTitle: 'Review',
    mainHtml: '',
    baseStyle: withReport ? planReportStyle : undefined,
    extraStyles: [reviewStyle],
    scripts: [
      { code: approvalScript },
      { code: filterScript },
      { code: withReport ? planReportBrowser : localTimeScript },
    ],
    connectSrcSelf: true,
    formActionSelf: true,
  }).csp;
}

function state(item: ReviewArtifact, detail = false) {
  const status = item.status;
  const label = detail && item.kind === 'access' && status === 'Approved · No completion recorded'
    ? 'You approved this setup. Hypervibe hasn’t confirmed that access is ready.'
    : item.previouslyApproved && status !== 'Approved' ? 'Approved · ' + status : status;
  const tone = /fail|block|cancel|error/i.test(status) ? 'failed' : /await|pending|running|no completion recorded/i.test(status) ? 'pending'
    : /approved|applied|success|completed|passed/i.test(status) ? 'done' : '';
  return `<span class="state ${tone}">${escapeHtml(label)}</span>`;
}

const kind = (item: ReviewArtifact) => ({ plan: 'Plan', result: 'Result', access: 'Access review' })[item.kind];

function recordList(items: ReviewArtifact[], home: string) {
  return `<ul class="records">${items.map(item => {
    const context = [escapeHtml(kind(item)), item.project && escapeHtml(item.project), item.accessScope && escapeHtml(item.accessScope), timeTag(item.createdAt)].filter(Boolean).join(' · ');
    const slug = encodeURIComponent(item.aliases[0] ?? item.id);
    return `<li><a class="record" href="${home}r/${slug}"><span><span class="name">${escapeHtml(item.title)}</span><span class="sub">${context}</span></span>${state(item)}<span class="arrow" aria-hidden="true">→</span></a></li>`;
  }).join('')}</ul>`;
}

export function renderReviewIndex(items: ReviewArtifact[], home: string): RenderedLocalPage {
  const search = '<label class="search" hidden>Find a review<input type="search" id="query" placeholder="Search by name, project or status"></label>';
  const mainHtml = `<div class="task-panel"><p class="eyebrow">Review library</p><h1>Saved reviews</h1>${items.length
    ? search + recordList(items, home) + '<p class="empty" id="no-matches" role="status" hidden>No reviews match this search.</p>'
    : '<p class="empty">Plans and results saved by Hypervibe will appear here.</p>'}</div>`;
  return renderReviewPage({
    title: 'Saved reviews',
    home,
    mainHtml,
    showBackLink: false,
    withReport: false,
    extraScript: items.length ? filterScript : undefined,
  });
}

export function reviewIndex(items: ReviewArtifact[], home: string): string {
  return renderReviewIndex(items, home).html;
}

/** Attach display-only setup access, review facts and cloud account without altering the saved report. */
export function hydrateReviewReport(item: Pick<ReviewArtifact, 'report' | 'setupAccess' | 'reviewFacts' | 'reviewNotices' | 'cloudAccount'>): PlanReport | undefined {
  if (!item.report) return undefined;
  return hydratePlanReport(item.report, { setupAccess: item.setupAccess, reviewFacts: item.reviewFacts, reviewNotices: item.reviewNotices, cloudAccount: item.cloudAccount });
}

export function renderReviewDetail(item: ReviewArtifact, home: string, path: string, related: ReviewArtifact[], csrf?: string): RenderedLocalPage {
  const report = hydrateReviewReport(item);
  const pending = report ? proposedActions(report) : [];
  const sole = pending.length === 1 ? pending[0] : undefined;
  const soleFiles = sole ? resolveActionReviewFacts(sole).repositoryFiles : undefined;
  const single = item.kind === 'plan' && report && sole && !soleFiles?.length
    ? describePlanAction(sole, lightToneFor(report), report) : undefined;
  const rename = report?.setupPurpose === 'google-project-rename' && single && sole?.type === 'update';
  const repositoryOnly = item.kind === 'plan' && sole?.kind === 'repo' && sole.provider === 'github' && soleFiles?.length;
  const pair = pending.map(clientPermission);
  const clients = pair.length === 2 && pair[0] && pair[1] && pair[0].key === pair[1].key && pair[0].kind !== pair[1].kind
    && pending[0].type === pending[1].type && (pending[0].type === 'create' || pending[0].type === 'destroy');
  const title = repositoryOnly ? 'Review changes to ' + sole.name : clients
    ? (pending[0].type === 'create' ? 'Allow' : 'Remove') + ' desktop sign-in and worker health checks'
    : single?.title ?? item.title;
  const time = timeTag(item.createdAt);
  const saved = time ? `<dl class="review-meta"><div><dt>Saved</dt><dd>${time}</dd></div></dl>` : '';
  const details = item.details.length ? `<section class="evidence"><h2>${item.kind === 'access' ? 'Requested access' : item.kind === 'result' ? 'Recorded outcome' : 'Plan summary'}</h2>
<ul>${item.details.map(detail => `<li>${escapeHtml(detail)}</li>`).join('')}</ul></section>` : '';
  const approveLabel = rename ? 'Approve rename' : report && onlyPullRequestFiles(report.actions)?.length ? 'Approve pull request plan'
    : pending.length > 1 && !report?.approval ? `Approve all ${pending.length} actions` : 'Approve plan';
  const canApprove = Boolean(csrf && item.approval);
  const approval = csrf && item.approval ? `<div class="decision review-approval"><form hidden id="approval" class="primary-actions" method="post" action="${path}/approve">
<input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="digest" value="${escapeHtml(item.approval.digest)}"><button type="submit" aria-describedby="approval-note">${approveLabel}</button></form>
<p id="approval-note">Your approval covers the entire plan. Your agent can apply it immediately.</p><p id="feedback" role="status" aria-live="polite"></p><noscript>Enable JavaScript to approve this plan.</noscript></div>`
    : item.status === 'Approved' && item.approval?.approvedAt ? `<div class="decision"><h2>Approval recorded</h2><p>Approved ${timeTag(item.approval.approvedAt)}. Your agent can now apply this plan.</p></div>` : '';
  const status = (canApprove && item.status === 'Awaiting approval') || (item.status === 'Approved' && approval)
    ? '' : `<div class="current-state">${state(item, true)}</div>`;
  const accessUser = item.cloudAccount?.status === 'signed_in' ? item.cloudAccount.user : undefined;
  const context = report ? renderPlanTarget(report) : item.project ? `<p class="review-context">${[escapeHtml(item.project), item.accessScope && escapeHtml(item.accessScope), accessUser && `Signed in as ${escapeHtml(accessUser)}`].filter(Boolean).join(' · ')}</p>` : '';
  const heading = `<h1>${escapeHtml(title)}</h1>${status}`;
  const links = related.length ? `<section class="support-panel related"><h2>Related reviews</h2>${recordList(related, home)}</section>` : '';
  const facts = report ? renderPlanFacts(report, true) : '';
  const summary = report ? (repositoryOnly ? '' : renderPlanOverview(report, single)) + repositoryPullRequestReview(report, Boolean(repositoryOnly)) : '';
  const notices = report && renderPlanNotices(report);
  // Exact provider identifiers and the saved record stay available beneath the decision.
  const record = report && item.kind === 'plan';
  const hasMap = pending.length > 0;
  const disclosure = report ? `<details class="plan-details"><summary>${hasMap ? 'Resource map and plan details' : 'Plan details'}</summary>${renderPlanActions(report)}${saved}${facts}${record ? details : ''}</details>` : '';
  const eyebrow = canApprove ? 'Plan approval' : kind(item);
  const body = report
    ? `<div class="task-panel"><p class="eyebrow">${eyebrow}</p>${heading}${context}${summary}${notices?.decision ?? ''}${record ? '' : details}${approval}</div><div class="support-panel">${notices?.followUp ?? ''}${disclosure}</div>`
    : `<div class="task-panel"><p class="eyebrow">${eyebrow}</p>${heading}${context}${saved}${details}${approval}</div>`;
  return renderReviewPage({
    title,
    home,
    mainHtml: `<div class="review-decision">${body}${links}</div>`,
    showBackLink: true,
    withReport: Boolean(report),
    extraScript: canApprove ? approvalScript : undefined,
  });
}

export function reviewDetail(item: ReviewArtifact, home: string, path: string, related: ReviewArtifact[], csrf?: string): string {
  return renderReviewDetail(item, home, path, related, csrf).html;
}
