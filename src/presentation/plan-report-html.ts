import { createHash } from 'node:crypto';
import { planIdMeta, transferAccessCheckScope, transferFileAccessCheckScope, type PlanReport, type PlanReportAction } from '../domain/plan/plan-report.js';
import type { PlanActionType } from '../domain/plan/plan.types.js';
import { actionTitle, buildReportMap, humanize, isNamedResource, isSecretReadPermission, lanes, providerName, type MapGroup } from './plan-report-map.js';
import { planReportBrowser } from './plan-report-browser.js';
import { cloudFacts } from './plan-report-links.js';
import { groupPlanNotices } from './plan-report-notices.js';
import { planReportStyle } from './plan-report-style.js';
import { needsAttention, plainNotice } from './plan-plain-words.js';
import { timeTag } from './local-time.js';
import { describePlanAction, routinePlanActions, isQueueDisconnect } from './plan-action-copy.js';

type ReviewActionType = PlanActionType | 'grant' | 'revoke' | 'disconnect';
/** The verb on each action. */
const types: Record<ReviewActionType, string> = {
  create: 'Add', update: 'Change', replace: 'Replace', destroy: 'Delete', noop: 'No change',
  grant: 'Grant access', revoke: 'Remove access', disconnect: 'Disconnect',
};
/** The same types as a count: "3 new", "1 deleted". */
const tallies: Record<ReviewActionType, string> = {
  create: 'to add', update: 'to update', replace: 'to replace', destroy: 'to remove', noop: 'unchanged',
  grant: 'permission to grant', revoke: 'permission to remove', disconnect: 'to disconnect',
};

function reviewType(action: PlanReportAction): ReviewActionType {
  if (isQueueDisconnect(action)) return 'disconnect';
  if (isSecretReadPermission(action)) {
    if (action.type === 'create') return 'grant';
    if (action.type === 'destroy') return 'revoke';
  }
  return action.type;
}

// Hypercloud's resource-map buttons use small line icons and a text description
// for every resource. SVGs here are fixed markup and require no external assets.
const icons: Record<MapGroup['icon'], string> = {
  project: '<path d="M3 7h7l2 2h9v11H3zM3 7V5h7l2 2"/>',
  service: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18"/>',
  database: '<ellipse cx="12" cy="5.5" rx="7.5" ry="2.5"/><path d="M4.5 5.5v13c0 3.3 15 3.3 15 0v-13M4.5 12c0 3.3 15 3.3 15 0"/>',
  storage: '<path d="M4 7h16v12H4zM4 7l2-3h12l2 3M10 11h4"/>',
  api: '<path d="m8 7-5 5 5 5m8-10 5 5-5 5m-3-13-2 16"/>',
  key: '<circle cx="9" cy="9" r="5"/><path d="m12.5 12.5 7 7 2-2-2-2 1.5-1.5"/>',
  identity: '<circle cx="12" cy="8" r="4"/><path d="M4 21v-2c0-7 16-7 16 0v2"/>',
};
const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const quantity = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
const digest = (text: string) => createHash('sha256').update(text).digest('base64');
export const planReportPolicy = `default-src 'none'; script-src 'sha256-${digest(planReportBrowser)}'; style-src 'sha256-${digest(planReportStyle)}'; base-uri 'none'; form-action 'none'`;

function fact(label: string, value?: string) {
  return value ? `<div><dt>${label}</dt><dd>${value}</dd></div>` : '';
}
function notice(label: string, messages: string[], className: string, detail?: { index: number; label: string }) {
  const link = detail ? ` <a href="#action-${detail.index}">${escape(detail.label)}</a>` : '';
  return messages.length ? `<div class="notice ${className}"><h3>${label}</h3><ul>${messages.map(message => `<li>${escape(plainNotice(message))}</li>`).join('')}</ul>${link}</div>` : '';
}
function folded(label: string, messages: string[]) {
  return messages.length ? `<details class="notice info"><summary>${escape(label)}</summary><ul>${messages.map(message => `<li>${escape(plainNotice(message))}</li>`).join('')}</ul></details>` : '';
}
function node(group: MapGroup, accessCheck: boolean) {
  const provider = providerName(group.provider);
  const first = group.actions[0];
  const named = isNamedResource(first);
  const title = named || (accessCheck && group.actions.length === 1) ? first.name : group.title;
  const subtitle = [provider, named ? humanize(first.kind) : '', quantity(group.actions.length, 'action')].filter(Boolean).join(' · ');
  const changes = Object.keys(types).flatMap((type) => {
    const count = group.actions.filter(action => reviewType(action) === type).length;
    if (!count) return [];
    const summary = type === 'grant' ? quantity(count, 'new permission') : type === 'revoke' ? quantity(count, 'permission removal') : `${count} ${tallies[type as ReviewActionType].toLowerCase()}`;
    return [`<span class="status" data-type="${type}">${summary}</span>`];
  }).join(' · ');
  return `<a class="map-node" href="#group-${group.index}" data-group="${group.index}">
    <span class="map-node-icon"><svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.7">${icons[group.icon]}</svg></span>
    <span><span class="node-title">${escape(title)}</span><span class="node-description">${escape(subtitle)}</span>
    <span class="node-status">${changes}</span></span>
    <span class="map-arrow" aria-hidden="true">›</span></a>`;
}

