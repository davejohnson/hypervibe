import { isReportRepositoryPath, reportSiteHostname } from '../domain/plan/plan-report.js';
import { createHash } from 'node:crypto';
import { browserPermissionKey, clientPermission, planIdMeta, planReviewTitle, type PlanReport, type PlanReportAction } from '../domain/plan/plan-report.js';
import type { PlanNotice } from '../domain/plan/plan-notices.js';
import { resolveActionReviewFacts, type ReviewedRepositoryFile } from '../domain/plan/plan-review-facts.js';
import type { PlanActionType } from '../domain/plan/plan.types.js';
import { actionTitle, buildReportMap, humanize, isNamedResource, setupResource, isSecretReadPermission, lanes, providerName, type MapGroup } from './plan-report-map.js';
import { planReportBrowser } from './plan-report-browser.js';
import { cloudFacts } from './plan-report-links.js';
import { groupPlanNotices, startupMigrationWarning } from './plan-report-notices.js';
import { wordmark } from './local-page-theme.js';
import { planReportStyle } from './plan-report-style.js';
import { planCloudDefinitions, planCloudMark } from './plan-cloud-marks.js';
import { approvalWords, isAddedAccessRule } from './plan-plain-words.js';
import { timeTag } from './local-time.js';
import { describePlanAction, formatMonitoringFacts, googleAccessCopy, isMonitoringSetup, routinePlanActions, isQueueDisconnect, changesSendGridSendingKey } from './plan-action-copy.js';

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
  if (action.setupAccess && action.setupAccess.kind !== 'account' && action.type === 'create') return 'grant';
  if (isSecretReadPermission(action) || setupResource(action)?.operation === 'permission') {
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
  return messages.length ? `<div class="notice ${className}"><h3>${label}</h3><ul>${messages.map(message => `<li>${escape(approvalWords(message))}</li>`).join('')}</ul>${link}</div>` : '';
}
function folded(label: string, messages: string[]) {
  return messages.length ? `<details class="notice info"><summary>${escape(label)}</summary><ul>${messages.map(message => `<li>${escape(approvalWords(message))}</li>`).join('')}</ul></details>` : '';
}
function node(group: MapGroup) {
  const provider = providerName(group.provider);
  const first = group.actions[0];
  const named = isNamedResource(first);
  const title = named ? first.name : group.title;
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

function mapSection(map: ReturnType<typeof buildReportMap>) {
  if (!map.groups.length) return '';
  const zones = lanes.map(lane => {
    const groups = map.groups.filter(group => group.lane === lane);
    return groups.length ? `<div class="map-zone"><h3>${lane}</h3>${groups.map(group => node(group)).join('')}</div>` : '';
  }).join('');
  return `<section id="resource-map" aria-labelledby="map-title"><div class="section-head"><h2 id="map-title">Resource map</h2>
    <a href="#review">View all actions ↓</a></div>
    <div class="resource-map"><div class="map-canvas">
    <svg class="map-wires" aria-hidden="true"><defs><marker id="arrow" markerWidth="5" markerHeight="5" refX="5" refY="2.5" orient="auto"><path d="M0 0L5 2.5L0 5" fill="#728b97"/></marker></defs>
    ${map.edges.map(edge => `<path class="map-wire" marker-end="url(#arrow)" data-from="${edge.from}" data-to="${edge.to}"/>`).join('')}</svg>
    <div class="map-grid">${zones}</div></div>
    ${map.edges.length ? '<p class="map-note">Arrows point from a prerequisite to a group that depends on it.</p>' : ''}</div></section>`;
}

const listed = (parts: string[]) => parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;

/** Already as it should be, and nothing for the reader to decide. */
const leftAlone = (action: PlanReportAction) => action.type === 'noop' && !action.requiresConfirm;

export function onlyPullRequestFiles(actions: PlanReportAction[]) {
  const pending = actions.filter(action => !leftAlone(action));
  if (pending.length !== 1) return undefined;
  return resolveActionReviewFacts(pending[0]!).repositoryFiles;
}

export const proposedActions = (report: PlanReport) => report.actions.filter(action => !leftAlone(action));

function headline(report: PlanReport, pending: PlanReportAction[], lightTone: boolean): { text: string; isActionCount: boolean } {
  const files = onlyPullRequestFiles(report.actions);
  if (files?.length) {
    const noun = files.every(file => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(file.path)) ? 'workflow file' : 'repository file';
    return { text: `One pull request covers ${quantity(files.length, noun)}.`, isActionCount: false };
  }
  if (!report.actions.length) return { text: 'This plan lists no actions.', isActionCount: false };
  if (!pending.length) {
    if (report.actions.some(action => !action.verified)) return { text: 'No changes proposed. Some current settings are unconfirmed.', isActionCount: false };
    return { text: lightTone ? 'No changes proposed. The to-do list can take a nap.' : 'No changes proposed.', isActionCount: false };
  }
  const removals = (['destroy', 'replace', 'revoke'] as const).flatMap(type => {
    const count = pending.filter(action => reviewType(action) === type).length;
    return count ? [quantity(count, {destroy: 'removal', replace: 'replacement', revoke: 'permission removal'}[type])] : [];
  });
  return {
    text: quantity(pending.length, 'proposed action') + (removals.length ? ', including ' + listed(removals) : '') + '.',
    isActionCount: true,
  };
}

function attentionBadges(actions: PlanReportAction[], oneListedAction: boolean): string {
  const steps = (count: number) => count === 1 ? '1 step' : `${count} steps`;
  return ([
    [actions.filter(action => action.billable).length, 'cost', () => 'may incur charges', (n: number) => `${steps(n)} may incur provider charges.`],
    [actions.filter(action => action.dataBearing).length, 'data', (n: number) => n === 1 ? 'holds data' : 'hold data', (n: number) => `${steps(n)} ${n === 1 ? 'touches' : 'touch'} something that stores your data.`],
  ] as Array<[number, string, (n: number) => string, (n: number) => string]>).filter(([count, kind]) => count && (!oneListedAction || kind === 'data'))
    .map(([count, kind, label, tip]) => `<span class="badge" data-badge="${kind}" title="${escape(tip(count))}" aria-label="${escape(tip(count))}">${count} ${label(count)}</span>`).join('');
}

export function lightToneFor(report: PlanReport): boolean {
  return !report.blocked.length && !report.warnings.length && !report.setupPurpose && !report.approval
    && !report.bootstrapCapabilityAccess?.length && !report.ciReleaseAccess?.length && !report.runtimeObservationAccess?.length
    && routinePlanActions(report.actions);
}

function reviewPriority(action: PlanReportAction): number {
  if (action.type === 'destroy' || action.type === 'replace') return 0;
  const facts = resolveActionReviewFacts(action);
  if (reviewType(action) === 'grant' || facts.fieldChanges.some(change => change.kind === 'access' || change.kind === 'service-access')) return 1;
  if (action.dataBearing || action.billable || action.requiresConfirm || !action.verified) return 1;
  return 2;
}

const kinds: Record<string, string> = {
  service: 'app services', secret: 'secrets', database: 'databases', storage: 'file storage buckets', domain: 'domains',
  payment: 'payment settings', email: 'email settings', ci: 'deploy steps', project: 'project settings', repo: 'repository settings',
  ios: 'App Store settings', maintenance: 'maintenance steps', messaging: 'messaging settings',
};
const manyOf = (kind: string) => Object.hasOwn(kinds, kind) ? kinds[kind]! : humanize(kind).toLowerCase() + ' changes';
function targetProvider(report: PlanReport): string | undefined {
  const provider = report.cloudTarget?.provider ?? report.hostingProvider;
  return provider === 'cloudrun' ? 'gcp' : provider;
}

/** Keep each grant visible at the decision, including separate actors with the same role. */
function accessOverview(report: PlanReport, pending: PlanReportAction[]) {
  if (pending.length < 2 || pending.length > 12 || !report.approval || report.bootstrapConnection
    || report.bootstrapCapabilityAccess || report.ciReleaseAccess || report.runtimeObservationAccess) return;
  const accounts = pending.filter(a => a.setupAccess?.kind === 'account');
  const account = accounts[0]?.setupAccess;
  if (accounts.length !== 1 || account?.kind !== 'account') return;
  const rows = new Map<string, string[]>();
  for (const [i, action] of pending.entries()) {
    const copy = googleAccessCopy(action, report);
    const facts = resolveActionReviewFacts(action);
    const simpleCreateEngineReason = !action.reason
      || (facts.engineOperations?.length === 1 && facts.engineOperations[0]!.operation === 'create'
        && facts.engineOperations[0]!.address === action.addresses[0]
        && (!facts.reasonSummary || facts.reasonSummary.kind === 'omit'));
    if (!copy || action.billable || action.dataBearing || action.githubSecretTarget || facts.repositoryFiles?.length
      || !simpleCreateEngineReason
      || facts.fieldChanges.some(change => !isAddedAccessRule(change))) return;
    const grant = action.setupAccess;
    if (grant?.kind === 'browser' || grant?.kind === 'desktop' || grant?.kind === 'probe') return;
    if (!grant || grant.kind === 'account') continue;
    if (grant.kind === 'service' && grant.target !== account.account) return;
    if (grant.role === 'roles/cloudsql.client' && grant.account !== account.account) return;
    const note = grant.role === 'roles/cloudsql.client' ? 'Database sign-in needs separate access.'
      : grant.role === 'roles/browser' ? 'This permission cannot read secret values.' : '';
    const actions = rows.get(copy.actor) ?? [];
    actions.push(`<span><a href="#action-${i}">${escape(copy.operation)}</a>${note ? '<small>' + note + '</small>' : ''}</span>`);
    rows.set(copy.actor, actions);
  }
  const list = [...rows].map(([actor, links]) =>
    `<div><dt>${escape(actor.replace(/^the /, '').replace(/^./, c => c.toUpperCase()))}</dt><dd>${links.join('')}</dd></div>`).join('');
  const deployment = pending.some(action => action.setupAccess?.kind === 'service' && action.setupAccess.role === 'roles/iam.serviceAccountUser');
  return `<section class="access-overview" aria-labelledby="access-heading">
    <h2 id="access-heading">Access for ${escape(account.service)} <span>· ${escape(account.environment)}</span></h2>
    <p><a href="#action-${pending.indexOf(accounts[0])}">Create a dedicated service account</a> in ${escape(report.target ?? '')}.</p>
    <dl>${list}</dl>
    ${deployment ? '<p>Code deployed with the new account can use its permissions.</p>' : ''}
    <p class="muted">No new charges are listed. The running service stays unchanged until a separate plan is applied.</p>
  </section>`;
}

/** The decision and the export share the same preview. The complete list stays in plan order. */
export function renderPlanOverview(report: PlanReport, single?: ReturnType<typeof describePlanAction>): string {
  const pending = proposedActions(report);
  const oneListedAction = pending.length === 1 && !resolveActionReviewFacts(pending[0]!).repositoryFiles?.length;
  const access = accessOverview(report, pending);
  if (access) return access;
  const badges = attentionBadges(pending, oneListedAction);
  const flags = badges ? `<span class="badges">${badges}</span>` : '';
  if (single) {
    const effect = single.singleEffect;
    return (effect ? `<p class="single-effect${pending[0]?.type === 'destroy' ? ' removal-effect' : ''}">${planEffect(report, pending[0], effect, 'single')}</p>` : '') + flags;
  }
  const lightTone = lightToneFor(report);
  const others = pending.filter(action => !resolveActionReviewFacts(action).repositoryFiles?.length);
  // What changes is the list itself: every change, the riskiest first. Only a plan too long to list whole is summed up.
  const sorted = others.slice().sort((a, b) => reviewPriority(a) - reviewPriority(b));
  // Several routine changes of one kind read as one line that names them. A removal or replacement always stands alone.
  const alike = new Map<string, PlanReportAction[]>();
  const reads = new Map<string, Map<PlanReportAction, string>>();
  const descriptions = sorted.map(action => ({ action, copy: describePlanAction(action, lightTone, report) }));
  for (const { action, copy: told } of descriptions) {
    if (told.read && !told.effect && !action.dataBearing && !action.billable) {
      const { account, secret } = told.read;
      const group = reads.get(account) ?? new Map<PlanReportAction, string>();
      group.set(action, secret);
      reads.set(account, group);
    }
    if (!told.group || setupResource(action) || reviewType(action) !== action.type || !action.verified) continue;
    const key = JSON.stringify([told.group, action.kind, action.provider, action.billable, action.dataBearing,
      action.requiresConfirm, action.fieldChanges, told.effect]);
    alike.set(key, [...(alike.get(key) ?? []), action]);
  }
  const lines: string[] = [];
  const told = new Set<PlanReportAction>();
  for (const { action, copy: { title, overviewEffect, read, explainsCost, group: operation } } of descriptions) {
    if (told.has(action)) continue;
    const grants = read && reads.get(read.account);
    const labels = [action.provider !== targetProvider(report) && providerName(action.provider),
      action.billable && !explainsCost && 'may incur charges'].filter(Boolean);
    const where = labels.length ? ` <span class="muted">· ${escape(labels.join(' · '))}</span>` : '';
    if (read && grants?.has(action) && grants.size > 1 && grants.size <= 8) {
      const links = Array.from(grants, ([member, secret]) => {
        told.add(member);
        return `<a href="#action-${pending.indexOf(member)}">${escape(secret)}</a>`;
      });
      lines.push(`<li><strong>Allow the ${escape(read.service)} to read ${links.length} secrets</strong>${where}<p class="secret-links">${links.join('')}</p></li>`);
      continue;
    }
    const group = [...alike.values()].find(members => members.length >= 3 && members.includes(action));
    if (group) {
      group.forEach(member => told.add(member));
      const shared = overviewEffect;
      const names = group.slice(0, 8).map(member => member.name).join(', ') + (group.length > 8 ? ` and ${group.length - 8} more` : '');
      const many = group.length + ' ' + manyOf(action.kind);
      // The line says what the actions' own titles say, so the list and the details agree.
      const label = operation === 'adopt' || operation === 'adopt-update'
        ? `Bring ${many} under Hypervibe management` + (operation === 'adopt-update' ? ' and update their settings' : '')
        : operation === 'cloud-create' ? `Add cloud resources for ${many}` : `${action.type === 'create' ? 'Add' : 'Update'} ${many}`;
      lines.push(`<li><a href="#action-${pending.indexOf(action)}">${escape(label)}</a>${where}<p>${escape(names)}${shared ? '. ' + planEffect(report, action, shared) : ''}</p></li>`);
      continue;
    }
    told.add(action);
    const rest = overviewEffect;
    lines.push(`<li><a href="#action-${pending.indexOf(action)}">${escape(title)}</a>${where}${rest ? `<p>${planEffect(report, action, rest)}</p>` : ''}</li>`);
  }
  // Keep each removal or replacement visible beside approval even on a long plan.
  const limit = Math.max(3, sorted.filter(action => action.type === 'destroy' || action.type === 'replace').length);
  const whole = lines.length > 0 && lines.length <= limit;
  const items = lines.slice(0, limit).join('');
  const more = whole ? '' : lines.length ? `<a href="#review">See all ${pending.length} changes ↓</a>` : '';
  const counted = headline(report, pending, lightTone);
  const sentence = whole && counted.isActionCount ? '' : `<span>${escape(counted.text)}</span>`;
  // The data badge stays on any plan. The others repeat what each listed line already says.
  const kept = whole ? attentionBadges(pending, true) : '';
  const summed = whole ? (kept ? `<span class="badges">${kept}</span>` : '') : flags;
  const label = items && pending.length > 1 ? '<h2 class="eyebrow">Planned changes</h2>' : '';
  return `<div class="plan-overview">${label}${sentence || summed ? `<p class="headline">${sentence}${summed}</p>` : ''}${items ? `<ul>${items}</ul>` : ''}${more}</div>`;
}

function repositoryFileLabel(path: string): string {
  const managed = /^\.github\/workflows\/hypervibe-([a-z0-9-]+)\.ya?ml$/.exec(path);
  if (!managed) return path;
  const name = managed[1]!.replace(/^fix-/, '').split('-').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
  return managed[1]!.startsWith('fix-') ? name + ' repair' : name;
}

// Only paths belonging to a single reviewed GitHub repository get a destination.
function fileMention(report: PlanReport, path: string, label = path): string {
  const owners = report.actions.filter(action => resolveActionReviewFacts(action).repositoryFiles?.some(file => file.path === path));
  const owner = owners.length === 1 ? owners[0] : undefined;
  const file = owner ? resolveActionReviewFacts(owner).repositoryFiles?.find(entry => entry.path === path) : undefined;
  return owner && file ? repositoryFileLink(owner, file, label) : escape(label);
}

function planText(report: PlanReport, value: string): string {
  if (!report.actions.some(action => resolveActionReviewFacts(action).repositoryFiles?.length)) return escape(value);
  return value.split(/([\w./-]*[\w/-])/g).map((part, index) => index % 2 && !part.startsWith('/')
    && (/[./]/.test(part) || part === 'Dockerfile' || part === 'Makefile') ? fileMention(report, part) : escape(part)).join('');
}

const sentences = new Intl.Segmenter('en', { granularity: 'sentence' });

// A saved action can be a whole review in one string. Split before escaping so file
// links, addresses and decimals stay intact. Summaries allow phrasing content only.
function planEffect(
  report: PlanReport,
  action: PlanReportAction | undefined,
  value: string,
  mode: 'single' | 'overview' | 'detail' = 'overview',
): string {
  const monitoring = action && isMonitoringSetup(action) ? resolveActionReviewFacts(action).monitoring : undefined;
  if (monitoring) {
    const detailed = mode === 'detail';
    const extraCost = mode !== 'overview' && action?.billable && !monitoring.explainsCost
      ? ['This can incur charges.'] : undefined;
    const extraNotes = action && !action.verified
      ? ['Hypervibe has not confirmed the current state with ' + providerName(action.provider) + '.'] : undefined;
    const { facts, operations } = formatMonitoringFacts(monitoring, detailed, {
      ...(extraCost ? { extraCost } : {}),
      ...(extraNotes ? { extraNotes } : {}),
    });
    const row = (label: string, html: string) => `<span class="plan-fact" role="listitem"><strong>${escape(label)}</strong><span>${html}</span></span>`;
    const rows = Object.entries(facts).filter(([, items]) => items.length).map(([label, items]) =>
      row(label, items.map(item => `<span>${planText(report, item)}</span>`).join('')));
    if (operations.length) {
      const changes = operations.map(({ verb, name }) =>
        `<span class="plan-operation" role="listitem" data-type="${escape(verb)}"><b>${escape(humanize(verb))}</b><span>${planText(report, name)}</span></span>`).join('');
      rows.push(row(`Changes (${operations.length})`, `<span role="list">${changes}</span>`));
    }
    return `<span class="plan-facts" role="list">${rows.join('')}</span>`;
  }
  if (value.length < 200) return planText(report, value);
  const lines = Array.from(sentences.segment(value), part => part.segment.trim()).filter(Boolean);
  if (lines.length < 2) return planText(report, value);
  return `<span class="plan-points" role="list">${lines.map(line => `<span role="listitem">${planText(report, line)}</span>`).join('')}</span>`;
}

function repositoryFileLink(action: PlanReportAction, file: ReviewedRepositoryFile, label = file.path): string {
  const repo = action.name;
  const text = escape(label);
  if (action.kind !== 'repo' || action.provider !== 'github' || !/^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(repo)
    || ['.', '..'].includes(repo.split('/')[1]!) || !isReportRepositoryPath(file.path)) return text;
  if (file.status === 'create' || file.status === 'unread' || file.status === 'noop') return text;
  return `<a href="https://github.com/${escape(repo)}/blob/HEAD/${escape(file.path)}" target="_blank" rel="noopener noreferrer">${text}</a>`;
}

export function repositoryPullRequestReview(report: PlanReport, repositoryInTitle = false): string {
  return report.actions.flatMap(action => {
    const files = resolveActionReviewFacts(action).repositoryFiles;
    if (!files?.length) return [];
    const edits = files.map(file => {
      const comment = file.status === 'create' ? 'New file in the proposed pull request.' : file.comments.join(' ');
      return `<li><strong>${repositoryFileLink(action, file)}</strong><span>${escape(comment || 'Review the changes in the pull request.')}</span></li>`;
    }).join('');
    const keys = new Set(report.actions.filter(other => other.kind === 'secret' && other.provider === 'github'
      && other.type !== 'noop' && other.dependsOn.includes(action.id)).map(other => other.name));
    const consequence = keys.size
      ? `The pull request must merge before Hypervibe can change ${listed([...keys].map(key => `<code>${escape(key)}</code>`))} in GitHub Actions.`
      : report.scope === 'repository'
        ? 'If GitHub Actions secrets also need updating, those updates wait for this pull request to merge.'
        : '';
    const sections = files.flatMap(file => file.changedSections);
    const sectionEffects: Record<string, string> = {
      permissions: 'change what the workflows can access',
      'job permissions': 'change what the workflows can access',
      'secret references': 'change which secrets are shared with other workflows',
      'event triggers': 'change when workflows run',
      'job steps': 'change the steps that run in GitHub Actions',
    };
    const outcomes = [
      ...new Set(Object.entries(sectionEffects).filter(([section]) => sections.includes(section)).map(([, effect]) => effect)),
      files.some(file => file.pinsDependencies) && 'pin workflow dependencies to specific versions',
      files.some(file => file.updatesHypervibeHelper) && 'update the Hypervibe tools used by workflows',
      sections.some(section => !Object.hasOwn(sectionEffects, section) && section !== 'YAML comments or formatting') && 'change other workflow settings',
    ].filter((outcome): outcome is string => Boolean(outcome));
    const removed = files.filter(file => file.status === 'remove').length;
    const added = files.filter(file => file.status === 'create').length;
    if (removed) outcomes.unshift(`remove ${quantity(removed, 'file')}`);
    if (added) outcomes.push(`add ${quantity(added, 'file')}`);
    const effect = outcomes.length ? listed(outcomes.slice(0, 3)) : 'update ' + quantity(files.length, 'repository file');
    const formattingOnly = files.every(file => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(file.path) && file.formattingOnly === true);
    const summary = formattingOnly
      ? 'Only comments or formatting will change. ' + (files.length === 1 ? 'The workflow will run exactly as it does' : 'The workflows will run exactly as they do') + ' today.'
      : `The pull request will ${effect}. ${outcomes.length > 3 ? 'The file details list additional changes. ' : ''}The files change when you merge it.`;
    return [`<section class="repository-review" aria-label="Proposed repository changes">${repositoryInTitle ? '' : `<h2>Proposed pull request in ${escape(action.name)}</h2>`}
<p>${escape(summary)}</p>
${keys.size ? `<p>${consequence}</p>` : ''}${action.billable ? '<p>Running the proposed automation can incur charges.</p>' : ''}
<details><summary>Review ${quantity(files.length, 'file')}</summary><ul>${edits}</ul>${!keys.size && consequence ? `<p>${consequence}</p>` : ''}</details></section>`];
  }).join('');
}

function cloudLabel(provider: string, target = false): string {
  const mark = planCloudMark(provider, target);
  const name = escape(providerName(provider));
  if (!mark) return name;
  const label = provider === 'aws' ? '<span class="sr-only">AWS</span>' : name;
  return `<span class="target-cloud">${mark}${label}</span>`;
}

function actionRow(action: PlanReportAction, index: number, group: MapGroup, indexes: Map<string, number | null>, titles: string[], lightTone: boolean, report: PlanReport) {
  const type = reviewType(action);
  const copy = describePlanAction(action, lightTone, report);
  const access = action.setupAccess;
  const name = actionTitle(action) !== action.name || (action.kind === 'project' && copy.title !== action.name)
    ? fact('Resource name', escape(action.name)) : '';
  const flags = [
    action.billable && 'May incur charges', action.dataBearing && 'Holds data',
  ].filter(Boolean);
  // A prerequisite is named the way its own row is. One the plan does not list has no name to show.
  const dependencies = action.dependsOn.flatMap(id => {
    const target = indexes.get(id);
    return typeof target === 'number' ? [`<li><a href="#action-${target}">${escape(titles[target]!)}</a></li>`] : [];
  });
  const anchor = group.actions[0] === action ? `<span id="group-${group.index}"></span>` : '';
  const facts = resolveActionReviewFacts(action);
  const recorded = action.reason && !facts.repositoryFiles?.length && !facts.monitoring ? approvalWords(action.reason) : '';
  const reason = recorded && !copy.effect?.includes(recorded) ? planText(report, recorded) : '';
  const operation = !copy.read && facts.hasRawEngineOperationSummary && reason;
  const details = copy.read ? [
    fact('Service', escape(copy.read.service)), fact('Permission', 'Read secret values'),
  ].join('') : access ? [
    fact(access.kind === 'account' ? 'New account' : access.kind === 'desktop' ? 'Client ID' : 'Granted to', escape(access.account)),
    'role' in access && fact('Google role', escape(access.role)),
    fact('Applies to', escape('target' in access ? access.target : report.target ?? '')),
    access.kind === 'probe' && fact('Path', escape(access.path)),
    access.kind === 'project' && access.condition && fact('Limit', 'Project permissions only'),
  ].filter(Boolean).join('') : name;
  return `<li id="action-${index}" class="action-row" data-action="${escape(action.id)}" data-type="${escape(type)}" data-group="${group.index}" data-requires-confirmation="${action.requiresConfirm}">${anchor}
    <details><summary><span class="action-main"><span class="action-name">${escape(copy.title)}</span><span class="action-kind">${escape(group.title)} · ${cloudLabel(action.provider)}</span>
    ${copy.effect ? `<span class="action-effect">${planEffect(report, action, copy.effect, 'detail')}</span>` : ''}</span></summary>
    <div class="detail${access || copy.read ? ' access-detail' : ''}"><div class="bits">${flags.map(label => `<span>${label}</span>`).join('')}</div>
    ${reason && !copy.read && !operation ? `<p>${reason}</p>` : ''}<dl>
    ${copy.more?.length ? fact('Additional setting changes', `<ul>${copy.more.map(change => `<li>${escape(change)}</li>`).join('')}</ul>`) : ''}
    ${details}
    ${fact('Happens after', dependencies.length ? `<ul>${dependencies.join('')}</ul>` : undefined)}
    ${fact('Checked', (access || copy.read) && action.verified ? 'Verified at plan time' : action.verified ? 'Confirmed with the provider when this plan was made' : 'Not confirmed with the provider when this plan was made')}</dl>
    ${access || copy.read || operation ? `<details class="technical"><summary>Technical details</summary><dl>${copy.read
      ? fact('Google account', escape(copy.read.account)) + fact('Secret', escape(copy.read.resource)) + fact('Google role', 'Secret Accessor')
      : access && access.kind !== 'browser' ? fact('Resource name', escape(action.name)) : ''}
      ${access?.kind === 'project' && access.condition ? fact('Condition', escape(access.condition)) : ''}
      ${operation ? fact('Cloud changes', operation) : ''}</dl></details>` : ''}</div></details></li>`;
}

export function renderPlanActions(report: PlanReport): string {
  // The action list omits resources that already match.
  // One that still needs the reader's OK stays.
  const actions = report.actions.filter(action => !leftAlone(action));
  const map = buildReportMap(actions);
  const indexes = new Map<string, number | null>();
  actions.forEach((action, i) => indexes.set(action.id, indexes.has(action.id) ? null : i));
  const visibleTypes = Object.entries(types).filter(([type]) => actions.some(action => reviewType(action) === type));
  const titles = actions.map(action => googleAccessCopy(action, report)?.title ?? actionTitle(action));
  const lightTone = lightToneFor(report);
  // Short plans can be scanned without search controls.
  const brief = actions.length <= 3;
  const rows = actions.map((action, index) =>
    actionRow(action, index, map.groupByAction.get(action)!, indexes, titles, lightTone, report)).join('');
  return `${mapSection(map)}
<section aria-labelledby="review"><div class="section-head"><h2 tabindex="-1" id="review">Plan actions</h2>${brief ? '' : `<span class="muted">${quantity(actions.length, 'action')}</span>`}</div>
${rows ? `<div class="review-scope" id="selected-group" hidden><a id="back-map" class="button" href="#resource-map">← Back to map</a><strong id="group-name"></strong></div>
${brief ? '' : `<div class="tools" data-interactive hidden><label>Search actions<input type="search" id="search" placeholder="Search by name"></label>
<label>Action type<select id="action-type"><option value="">All types</option>${visibleTypes.map(([type, label]) => `<option value="${type}">${label}</option>`).join('')}</select></label>
<button class="button" id="reset" type="button">Clear filters</button></div>
<p class="result-count" role="status" aria-live="polite" id="result-count"></p>
<p id="empty-filter" class="empty-filter" hidden>No actions match these filters.</p>`}<ol class="action-list">${rows}</ol>` : '<p>No actions are recorded in this plan.</p>'}
</section>`;
}

/** Render decision warnings directly from typed PlanNotice entries. Unrecognized notices stay visible verbatim. */
function decisionWarnings(report: PlanReport, warnings: readonly PlanNotice[]): string {
  if (!warnings.length) return '';
  const lines = warnings.map(entry => {
    switch (entry.kind) {
      case 'file-ownership': {
        const link = fileMention(report, entry.path, repositoryFileLabel(entry.path));
        return `Hypervibe doesn’t manage ${link} yet, so it can’t open this pull request. The existing file stays in place.`;
      }
      case 'file-unreadable': {
        const link = fileMention(report, entry.path, repositoryFileLabel(entry.path));
        return `Hypervibe couldn’t read ${link} to compare it with the proposed version. The changes to this file are unverified.`;
      }
      case 'partial-observation':
        return 'Some changes may be missing because Hypervibe could only check part of this environment. Wait for a complete preview before approving.';
      case 'no-services-declared':
        return 'This plan removes any services still running in this environment. Websites served here will go offline and background jobs running here will stop.';
      case 'unverified-database-binding':
        return 'Hypervibe couldn’t verify which database the running app uses. This plan leaves that connection in place.';
      case 'ci-rollback': {
        const restarting = report.actions.some(action => resolveActionReviewFacts(action).rollbackRestart !== undefined);
        const release = restarting ? 'This restarts the current release.' : 'The earlier app version must work with the current database layout.';
        return release + ' ' + startupMigrationWarning;
      }
      case 'shared-env-fallback':
        return escape(`“${entry.environmentName}” will use the shared setting for ${entry.keys.join(', ')}. To use a separate value in this environment, change that setting before approving.`);
      case 'decision':
        return planText(report, approvalWords(entry.display ?? entry.text));
      default:
        return planText(report, approvalWords(entry.text));
    }
  });
  return `<div class="notice warning"><h3>Check before you approve</h3><ul>${[...new Set(lines)].map(line => `<li>${line}</li>`).join('')}</ul></div>`;
}

export function renderPlanNotices(report: PlanReport) {
  const grouped = groupPlanNotices(report);
  const { costs, detail, background, next, technical, warnings, nextAffectsCost } = grouped;
  const notices = notice('Blockers', report.blocked, 'blocked') + decisionWarnings(report, warnings)
    + notice('Permissions by capability', report.bootstrapCapabilityAccess ?? [], 'info')
    + notice('Scheduled runtime monitoring', report.runtimeObservationAccess ?? [], 'info')
    + notice('GitHub release access', report.ciReleaseAccess ?? [], 'info')
    + notice('Database cost and protection', costs, 'info');
  const reference = folded('Not checked yet, because this is the first step', background ?? []) + folded('Technical notes', technical);
  const section = (content: string) => content ? `<section class="notices" aria-label="Plan notices">${content}</section>` : '';
  // The button follows what the reader must weigh. What comes after approval, and the folded notes, follow the button,
  // unless a next-step notice explicitly affects cost: that is part of the decision.
  const changes = report.actions.filter(action => action.type !== 'noop');
  const checkSending = !report.blocked.length && changes.length <= 2 && changes.some(changesSendGridSendingKey);
  const followUp = nextAffectsCost ? [] : [...next];
  if (checkSending) followUp.push('Once the app is using the new key, send a test email from the app to your own inbox and check that it arrives.');
  return {
    decision: section(notices + (nextAffectsCost ? notice('What happens next', next, 'info', detail) : '')),
    followUp: section(notice('What happens next', followUp, 'info', nextAffectsCost ? undefined : detail) + reference),
  };
}

function cloudTargetFact(report: PlanReport, pending: PlanReportAction[]): string {
  const target = report.cloudTarget;
  const targetName = report.cloudAccount?.status === 'signed_in' ? report.cloudAccount.targetName : undefined;
  const named = (id: string) => targetName ? `${targetName} (${id})` : id;
  switch (target?.provider) {
    case 'gcp':
      return fact('Google project', escape(named(target.projectId)));
    case 'aws': {
      const value = [target.accountId, target.region].filter(Boolean).join(' · ');
      return fact('AWS account', escape(value));
    }
    case 'azure': {
      const value = [named(target.subscriptionId), target.resourceGroup].filter(Boolean).join(' · ');
      return fact('Azure subscription', escape(value));
    }
    default: {
      const [only] = pending;
      const browser = pending.length === 1 && only?.setupAccess?.kind === 'browser' && googleAccessCopy(only, report) && only.setupAccess;
      const fallback = (browser || pending.some(clientPermission)
        || pending.some(action => setupResource(action)?.operation === 'zone')) && report.target;
      return fallback ? fact('Google project', escape(fallback)) : '';
    }
  }
}

function cloudMismatchNote(report: PlanReport): string {
  const provider = report.cloudTarget?.provider;
  const reason = provider === 'aws' ? 'different AWS account'
    : provider === 'gcp' ? 'no access to this project'
    : provider === 'azure' ? 'no access to this subscription'
    : 'no access to this target';
  // Deployment plans apply via Hypervibe's saved deployment access; whole-plan setup reviews use the signed-in account.
  return report.approval === 'whole-plan'
    ? ` <span class="target-mismatch">· ${reason}</span>`
    : ` <span class="target-mismatch">· ${reason} (Hypervibe’s deployment access applies the change)</span>`;
}

function cloudAccountFact(report: PlanReport, connectedAs?: string): string {
  const account = report.cloudAccount;
  if (!account) return '';
  switch (account.status) {
    case 'signed_in': {
      if (connectedAs && account.reachesTarget !== false && account.user.toLowerCase() === connectedAs.toLowerCase()) return '';
      const mismatch = account.reachesTarget === false ? cloudMismatchNote(report) : '';
      return fact('Signed in as', escape(account.user) + mismatch);
    }
    case 'not_signed_in':
      if (account.account) {
        const note = report.approval === 'whole-plan'
          ? '(signed out · sign in before applying)'
          : '(signed out · Hypervibe’s deployment access still applies changes)';
        return fact('Project account', `${escape(account.account)} <span class="muted">${note}</span>`);
      }
      return fact('Signed in as', '<span class="muted">Not signed in on this machine</span>');
    case 'unknown':
      if (account.account) return fact('Project account', `${escape(account.account)} <span class="muted">(sign-in check unavailable)</span>`);
      return fact('Signed in as', '<span class="muted">Could not check local login</span>');
  }
}

export function renderPlanTarget(report: PlanReport): string {
  const hostname = reportSiteHostname(report.siteHostname);
  const host = targetProvider(report);
  const googleProject = (report.bootstrapConnection || report.setupPurpose === 'google-project-rename')
    && report.cloudTarget?.provider === 'gcp' && report.cloudTarget.projectId;
  const pending = proposedActions(report);
  const [only] = pending;
  const browser = pending.length === 1 && only?.setupAccess?.kind === 'browser' && googleAccessCopy(only, report) && only.setupAccess;
  const operators = pending.flatMap(action => action.setupAccess?.kind === 'operator' && action.verified
    && action.setupAccess.target === report.bootstrapConnection?.deploymentAccount ? [action.setupAccess.account] : []);
  const connectedAs = googleProject && operators.length === 1 ? operators[0] : undefined;
  const marks = planCloudDefinitions([host ?? '', ...report.actions.map(action => action.provider)]);
  return `${marks}<dl class="context plan-target" aria-label="Plan target">${[
    fact('Project', escape(report.project)),
    fact('Environment', report.environment ? escape(report.environment) : undefined),
    fact('Website', hostname ? `<a href="https://${hostname}" target="_blank" rel="noopener noreferrer">${hostname}</a>` : undefined),
    fact('Cloud', host ? cloudLabel(host, true) : undefined),
    cloudTargetFact(report, pending),
    fact('Connected as', connectedAs ? escape(connectedAs) : undefined),
    cloudAccountFact(report, connectedAs),
    fact('Google account', browser ? escape(browser.account) : undefined),
    fact('Service', browser ? escape(browser.target) : undefined),
    fact('Region', browser ? escape(browser.region) : undefined),
  ].join('')}</dl>`;
}

export function renderPlanFacts(report: PlanReport, localReview = false): string {
  // One small line says where the plan acts, each place a link to its own console. On the local review page the heading
  // above already names the plan and when it was saved, so neither is repeated here; a saved report file has no such
  // heading and keeps both, in this same line.
  const where = [
    localReview ? '' : escape(planReviewTitle(report.scope)),
    ...cloudFacts(report).map(({ label, value, href }) => typeof value === 'string' ? `${escape(label)} ${href
      ? `<a href="${escape(href)}" ${localReview ? 'target="_blank" rel="noopener noreferrer"' : 'rel="noreferrer"'} aria-label="${escape(label + ' ' + value)}">${escape(value)}</a>`
      : escape(value)}` : ''),
    localReview ? '' : `Created ${timeTag(report.createdAt)}`,
  ].filter(Boolean).map(item => `<span>${item}</span>`).join('');
  const metadata = [
    fact('Approval', !localReview && report.approval === 'whole-plan' ? 'Approve the whole plan in the chat or terminal where you requested it.' : undefined),
  ].join('');
  return `${where ? `<p class="where">${where}</p>` : ''}${metadata ? `<dl class="meta">${metadata}</dl>` : ''}`;
}

export function renderPlanReportHtml(report: PlanReport, options: { localReview?: boolean } = {}): string {
  const pending = proposedActions(report);
  const [only] = pending;
  const single = pending.length === 1 && only && browserPermissionKey(only)
    ? describePlanAction(only, lightToneFor(report), report) : undefined;
  const title = escape(single?.title ?? 'Infrastructure plan');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${planReportPolicy}">
<meta name="viewport" content="width=device-width,initial-scale=1">${planIdMeta(report.planId)}<title>${escape(report.project)} · ${title} · Hypervibe</title>
<style>${planReportStyle}</style></head><body>
<a class="skip" href="#review">Skip to plan actions</a>
${options.localReview ? '' : `<header class="mast"><div class="mast-inner"><div class="brand">
${wordmark} <span class="brand-topic">${title}</span></div><button id="print" class="button" data-interactive hidden>Print report</button></div></header>`}
<main><h1>${title}</h1>${renderPlanTarget(report)}
${renderPlanOverview(report, single)}${renderPlanFacts(report, options.localReview)}${repositoryPullRequestReview(report)}${Object.values(renderPlanNotices(report)).join('')}${renderPlanActions(report)}</main><script>${planReportBrowser}</script></body></html>\n`;
}