function mapSection(map: ReturnType<typeof buildReportMap>, accessCheck: boolean) {
  if (!map.groups.length) return '';
  const zones = lanes.map(lane => {
    const groups = map.groups.filter(group => group.lane === lane);
    return groups.length ? `<div class="map-zone"><h3>${lane}</h3>${groups.map(group => node(group, accessCheck)).join('')}</div>` : '';
  }).join('');
  return `<section id="resource-map" aria-labelledby="map-title"><div class="section-head"><h2 id="map-title">Resource map</h2>
    <a href="#review">View all actions ↓</a></div>
    <div class="resource-map"><div class="map-canvas">
    <svg class="map-wires" aria-hidden="true"><defs><marker id="arrow" markerWidth="5" markerHeight="5" refX="5" refY="2.5" orient="auto"><path d="M0 0L5 2.5L0 5" fill="#728b97"/></marker></defs>
    ${map.edges.map(edge => `<path class="map-wire" marker-end="url(#arrow)" data-from="${edge.from}" data-to="${edge.to}"/>`).join('')}</svg>
    <div class="map-grid">${zones}</div></div>
    <p class="map-note">${map.edges.length ? 'Arrows point from a prerequisite to a group that depends on it.' : 'The plan records no dependencies between these groups.'}</p></div></section>`;
}

const listed = (parts: string[]) => parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;

/** Already as it should be, and nothing for the reader to decide. */
const leftAlone = (action: PlanReportAction) => action.type === 'noop' && !action.requiresConfirm;

export function onlyPullRequestFiles(actions: PlanReportAction[]) {
  const pending = actions.filter(action => !leftAlone(action));
  return pending.length === 1 ? pending[0]!.repositoryFiles : undefined;
}

export const proposedActions = (report: PlanReport) => report.actions.filter(action => !leftAlone(action));

function headline(report: PlanReport, pending: PlanReportAction[], lightTone: boolean): string {
  const files = onlyPullRequestFiles(report.actions);
  if (files?.length) {
    const noun = files.every(file => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(file.path)) ? 'workflow file' : 'repository file';
    return `One pull request covers ${quantity(files.length, noun)}.`;
  }
  if (!report.actions.length) return 'This plan lists no actions.';
  if (!pending.length) {
    if (report.actions.some(action => !action.verified)) return 'No changes proposed. Some current settings are unconfirmed.';
    return lightTone ? 'No changes proposed. The to-do list can take a nap.' : 'No changes proposed.';
  }
  const removals = (['destroy', 'replace', 'revoke'] as const).flatMap(type => {
    const count = pending.filter(action => reviewType(action) === type).length;
    return count ? [quantity(count, {destroy: 'removal', replace: 'replacement', revoke: 'permission removal'}[type])] : [];
  });
  return quantity(pending.length, 'proposed action') + (removals.length ? ', including ' + listed(removals) : '') + '.';
}

function attentionBadges(actions: PlanReportAction[], oneListedAction: boolean): string {
  const steps = (count: number) => count === 1 ? '1 step' : `${count} steps`;
  return ([
    [actions.filter(action => action.requiresConfirm).length, 'confirm', () => 'flagged for confirmation', (n: number) => `${steps(n)} ${n === 1 ? 'requires' : 'require'} explicit confirmation.`],
    [actions.filter(action => action.billable).length, 'cost', () => 'may incur charges', (n: number) => `${steps(n)} may incur provider charges.`],
    [actions.filter(action => action.dataBearing).length, 'data', (n: number) => n === 1 ? 'holds data' : 'hold data', (n: number) => `${steps(n)} ${n === 1 ? 'touches' : 'touch'} something that stores your data.`],
  ] as Array<[number, string, (n: number) => string, (n: number) => string]>).filter(([count, kind]) => count && (!oneListedAction || kind === 'data'))
    .map(([count, kind, label, tip]) => `<span class="badge" data-badge="${kind}" title="${escape(tip(count))}" aria-label="${escape(tip(count))}">${count} ${label(count)}</span>`).join('');
}

export function lightToneFor(report: PlanReport): boolean {
  return !report.blocked.length && !report.warnings.length && !report.setupPurpose && !report.approval
    && !report.ciReleaseAccess?.length && !report.runtimeObservationAccess?.length
    && routinePlanActions(report.actions);
}

function reviewPriority(action: PlanReportAction): number {
  if (action.type === 'destroy' || action.type === 'replace') return 0;
  if (isSecretReadPermission(action) || action.fieldChanges?.some(change => /^Change (?:service )?access from /.test(change))) return 1;
  if (action.dataBearing || action.billable || action.requiresConfirm || !action.verified) return 1;
  return 2;
}

const kinds: Record<string, string> = {
  service: 'app services', secret: 'secrets', database: 'databases', storage: 'file storage buckets', domain: 'domains',
  payment: 'payment settings', email: 'email settings', ci: 'deploy steps', project: 'project settings', repo: 'repository settings',
  ios: 'App Store settings', maintenance: 'maintenance steps', messaging: 'messaging settings',
};
const manyOf = (kind: string) => Object.hasOwn(kinds, kind) ? kinds[kind]! : humanize(kind).toLowerCase() + ' changes';
/** Beside the approve button an action is told in brief. Its cost has its own place, and a sentence saying there is no more to say stays in its details. */
export const inBrief = (effect: string | undefined, cost = false) => (effect ?? '')
  .replace(cost ? /$^/ : /\s?This can incur charges\./, '')
  .replace(/\s?(?:The plan gives no further detail about this update|Other settings also change|This plan does not describe (?:them|the changed settings) individually|The detailed action lists the individual cloud resources)\./g, '').trim();

/** The decision and the export share the same preview. The complete list stays in plan order. */
export function renderPlanOverview(report: PlanReport, single?: ReturnType<typeof describePlanAction>): string {
  const accessCheck = report.scope === transferFileAccessCheckScope || report.scope === transferAccessCheckScope;
  const pending = proposedActions(report);
  const oneListedAction = !accessCheck && pending.length === 1 && !pending[0]!.repositoryFiles?.length;
  const badges = attentionBadges(accessCheck ? report.actions : pending, oneListedAction);
  const flags = badges ? `<span class="badges">${badges}</span>` : '';
  if (accessCheck) {
    return flags ? `<p class="headline">${flags}</p>` : '';
  }
  if (single) {
    const effect = inBrief(single.effect, true);
    return (effect ? `<p class="single-effect">${escape(effect)}</p>` : '') + flags;
  }
  const lightTone = lightToneFor(report);
  const others = pending.filter(action => !action.repositoryFiles?.length);
  // What changes is the list itself: every change, the riskiest first. Only a plan too long to list whole is summed up.
  const sorted = others.slice().sort((a, b) => reviewPriority(a) - reviewPriority(b));
  // Several routine changes of one kind read as one line that names them. A removal or replacement always stands alone.
  const alike = new Map<string, PlanReportAction[]>();
  for (const action of sorted) {
    if (action.type !== 'create' && action.type !== 'update' || reviewType(action) !== action.type || !action.verified) continue;
    // Only changes that would be told in the same words are told together.
    const told = describePlanAction(action, lightTone, report.setupPurpose);
    const key = [action.type, action.kind, action.provider, action.billable, told.title.replace(told.title.includes('“' + action.name + '”') ? '“' + action.name + '”' : action.name, ''), inBrief(told.effect)].join('|');
    alike.set(key, [...(alike.get(key) ?? []), action]);
  }
  const lines: string[] = [];
  const told = new Set<PlanReportAction>();
  for (const action of sorted) {
    if (told.has(action)) continue;
    const where = providerName(action.provider) + (action.billable ? ' · may incur charges' : '');
    const group = [...alike.values()].find(members => members.length >= 3 && members.includes(action));
    if (group) {
      group.forEach(member => told.add(member));
      const shared = inBrief(describePlanAction(action, lightTone, report.setupPurpose).effect);
      const names = group.slice(0, 8).map(member => member.name).join(', ') + (group.length > 8 ? ` and ${group.length - 8} more` : '');
      const many = group.length + ' ' + manyOf(action.kind);
      // The line says what the actions' own titles say, so the list and the details agree.
      const title = describePlanAction(action, lightTone, report.setupPurpose).title;
      const label = /^Bring .* under Hypervibe management$/.test(title) ? `Bring ${many} under Hypervibe management`
        : /^Add cloud resources for /.test(title) ? `Add cloud resources for ${many}` : `${action.type === 'create' ? 'Add' : 'Update'} ${many}`;
      lines.push(`<li><a href="#action-${pending.indexOf(action)}">${escape(label)}</a> <span class="muted">· ${escape(where)}</span><p>${escape(names)}${shared ? '. ' + escape(shared) : ''}</p></li>`);
      continue;
    }
    told.add(action);
    const { title, effect } = describePlanAction(action, lightTone, report.setupPurpose);
    const rest = inBrief(effect);
    lines.push(`<li><a href="#action-${pending.indexOf(action)}">${escape(title)}</a> <span class="muted">· ${escape(where)}</span>${rest ? `<p>${escape(rest)}</p>` : ''}</li>`);
  }
  const whole = lines.length > 0 && lines.length <= 12;
  const items = lines.slice(0, 12).join('');
  const more = whole ? '' : lines.length ? `<a href="#review">See all ${pending.length} changes ↓</a>` : '';
  const counted = headline(report, pending, lightTone);
  const sentence = whole && /^\d+ proposed actions?[.,]/.test(counted) ? '' : `<span>${escape(counted)}</span>`;
  // The data badge stays on any plan. The others repeat what each listed line already says.
  const kept = whole ? attentionBadges(pending, true) : '';
  const summed = whole ? (kept ? `<span class="badges">${kept}</span>` : '') : flags;
  return `<div class="plan-overview">${sentence || summed ? `<p class="headline">${sentence}${summed}</p>` : ''}${items ? `<ul>${items}</ul>` : ''}${more}</div>`;
}

function repositoryFileLabel(path: string): string {
  const managed = /^\.github\/workflows\/hypervibe-([a-z0-9-]+)\.ya?ml$/.exec(path);
  if (!managed) return path;
  const name = managed[1]!.replace(/^fix-/, '').split('-').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
  return managed[1]!.startsWith('fix-') ? name + ' repair' : name;
}

export function repositoryPullRequestReview(report: PlanReport): string {
  return report.actions.flatMap(action => {
    if (!action.repositoryFiles?.length) return [];
    const filesByChange = new Map<string, string[]>();
    for (const file of action.repositoryFiles) {
      const comment = file.comments.join(' ') || 'Review the changes to this file in the pull request.';
      const names = filesByChange.get(comment) ?? [];
      names.push(repositoryFileLabel(file.path));
      filesByChange.set(comment, names);
    }
    const edits = [...filesByChange].map(([comment, files]) =>
      `<li><strong>${escape(listed(files))}</strong><span>${escape(comment)}</span></li>`).join('');
    const paths = action.repositoryFiles.filter(file => repositoryFileLabel(file.path) !== file.path)
      .map(file => `<li><code>${escape(file.path)}</code></li>`).join('');
    const keys = new Set(report.actions.filter(other => other.kind === 'secret' && other.provider === 'github'
      && other.type !== 'noop' && other.dependsOn.includes(action.id)).map(other => other.name));
    const consequence = keys.size
      ? `The pull request must merge before Hypervibe can change ${listed([...keys].map(key => `<code>${escape(key)}</code>`))} in GitHub Actions.`
      : report.scope === 'repository'
        ? 'If GitHub Actions secrets also need updating, those updates wait for this pull request to merge.'
        : '';
    return [`<section class="repository-review" aria-label="Proposed repository changes"><h2>Proposed pull request</h2>
<p>Hypervibe proposes opening or updating a pull request in <strong>${escape(action.name)}</strong>. The files change when it merges.</p>
<ul>${edits}</ul>${consequence ? `<p>${consequence}</p>` : ''}${action.billable ? '<p>Running the proposed automation can incur charges.</p>' : ''}
${paths ? `<details><summary>Show workflow file paths</summary><ul>${paths}</ul></details>` : ''}</section>`];
  }).join('');
}

function actionRow(action: PlanReportAction, index: number, group: MapGroup, indexes: Map<string, number | null>, titles: string[], accessCheck: boolean, lightTone: boolean, purpose?: PlanReport['setupPurpose'], open = false) {
  const type = reviewType(action);
  const copy = accessCheck ? { title: actionTitle(action), effect: action.reason } : describePlanAction(action, lightTone, purpose);
  const name = actionTitle(action) !== action.name ? fact('Resource name', escape(action.name)) : '';
  const flags = [
    action.billable && 'May incur charges', action.dataBearing && 'Holds data', action.requiresConfirm && 'Needs your OK',
  ].filter(Boolean);
  // A prerequisite is named the way its own row is. One the plan does not list has no name to show.
  const dependencies = action.dependsOn.flatMap(id => {
    const target = indexes.get(id);
    return typeof target === 'number' ? [`<li><a href="#action-${target}">${escape(titles[target]!)}</a></li>`] : [];
  });
  const anchor = group.actions[0] === action ? `<span id="group-${group.index}"></span>` : '';
  return `<li id="action-${index}" class="action-row" data-action="${escape(action.id)}" data-type="${escape(type)}" data-group="${group.index}">${anchor}
    <details${open ? ' open' : ''}><summary><span class="action-main"><span class="action-name">${escape(copy.title)}</span><span class="action-kind">${escape(group.title)} · ${escape(providerName(action.provider))}</span>
    ${copy.effect ? `<span class="action-effect">${escape(copy.effect)}</span>` : ''}</span></summary>
    <div class="detail"><div class="bits">${flags.map(label => `<span>${label}</span>`).join('')}</div>
    ${action.reason && !action.repositoryFiles?.length && !copy.effect?.includes(action.reason) ? `<p>${escape(action.reason)}</p>` : ''}<dl>
    ${copy.more?.length ? fact('Additional setting changes', `<ul>${copy.more.map(change => `<li>${escape(change)}</li>`).join('')}</ul>`) : ''}
    ${name}
    ${accessCheck ? '' : fact('Checked', action.verified ? 'Confirmed with the provider when this plan was made' : 'Not confirmed with the provider when this plan was made')}
    ${fact('Happens after', dependencies.length ? `<ul>${dependencies.join('')}</ul>` : undefined)}</dl></div></details></li>`;
}

export function renderPlanActions(report: PlanReport): string {
  const accessCheck = report.scope === transferFileAccessCheckScope || report.scope === transferAccessCheckScope;
  // The action list omits resources that already match.
  // One that still needs the reader's OK stays. An access check is a list of checks, not changes, so it shows every one.
  const actions = accessCheck ? report.actions : report.actions.filter(action => !leftAlone(action));
  const map = buildReportMap(actions);
  const indexes = new Map<string, number | null>();
  actions.forEach((action, i) => indexes.set(action.id, indexes.has(action.id) ? null : i));
  const visibleTypes = Object.entries(types).filter(([type]) => actions.some(action => reviewType(action) === type));
  const titles = actions.map(actionTitle);
  const lightTone = !accessCheck && lightToneFor(report);
  // A plan this short is read whole in the list. A map of it, and tools to search it, only repeat it.
  const brief = !accessCheck && actions.length <= 3;
  const rows = actions.map((action, index) =>
    actionRow(action, index, map.groupByAction.get(action)!, indexes, titles, accessCheck, lightTone, report.setupPurpose, brief && actions.length === 1)).join('');
  return `${brief ? '' : mapSection(map, accessCheck)}
<section aria-labelledby="review"><div class="section-head"><h2 tabindex="-1" id="review">Plan actions</h2>${brief ? '' : `<span class="muted">${quantity(actions.length, 'action')}</span>`}</div>
${rows && brief ? `<ol class="action-list">${rows}</ol>` : rows ? `<div class="review-scope" id="selected-group" hidden><a id="back-map" class="button" href="#resource-map">← Back to map</a><strong id="group-name"></strong></div>
<div class="tools" data-interactive hidden><label>Search actions<input type="search" id="search" placeholder="Search by name"></label>
<label>Action type<select id="action-type"><option value="">All types</option>${visibleTypes.map(([type, label]) => `<option value="${type}">${label}</option>`).join('')}</select></label>
<button class="button" id="reset" type="button">Clear filters</button></div>
<p class="result-count" role="status" aria-live="polite" id="result-count"></p>
<p id="empty-filter" class="empty-filter" hidden>No actions match these filters.</p><ol class="action-list">${rows}</ol>` : '<p>No actions are recorded in this plan.</p>'}
</section>`;
}

export function renderPlanNotices(report: PlanReport) {
  const { warnings, costs, next, detail, background } = groupPlanNotices(report);
  // Only what asks something of the reader interrupts the decision. The planner's other notes are kept, folded.
  const notes = warnings.filter(warning => !needsAttention(warning));
  const notices = notice('Blockers', report.blocked, 'blocked') + notice('Check before you approve', warnings.filter(needsAttention), 'warning')
    + notice('Scheduled runtime monitoring', report.runtimeObservationAccess ?? [], 'info')
    + notice('GitHub release access', report.ciReleaseAccess ?? [], 'info')
    + notice('Database cost and protection', costs, 'info');
  const after = notice('What happens next', next, 'info', detail);
  const reference = folded('Not checked yet, because this is the first step', background ?? []) + folded('Technical notes', notes);
  const section = (content: string) => content ? `<section class="notices" aria-label="Plan notices">${content}</section>` : '';
  // The button follows what the reader must weigh. What comes after approval, and the folded notes, follow the button,
  // unless a line about what comes next names a cost: that is part of the decision.
  const costly = next.some(line => /\b(?:charg|cost|bill)/i.test(line));
  return costly ? { decision: section(notices + after), followUp: section(reference) }
    : { decision: section(notices), followUp: section(after + reference) };
}

export function renderPlanFacts(report: PlanReport, localReview = false): string {
  // One small line says where the plan acts, each place a link to its own console. On the local review page the heading
  // above already names the plan and when it was saved, so neither is repeated here; a saved report file has no such
  // heading and keeps both, in this same line.
  const where = [
    localReview ? '' : escape(humanize(report.scope)),
    ...cloudFacts(report).map(({ label, value, href }) => typeof value === 'string' ? `${escape(label)} ${href
      ? `<a href="${escape(href)}" ${localReview ? 'target="_blank" rel="noopener noreferrer"' : 'rel="noreferrer"'} aria-label="${escape(label + ' ' + value)}">${escape(value)}</a>`
      : escape(value)}` : ''),
    localReview ? '' : `Created ${timeTag(report.createdAt)}`,
  ].filter(Boolean).map(item => `<span>${item}</span>`).join('');
  // What a file copy moves between, and how a whole plan is approved, are part of what is being agreed to and stay as they were.
  const metadata = [
    ...(report.bucketCopy ? [
      fact('Railway source bucket', escape(report.bucketCopy.sourceBucket)),
      fact('Google Cloud destination bucket', `<a href="https://console.cloud.google.com/storage/browser/${encodeURIComponent(report.bucketCopy.targetBucket)}" target="_blank" rel="noopener noreferrer">${escape(report.bucketCopy.targetBucket)}</a>`),
      fact('Copy job account', escape(report.bucketCopy.copyAccount)),
    ] : []),
    fact('Approval', !localReview && report.approval === 'whole-plan' ? 'Approve the whole plan in the chat or terminal where you requested it.' : undefined),
  ].join('');
  return `${where ? `<p class="where">${where}</p>` : ''}${metadata ? `<dl class="meta">${metadata}</dl>` : ''}`;
}

export function renderPlanReportHtml(report: PlanReport, options: { localReview?: boolean } = {}): string {
  const title = report.scope === transferFileAccessCheckScope ? 'Export file access check'
    : report.scope === transferAccessCheckScope ? 'Transfer access check' : 'Infrastructure plan';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${planReportPolicy}">
<meta name="viewport" content="width=device-width,initial-scale=1">${planIdMeta(report.planId)}<title>${escape(report.project)} · ${title} · Hypervibe</title>
<style>${planReportStyle}</style></head><body>
<a class="skip" href="#review">Skip to plan actions</a>
${options.localReview ? '' : `<header class="mast"><div class="mast-inner"><div class="brand">
<svg class="brand-mark" aria-hidden="true" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.3"><path d="m3 18 5-12m1 12 5-12m1 12 5-12"/></svg>
Hypervibe <span class="brand-topic">${title}</span></div><button id="print" class="button" data-interactive hidden>Print report</button></div></header>`}
<main><div class="title-row"><h1>${escape(report.project)}</h1>${report.environment ? `<span class="environment">Environment · ${escape(report.environment)}</span>` : ''}</div>
${renderPlanOverview(report)}${renderPlanFacts(report, options.localReview)}${repositoryPullRequestReview(report)}${Object.values(renderPlanNotices(report)).join('')}${renderPlanActions(report)}</main><script>${planReportBrowser}</script></body></html>\n`;
}
