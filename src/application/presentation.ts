import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getPluginCommand } from '../plugin/registry.js';
import {
  formatCommandTable,
  formatCommandDataLines,
  formatCommandGuidanceLines,
  formatHypervibeHeader,
  formatTableCell,
  isOutcomeOnlyStatus,
  statusSymbol,
  type CommandEnvelope,
  type CommandTableColumn,
} from './results.js';
import { actionForReport, reviewActionReason } from '../domain/plan/plan-report.js';
import { extractActionReviewFacts } from '../domain/plan/plan-review-facts.js';
import { describePlanAction, routinePlanActions } from '../presentation/plan-action-copy.js';
import { providerName } from '../presentation/plan-report-map.js';

type PresentationTone = 'success' | 'info' | 'warning' | 'danger';

interface PresentationSection {
  title?: string;
  lines: string[];
}

/**
 * Transport-neutral human view of an already-redacted command result.
 * It is presentation only: the command envelope remains the machine contract.
 */
export interface CommandPresentation {
  tone: PresentationTone;
  icon: string;
  title: string;
  context?: string;
  summary?: string;
  sections: PresentationSection[];
}

type DataRecord = Record<string, unknown>;

const COMMAND_PRESENTATION = {
  hv_runs: { label: 'RUNS' },
  hv_review_wait: { label: 'PLAN APPROVAL' },
  hv_secrets: { label: 'SECRETS' },
  hv_db_query: { label: 'DATABASE QUERY' },
  hv_backup_file: { label: 'BACKUP FILE' },
  hv_deploy: { label: 'DEPLOY' },
  hv_rollback: { label: 'ROLLBACK' },
  hv_inspect: { label: 'INSPECT' },
  hv_import: { label: 'IMPORT' },
  hv_destroy: { label: 'DESTROY' },
  hv_logs: { label: 'LOGS' },
  hv_health: { label: 'HEALTH' },
  hv_launch: { label: 'LAUNCH' },
  hv_migrate: { label: 'MIGRATE' },
  hv_ci_status: { label: 'CI STATUS' },
  hv_ci_trigger: { label: 'CI TRIGGER' },
  hv_spec: { label: 'SPEC' },
  hv_plan: { label: 'PLAN' },
  hv_status: { label: 'STATUS' },
  hv_apply: { label: 'APPLY' },
  hv_connections: { label: 'CONNECTIONS' },
  hv_cloud_pair: { label: 'CLOUD PAIR' },
  hv_cloud_requests: { label: 'CREDENTIAL REQUESTS' },
  hv_cloud_secrets: { label: 'SECRET IMPORT' },
  hv_cloud_connections: { label: 'CLOUD CONNECTIONS' },
} as const;

export const PRESENTED_COMMAND_IDS = Object.freeze(Object.keys(COMMAND_PRESENTATION));

function commandLabel(commandId: string): string | undefined {
  return COMMAND_PRESENTATION[commandId as keyof typeof COMMAND_PRESENTATION]?.label
    ?? getPluginCommand(commandId)?.command.presentationLabel;
}

const ACTION_ICONS: Record<string, string> = {
  create: '➕',
  update: '🔧',
  destroy: '🧨',
  delete: '🧨',
  replace: '♻️',
  noop: '✅',
};

function record(value: unknown): DataRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as DataRecord
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

function compactId(value: unknown, max = 18): string | undefined {
  const id = stringValue(value);
  if (!id || id.length <= max) return id;
  return `${id.slice(0, 8)}…${id.slice(-(max - 9))}`;
}

function driftRows(actions: unknown[]): string[] {
  const parsed = actions.map(record).filter((action): action is DataRecord => Boolean(action));
  if (parsed.length === 0) return [];
  const labels = parsed.map((action) => {
    const resource = record(action.resource);
    return stringValue(action.id)
      ?? [stringValue(resource?.kind), stringValue(resource?.name)].filter(Boolean).join(':')
      ?? 'action';
  });
  const labelWidth = Math.min(32, Math.max(12, ...labels.map((label) => label.length)));
  const lines: string[] = [];

  parsed.forEach((action, index) => {
    const type = stringValue(action.type)?.toLowerCase() ?? 'change';
    const resource = record(action.resource);
    const provider = stringValue(resource?.provider);
    const label = labels[index].length > labelWidth
      ? `${labels[index].slice(0, labelWidth - 1)}…`
      : labels[index].padEnd(labelWidth);
    const confirmation = action.requiresConfirm === true ? ' · confirmation required' : '';
    lines.push(`${ACTION_ICONS[type] ?? '•'} ${label}  ${type}${provider ? ` · ${provider}` : ''}${confirmation}`);
    if (typeof action.reason === 'string' && action.reason.length > 0) {
      lines.push(`   ↳ ${action.reason}`);
    }
  });
  return lines;
}

function reviewedPlanActions(values: unknown[], confirmActions: unknown) {
  const ids = Array.isArray(confirmActions) && confirmActions.every((id): id is string => typeof id === 'string')
    ? new Set(confirmActions) : undefined;
  return values.map(value => {
    const raw = record(value);
    const parsed = actionForReport(value, ids);
    const reviewFacts = parsed ? extractActionReviewFacts(value)?.facts : undefined;
    const action = parsed && reviewFacts ? { ...parsed, reviewFacts } : parsed;
    const needsApproval = action?.requiresConfirm ?? (ids?.has(stringValue(raw?.id) ?? '') ?? raw?.requiresConfirm === true);
    return { raw, action, needsApproval };
  });
}

function stripInternalEngineClause(reason: string): string {
  return reason
    .replace(/\s*OpenTofu will [^\n]*?(?:\.(?=\s|$)|$)/g, '')
    .trim();
}

function formatReceiptDisplayMessage(message: string): string {
  return message
    .replace(/^OpenTofu applied /, 'Applied ')
    .replace(/^OpenTofu failed to change /, 'Failed to change ')
    .replace(/^OpenTofu did not start changes /, 'Did not start changes ');
}

function clickableReportLink(reportPath: string): string {
  if (/^(?:https?|file):\/\//i.test(reportPath)) return reportPath;
  return path.isAbsolute(reportPath) ? pathToFileURL(reportPath).href : reportPath;
}

function planChangeRows(entries: ReturnType<typeof reviewedPlanActions>, lightTone: boolean): string[] {
  const lines: string[] = [];
  for (const { raw, action, needsApproval } of entries) {
    const resource = record(raw?.resource);
    const id = action?.id ?? stringValue(raw?.id);
    const type = action?.type ?? stringValue(raw?.type);
    const provider = action?.provider ?? stringValue(resource?.provider);
    const name = action?.name ?? stringValue(resource?.name) ?? id;
    const reason = action ? action.reason : typeof raw?.reason === 'string' ? reviewActionReason(id, raw.reason) : undefined;
    if (action) {
      const { title, effect, more } = describePlanAction(action, lightTone);
      lines.push(`${ACTION_ICONS[action.type]} ${title}`);
      if (effect) lines.push('   ' + effect);
      for (const fact of more ?? []) lines.push('   ' + fact);
      for (const file of action.repositoryFiles ?? []) {
        lines.push(`   ${file.path} · ${file.comments.join(' ') || 'Review the changes in the pull request.'}`);
      }
      const displayReason = reason && action.type !== 'destroy' && action.type !== 'replace'
        ? stripInternalEngineClause(reason)
        : reason;
      if (displayReason && !effect?.includes(displayReason) && !more?.includes(displayReason)) lines.push('   ' + displayReason);
    } else {
      // Preserve known facts for unfamiliar command versions without interpreting a new operation or diff.
      const verb = type ? `Recorded action “${type}”` : 'Recorded change';
      lines.push(`• ${verb}${name ? ' for ' + name : ''}. This version cannot describe its effect.`);
      if (reason) lines.push('   ' + reason);
      if (raw?.billable === true) lines.push('   This can incur charges.');
      if (raw?.verified === false) lines.push('   The current state has not been confirmed with the provider.');
    }
    const facts = [
      provider ? providerName(provider) : undefined,
      (action?.dataBearing ?? raw?.dataBearing === true) ? 'Holds data' : undefined,
      needsApproval ? 'Needs your OK' : undefined,
      id && (needsApproval || !action) && id !== name ? `Action ID ${id}` : undefined,
    ].filter(Boolean);
    if (facts.length) lines.push('   ' + facts.join(' · '));
  }
  return lines;
}

function receiptRows(receipts: unknown[]): string[] {
  return receipts.map((value) => {
    const receipt = record(value);
    if (!receipt) return `• ${String(value)}`;
    const status = stringValue(receipt.status)?.toLowerCase() ?? 'unknown';
    const actionId = stringValue(receipt.actionId) ?? 'action';
    const rawMessage = stringValue(receipt.error) ?? stringValue(receipt.message);
    const message = rawMessage ? formatReceiptDisplayMessage(rawMessage) : undefined;
    const statusText = isOutcomeOnlyStatus(status) ? '' : ` · ${status}`;
    return `${statusSymbol(status)} ${actionId}${statusText}${message ? ` · ${message}` : ''}`;
  });
}

function serviceRows(services: unknown[]): string[] {
  const parsed = services.map(record);
  if (parsed.some((service) => !service)) return services.map((value) => `• ${String(value)}`);
  const records = parsed.filter((service): service is DataRecord => Boolean(service)).slice(0, 12);
  const hasStatus = records.some((service) => service.status !== undefined && !isOutcomeOnlyStatus(service.status));
  const hasUrl = records.some((service) => stringValue(service.url));
  const hasId = records.some((service) => service.id !== undefined);
  const columns: CommandTableColumn[] = [
    { header: 'RESULT', value: (service) => statusSymbol(service.status), maxWidth: 6 },
    { header: 'SERVICE', value: (service) => service.name, maxWidth: 40 },
    ...(hasStatus ? [{ header: 'STATUS', value: (service: DataRecord) => service.status, maxWidth: 20 }] : []),
    ...(hasUrl ? [{ header: 'URL', value: (service: DataRecord) => service.url, maxWidth: 120 }] : []),
    ...(hasId ? [{ header: 'SERVICE ID', value: (service: DataRecord) => service.id, maxWidth: 48 }] : []),
  ];
  const lines = formatCommandTable(records, columns);
  if (services.length > records.length) lines.push(`… ${services.length - records.length} more services`);
  return lines;
}

function genericLines(data: DataRecord, omitted: Set<string>): string[] {
  const remaining = Object.fromEntries(
    Object.entries(data).filter(([key, value]) => !omitted.has(key) && value !== undefined)
  );
  if (Object.keys(remaining).length === 0) return [];
  return formatCommandDataLines(remaining).map((line) => (
    line.startsWith('  - ') ? `  • ${line.slice(4)}` : line
  ));
}

function statusWord(data: DataRecord): string | undefined {
  return stringValue(data.status)?.toLowerCase()
    ?? stringValue(data.phase)?.toLowerCase()
    ?? stringValue(data.state)?.toLowerCase();
}

function contextValue(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  const valueRecord = record(value);
  return stringValue(valueRecord?.name)
    ?? stringValue(valueRecord?.scope)
    ?? stringValue(valueRecord?.path)
    ?? stringValue(valueRecord?.id);
}

/**
 * Shared success presenter for the whole command surface. Commands with a
 * genuinely different review task (plan/apply/status/health/CI/logs) layer a
 * focused presenter on top of the same envelope renderer below.
 */
function commandPresentation(commandId: string, value: unknown): CommandPresentation {
  const data = record(value);
  const label = commandLabel(commandId);
  const status = data ? statusWord(data) : undefined;
  const blocked = data
    ? status === 'blocked' || arrayValue(data.blocked).length > 0 || arrayValue(data.actionScopedBlocked).length > 0
    : false;
  const failed = data?.success === false
    || ['failed', 'failure', 'error', 'errored', 'rejected', 'canceled', 'cancelled'].includes(status ?? '');
  const pending = data?.pending === true || status?.startsWith('needs_')
    || ['pending', 'queued', 'running', 'in_progress', 'waiting', 'approval_required'].includes(status ?? '');
  const partial = status === 'partial';
  const icon = failed ? '❌' : blocked || partial ? '🚧' : pending ? '⏳' : '✅';
  const suffix = failed ? 'STOPPED' : blocked ? 'BLOCKED' : partial ? 'PARTIAL' : pending ? 'PENDING' : 'COMPLETE';
  const context = data
    ? [
      contextValue(data.project),
      stringValue(data.environment),
      stringValue(data.service),
      contextValue(data.repository),
      stringValue(data.provider),
    ].filter((entry, index, entries): entry is string => Boolean(entry) && entries.indexOf(entry) === index).join(' · ')
    : '';
  const summary = data ? stringValue(data.message) : undefined;
  const details = data
    ? genericLines(data, new Set(['project', 'environment', 'service', 'repository', 'provider', 'message', 'htmlPath']))
    : value === undefined ? [] : formatCommandDataLines(value);

  return {
    tone: failed ? 'danger' : blocked || partial || pending ? 'warning' : 'success',
    icon,
    title: label ? `${label} ${suffix}` : suffix,
    ...(context ? { context } : {}),
    ...(summary ? { summary } : {}),
    sections: details.length > 0 ? [{ title: '📦  RESULT', lines: details }] : [],
  };
}

function runsPresentation(data: DataRecord): CommandPresentation {
  const context = [stringValue(data.project), stringValue(data.environment)].filter(Boolean).join(' · ');
  if (data.status === 'no_apply_recorded') {
    return { tone: 'info', icon: 'ℹ️', title: 'NO APPLY RECORDED', context, sections: [] };
  }
  if (typeof data.receiptCount !== 'number' || !data.runId) return commandPresentation('hv_runs', data);
  const watch = record(record(data.suggestedCall)?.input);
  const succeeded = data.status === 'succeeded';
  const last = record(data.lastStep);
  const status = data.status === 'pending' && !watch ? 'STOPPED WITH WORK PENDING' : String(data.status).toUpperCase();
  return {
    tone: watch ? 'info' : succeeded ? 'success' : 'warning',
    icon: watch ? '⏳' : succeeded ? '✅' : '⚠️',
    title: `${String(data.type).toUpperCase()} · ${status}`,
    context,
    summary: last ? `${plural(data.receiptCount, 'step')} recorded. Last step · ${last.step} (${last.status})` : 'No steps recorded.',
    sections: watch ? [{ title: 'Wait for an update', lines: [
      `hypervibe runs --action progress --run-id ${data.runId} --after-receipt ${data.receiptCount} --wait-seconds ${watch.waitSeconds}`,
    ] }] : succeeded ? [{ title: 'Run ID', lines: [String(data.runId)] }]
      : [{ title: 'Inspect this attempt', lines: [`hypervibe runs --action get --run-id ${data.runId}`] }],
  };
}

function launchPresentation(data: DataRecord): CommandPresentation {
  if (data.status !== 'needs_confirmation') return commandPresentation('hv_launch', data);
  const { accessChanges, ...details } = data;
  const changes = arrayValue(details.changes).map(record);
  const hasReasons = changes.length > 0 && changes.every((change): change is DataRecord & { change: string } => typeof change?.change === 'string');
  if (hasReasons) delete details.changes;
  const presentation = commandPresentation('hv_launch', details);
  if (hasReasons) {
    const lines = changes.flatMap(change => {
      const id = stringValue(change.id);
      return ['• ' + reviewActionReason(id, change.change), ...(id ? ['   Action ID ' + id] : [])];
    });
    presentation.sections.unshift({ title: 'PROPOSED CHANGES', lines });
  }
  const access = record(accessChanges);
  const lines: string[] = [];
  for (const entry of arrayValue(access?.plannedControls)) {
    const control = record(entry);
    if (!control) continue;
    const setting = stringValue(control.field)?.split('.').at(-1)?.replaceAll('_', ' ');
    lines.push(`• Planned cloud access for ${control.resource} (${setting}) would change from ${control.from} to ${control.to}.`);
  }
  for (const entry of arrayValue(access?.secretReaderChangesSinceAppliedSpec)) {
    const reader = record(entry);
    if (!reader) continue;
    const previous = arrayValue(reader.previous).join(', ') || 'no services';
    const current = arrayValue(reader.current).join(', ') || 'no services';
    lines.push(`• ${reader.name} declared recipients changed from ${previous} to ${current} since the last applied spec.`);
  }
  if (lines.length) presentation.sections.unshift({ title: 'ACCESS CHANGES', lines });
  return { ...presentation, title: 'LAUNCH NEEDS APPROVAL', tone: 'info', icon: '📋' };
}

function planPresentation(data: DataRecord, envelope: CommandEnvelope): CommandPresentation {
  const actions = reviewedPlanActions(arrayValue(data.actions), data.confirmActions);
  const blocked = arrayValue(data.blocked);
  const actionScopedBlocked = arrayValue(data.actionScopedBlocked);
  const inputRequired = arrayValue(data.inputRequired);
  const connectBeforeApply = actionScopedBlocked.some((value) => (
    record(value)?.policy !== 'action-scoped-if-independent-actions'
  ));
  const pending = numberValue(data.pendingActionCount)
    ?? actions.filter(({ raw }) => raw?.type !== 'noop').length;
  const noop = numberValue(data.noopActionCount) ?? numberValue(data.unchanged) ?? actions.filter(({ raw }) => raw?.type === 'noop').length;
  const confirmations = actions.filter(({ needsApproval }) => needsApproval).length;
  const isBlocked = blocked.length > 0 || inputRequired.length > 0 || connectBeforeApply;
  const email = record(data.emailSenderReadiness);
  const dns = record(email?.dns);
  const emailNotReady = Boolean(email && (email.status !== 'verified' || (dns && dns.status !== 'configured')));
  const domainSecurity = record(data.domainSecurity);
  const domainNeedsReview = Boolean(domainSecurity && domainSecurity.status !== 'observed');
  const webhookReadiness = record(data.webhookReadiness);
  const webhooksNeedReview = Boolean(webhookReadiness && webhookReadiness.status !== 'configured');
  const observation = data.mode === 'observation';
  const described = actions.flatMap(({ action }) => action ? [action] : []);
  const complete = Array.isArray(data.actions) && described.length === actions.length;
  const verifiedIdle = pending === 0 && complete && data.verified === true && described.every(action => action.verified && action.type === 'noop');
  const verificationIncomplete = pending === 0 && (data.verified === false || actions.some(({ action }) => !action?.verified));
  const lightTone = data.scope === 'full' && data.verified === true && !isBlocked && !actionScopedBlocked.length
    && !envelope.warnings?.length && !arrayValue(data.confirmActions).length && !arrayValue(data.unmanaged).length
    && !emailNotReady && !domainNeedsReview && !webhooksNeedReview
    && !arrayValue(data.databaseConsumers).length && !observation
    && complete && routinePlanActions(described);
  const emptyTitle = observation ? 'OBSERVATION' : verificationIncomplete ? 'VERIFICATION INCOMPLETE'
    : verifiedIdle ? 'IN SYNC' : 'NO CHANGES PROPOSED';
  const title = isBlocked ? 'PLAN BLOCKED' : emailNotReady ? 'EMAIL NOT READY' : domainNeedsReview ? 'DOMAIN SECURITY NEEDS REVIEW' : webhooksNeedReview ? 'WEBHOOKS NEED REVIEW' : pending === 0 ? emptyTitle : 'PLAN READY';
  const needsAttention = emailNotReady || domainNeedsReview || webhooksNeedReview || verificationIncomplete;
  const idleSummary = lightTone && verifiedIdle && noop > 0 ? 'No changes proposed. The to-do list can take a nap.' : 'No changes proposed.';
  const stats = [
    plural(pending, 'change'),
    noop > 0 ? `${noop} already in sync` : undefined,
    confirmations > 0 ? plural(confirmations, 'confirmation') : undefined,
    actionScopedBlocked.length > 0 ? plural(actionScopedBlocked.length, 'scoped blocker') : undefined,
  ].filter(Boolean).join(' · ');
  const context = [
    stringValue(data.environment),
    compactId(data.planId) ? `plan ${compactId(data.planId)}` : undefined,
  ].filter(Boolean).join(' · ');
  const sections: PresentationSection[] = [];
  if (data.afterRemoval) sections.push({ title: 'COSTS AFTER REMOVAL', lines: formatCommandDataLines(data.afterRemoval) });
  if (data.costReview) sections.push({ title: 'COST AT ZERO TRAFFIC', lines: formatCommandDataLines({ costReview: data.costReview }) });
  if (actions.length > 0) sections.push({ title: '🛠️  PROPOSED CHANGES', lines: planChangeRows(actions, lightTone) });
  if (blocked.length > 0 || actionScopedBlocked.length > 0) {
    const blockerData = {
      ...(blocked.length > 0 ? { blocked } : {}),
      ...(actionScopedBlocked.length > 0 ? { actionScopedBlocked } : {}),
    };
    sections.push({ title: '🚧  BLOCKED', lines: formatCommandDataLines(blockerData) });
  }
  const details = genericLines(data, new Set([
    'environment', 'planId', 'htmlPath', 'pendingActionCount', 'noopActionCount', 'totalActionCount',
    'actions', 'blocked', 'actionScopedBlocked', 'summary', 'unchanged',
  ]));
  if (details.length > 0) sections.push({ title: '📎  DETAILS', lines: details });
  return {
    tone: isBlocked || needsAttention ? 'warning' : verifiedIdle ? 'success' : 'info',
    icon: isBlocked ? '🚧' : needsAttention ? '⚠️' : verifiedIdle ? '✅' : '📋',
    title,
    ...(context ? { context } : {}),
    summary: pending === 0 ? idleSummary : stats,
    sections,
  };
}

function statusPresentation(data: DataRecord): CommandPresentation {
  const drift = arrayValue(data.drift);
  const blocked = arrayValue(data.blocked);
  const unmanaged = arrayValue(data.unmanaged);
  const services = arrayValue(data.services);
  const inSync = data.inSync === true;
  const restartRequired = data.restartRequired === true;
  const runtimeConfiguration = record(data.runtimeConfiguration);
  const rolloutServices = arrayValue(runtimeConfiguration?.services);
  const verified = data.verified === true;
  const apiPolicy = record(data.apiReleasePolicy);
  const apiNeedsReview = Boolean(apiPolicy && apiPolicy.status !== 'configured');
  const isBlocked = blocked.length > 0 || apiPolicy?.status === 'blocked';
  const email = record(data.emailSenderReadiness);
  const dns = record(email?.dns);
  const emailNotReady = Boolean(email && (email.status !== 'verified' || (dns && dns.status !== 'configured')));
  const domainSecurity = record(data.domainSecurity);
  const domainNeedsReview = Boolean(domainSecurity && domainSecurity.status !== 'observed');
  const webhookReadiness = record(data.webhookReadiness);
  const webhooksNeedReview = Boolean(webhookReadiness && webhookReadiness.status !== 'configured');
  const title = isBlocked
    ? 'STATUS BLOCKED'
    : restartRequired
      ? 'RESTART REQUIRED'
      : apiNeedsReview ? 'API POLICY NEEDS REVIEW' : emailNotReady ? 'EMAIL NOT READY' : domainNeedsReview ? 'DOMAIN SECURITY NEEDS REVIEW' : webhooksNeedReview ? 'WEBHOOKS NEED REVIEW' : inSync
        ? 'IN SYNC'
        : drift.length > 0
          ? 'DRIFT DETECTED'
          : 'STATUS UNKNOWN';
  const summary = [
    plural(drift.length, 'change'),
    services.length > 0 ? plural(services.length, 'service') : undefined,
    rolloutServices.length > 0 ? `${plural(rolloutServices.length, 'service')} awaiting rollout` : undefined,
    unmanaged.length > 0 ? plural(unmanaged.length, 'unmanaged resource') : undefined,
    verified ? 'provider verified' : 'verification incomplete',
  ].filter(Boolean).join(' · ');
  const sections: PresentationSection[] = [];
  if (data.spend) sections.push({ title: 'MONTH-TO-DATE SPEND', lines: formatCommandDataLines({ spend: data.spend, coverage: data.costCoverage, requestedWarning: data.requestedSpendWarning }) });
  if (apiPolicy) sections.push({ title: 'API RELEASE POLICY', lines: formatCommandDataLines({ apiReleasePolicy: apiPolicy }) });
  if (drift.length > 0) sections.push({ title: '🛠️  DRIFT', lines: driftRows(drift) });
  if (blocked.length > 0) {
    sections.push({ title: '🚧  BLOCKED', lines: formatCommandDataLines({ blocked }) });
  }
  if (rolloutServices.length > 0) {
    sections.push({ title: '♻️  ROLLOUT', lines: formatCommandDataLines({ runtimeConfiguration }) });
  }
  if (services.length > 0) sections.push({ title: '🌐  SERVICES', lines: serviceRows(services) });
  const details = genericLines(data, new Set([
    'environment', 'specRevision', 'verified', 'inSync', 'restartRequired', 'runtimeConfiguration',
    'summary', 'drift', 'blocked', 'unmanaged', 'services',
  ]));
  if (details.length > 0) sections.push({ title: '📎  DETAILS', lines: details });
  return {
    tone: isBlocked || emailNotReady || domainNeedsReview || webhooksNeedReview ? 'warning' : inSync && !restartRequired ? 'success' : 'warning',
    icon: isBlocked ? '🚧' : restartRequired ? '♻️' : emailNotReady || domainNeedsReview || webhooksNeedReview ? '⚠️' : inSync ? '✅' : '⚠️',
    title,
    context: [
      stringValue(data.environment),
      numberValue(data.specRevision) !== undefined ? `spec r${data.specRevision}` : undefined,
    ].filter(Boolean).join(' · '),
    summary,
    sections,
  };
}

function applyPresentation(data: DataRecord): CommandPresentation {
  const receipts = arrayValue(data.receipts);
  const statuses = receipts.map((value) => stringValue(record(value)?.status)?.toLowerCase() ?? 'unknown');
  const pending = statuses.filter((status) => status === 'pending').length;
  const blocked = statuses.filter((status) => ['blocked', 'skipped_requires_confirm'].includes(status)).length;
  const failed = statuses.filter((status) => ['failed', 'failure'].includes(status)).length;
  const skipped = statuses.filter((status) => status === 'aborted').length;
  const succeeded = statuses.filter((status) => ['success', 'succeeded', 'complete', 'completed'].includes(status)).length;
  const applied = data.applied === true;
  const stopped = failed > 0 || (!applied && pending === 0 && blocked === 0 && skipped === 0);
  const interrupted = blocked > 0 || pending > 0 || skipped > 0;
  const title = stopped ? 'APPLY STOPPED' : pending > 0 ? 'APPLY PENDING' : blocked > 0 ? 'APPLY BLOCKED' : skipped > 0 ? 'APPLY ABORTED' : 'APPLY COMPLETE';
  const details = genericLines(data, new Set(['applied', 'applyRunId', 'environment', 'receipts']));
  return {
    tone: stopped ? 'danger' : interrupted ? 'warning' : 'success',
    icon: stopped ? '❌' : pending > 0 ? '⏳' : blocked > 0 ? '🚧' : skipped > 0 ? '⏭️' : '✅',
    title,
    context: [
      stringValue(data.environment),
      compactId(data.applyRunId) ? `run ${compactId(data.applyRunId)}` : undefined,
    ].filter(Boolean).join(' · '),
    summary: [
      plural(succeeded, 'succeeded action'),
      pending > 0 ? plural(pending, 'pending action') : undefined,
      blocked > 0 ? plural(blocked, 'blocked action') : undefined,
      failed > 0 ? plural(failed, 'failed action') : undefined,
      skipped > 0 ? plural(skipped, 'skipped action') : undefined,
    ].filter(Boolean).join(' · '),
    sections: [
      ...(receipts.length > 0 ? [{ title: '🧾  RECEIPTS', lines: receiptRows(receipts) }] : []),
      ...(details.length > 0 ? [{ title: '📎  DETAILS', lines: details }] : []),
    ],
  };
}

function healthPresentation(data: DataRecord): CommandPresentation {
  if (typeof data.role === 'string' && ['verified', 'failed', 'unknown'].includes(String(data.state))) {
    const verified = data.state === 'verified'; const failed = data.state === 'failed';
    return { tone: verified ? 'success' : failed ? 'danger' : 'warning', icon: verified ? '✅' : failed ? '❌' : '⚠️',
      title: `APPLICATION OPERATION ${verified ? 'VERIFIED' : failed ? 'FAILED' : 'UNVERIFIED'}`,
      context: [data.role, compactId(data.operationId) ? `rotation ${compactId(data.operationId)}` : undefined].filter(Boolean).join(' · '),
      summary: stringValue(data.reason),
      sections: Array.isArray(data.checks) && data.checks.length ? [{ title: '🧾  OPERATION RECEIPTS', lines: formatCommandDataLines({ checks: data.checks }) }] : [],
    };
  }
  const check = record(data.check);
  const maintenance = record(data.maintenance);
  const deploymentHealth = record(data.deploymentHealth);
  const maintenanceActive = data.state === 'maintenance' || maintenance?.observed === 'active';
  const checkOk = check?.ok === true;
  const deploymentState = stringValue(deploymentHealth?.state);
  const noHttp = data.httpCheck === 'not-applicable';
  const healthy = (checkOk || noHttp) && (deploymentState === undefined || deploymentState === 'healthy');
  const unknown = (checkOk || noHttp) && deploymentState === 'unknown';
  const title = maintenanceActive ? 'MAINTENANCE ACTIVE' : healthy ? 'HEALTHY' : unknown ? 'HEALTH UNKNOWN' : 'HEALTH CHECK FAILED';
  const status = numberValue(check?.status);
  const latency = numberValue(check?.latencyMs);
  const summary = maintenanceActive
    ? 'HTTP health is intentionally suppressed.'
    : [
      noHttp ? 'HTTP check not applicable' : status !== undefined ? `HTTP ${status}` : stringValue(check?.error) ?? 'No HTTP result',
      latency !== undefined ? `${latency} ms` : undefined,
      deploymentState ? `deployments ${deploymentState}` : undefined,
    ].filter(Boolean).join(' · ');
  const details = genericLines(data, new Set(['service', 'baseUrl', 'state', 'check']));
  return {
    tone: maintenanceActive ? 'info' : healthy ? 'success' : unknown ? 'warning' : 'danger',
    icon: maintenanceActive ? '🛠️' : healthy ? '✅' : unknown ? '⚠️' : '❌',
    title,
    context: [stringValue(data.service), stringValue(data.baseUrl)].filter(Boolean).join(' · '),
    summary,
    sections: details.length > 0 ? [{ title: '📎  DETAILS', lines: details }] : [],
  };
}

function textLines(value: unknown): string[] {
  const text = stringValue(value);
  if (!text) return [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  return lines.length > 0 ? lines : [];
}

function logSeverityIcon(severity: unknown): string {
  switch (stringValue(severity)?.toLowerCase()) {
    case 'fatal':
    case 'error':
      return '❌';
    case 'warn':
    case 'warning':
      return '⚠️';
    case 'debug':
      return '🔍';
    default:
      return '•';
  }
}

function runtimeLogRows(logs: unknown[]): string[] {
  if (logs.length === 0) return ['(no log entries returned)'];
  return logs.flatMap((value) => {
    const entry = record(value);
    if (!entry) return [`• ${String(value)}`];
    const timestamp = stringValue(entry.timestamp);
    const severity = stringValue(entry.severity);
    const prefix = [timestamp, severity?.toUpperCase()].filter(Boolean).join(' · ');
    const messages = textLines(entry.message);
    if (messages.length === 0) return [`${logSeverityIcon(severity)} ${prefix || '(empty log entry)'}`];
    return messages.map((line, index) => (
      index === 0
        ? `${logSeverityIcon(severity)} ${prefix ? `${prefix} · ` : ''}${line}`
        : `  │ ${line}`
    ));
  });
}

function ciLogRows(logs: unknown[]): string[] {
  if (logs.length === 0) return ['(no job logs returned)'];
  const lines: string[] = [];
  logs.forEach((value, index) => {
    const entry = record(value);
    if (index > 0) lines.push('');
    if (!entry) {
      lines.push(`• ${String(value)}`);
      return;
    }
    const phase = stringValue(entry.status) ?? stringValue(entry.phase) ?? 'unknown';
    const outcome = stringValue(entry.conclusion) ?? stringValue(entry.phase) ?? phase;
    const name = stringValue(entry.name) ?? 'job';
    const jobId = compactId(entry.jobId);
    const phaseText = phase === outcome ? '' : ` · ${phase}`;
    lines.push(`${statusSymbol(outcome)} ${outcome} · ${name}${phaseText}${jobId ? ` · job ${jobId}` : ''}`);
    if (typeof entry.error === 'string') {
      lines.push(`  ❌ ${entry.error}`);
      return;
    }
    const returned = numberValue(entry.returnedLines);
    const total = numberValue(entry.lineCount);
    if (returned !== undefined || total !== undefined || entry.truncated === true) {
      lines.push(`  ${[
        returned !== undefined ? `${returned} returned` : undefined,
        total !== undefined ? `${total} total` : undefined,
        entry.truncated === true ? 'tail truncated' : undefined,
      ].filter(Boolean).join(' · ')}`);
    }
    const content = textLines(entry.text);
    if (content.length === 0) {
      lines.push('  │ (no log text returned)');
    } else {
      content.forEach((line) => lines.push(`  │ ${line}`));
    }
  });
  return lines;
}

function ciRunRows(runs: unknown[]): string[] {
  if (runs.length === 0) return ['No runs returned.'];
  const parsed = runs.map(record);
  if (parsed.some((run) => run === undefined)) {
    return formatCommandDataLines({ runs });
  }

  const records = parsed as DataRecord[];
  const names = records.map((run) => formatTableCell(run.name, Number.MAX_SAFE_INTEGER));
  const sharedName = names.length > 0
    && names.every((name) => name.length > 0 && name === names[0])
      ? formatTableCell(names[0], 40)
      : undefined;
  const visible = records.slice(0, 12);
  const resultValue = (run: DataRecord) => run.conclusion ?? run.phase ?? run.status ?? run.nativeStatus;
  const resultCell = (run: DataRecord) => {
    const result = stringValue(resultValue(run)) ?? 'unknown';
    return `${statusSymbol(result)} ${result}`;
  };
  const stateValue = (run: DataRecord) => {
    const state = run.status ?? run.phase ?? run.nativeStatus;
    return run.conclusion !== null && run.conclusion !== undefined
      ? state
      : isOutcomeOnlyStatus(state) ? undefined : state;
  };
  const hasState = visible.some((run) => stateValue(run) !== undefined);
  const hasBranch = visible.some((run) => formatTableCell(run.branch ?? run.ref, 32).length > 0);
  const hasCreatedAt = visible.some((run) => formatTableCell(run.createdAt, 28).length > 0);
  const hasUrl = visible.some((run) => formatTableCell(run.url ?? run.webUrl, 160).length > 0);
  const columns: CommandTableColumn[] = [
    { header: 'OUTCOME', value: resultCell, maxWidth: 24 },
    ...(!sharedName ? [{ header: 'NAME', value: (run: DataRecord) => run.name, maxWidth: 40 }] : []),
    ...(hasState ? [{ header: 'PHASE', value: stateValue, maxWidth: 20 }] : []),
    ...(hasBranch ? [{ header: 'BRANCH', value: (run: DataRecord) => run.branch ?? run.ref, maxWidth: 32 }] : []),
    ...(hasCreatedAt ? [{ header: 'CREATED', value: (run: DataRecord) => run.createdAt, maxWidth: 28 }] : []),
    ...(hasUrl ? [{ header: 'URL', value: (run: DataRecord) => run.url ?? run.webUrl, maxWidth: 160 }] : []),
    { header: 'RUN ID', value: (run) => run.id, maxWidth: 48 },
  ];
  const lines = [
    `${plural(runs.length, 'run')}${sharedName ? ` · ${sharedName}` : ''}`,
    ...formatCommandTable(visible, columns),
  ];
  if (records.length > visible.length) lines.push(`… ${records.length - visible.length} more runs`);
  return lines;
}

function deploymentRows(deployments: unknown[]): string[] {
  if (deployments.length === 0) return ['(no deployments returned)'];
  const parsed = deployments.map(record);
  if (parsed.some((deployment) => !deployment)) return deployments.map((value) => `• ${String(value)}`);
  const records = parsed.filter((deployment): deployment is DataRecord => Boolean(deployment)).slice(0, 12);
  const hasStatus = records.some((deployment) => deployment.status !== undefined && !isOutcomeOnlyStatus(deployment.status));
  const hasService = records.some((deployment) => stringValue(deployment.service));
  const hasCreatedAt = records.some((deployment) => stringValue(deployment.createdAt));
  const hasUrl = records.some((deployment) => stringValue(deployment.url));
  const columns: CommandTableColumn[] = [
    { header: 'RESULT', value: (deployment) => statusSymbol(deployment.status), maxWidth: 6 },
    ...(hasService ? [{ header: 'SERVICE', value: (deployment: DataRecord) => deployment.service, maxWidth: 40 }] : []),
    ...(hasStatus ? [{ header: 'STATUS', value: (deployment: DataRecord) => deployment.status, maxWidth: 20 }] : []),
    ...(hasCreatedAt ? [{ header: 'CREATED', value: (deployment: DataRecord) => deployment.createdAt, maxWidth: 28 }] : []),
    ...(hasUrl ? [{ header: 'URL', value: (deployment: DataRecord) => deployment.url, maxWidth: 120 }] : []),
    { header: 'DEPLOYMENT ID', value: (deployment) => deployment.id, maxWidth: 48 },
  ];
  const lines = formatCommandTable(records, columns);
  if (deployments.length > records.length) lines.push(`… ${deployments.length - records.length} more deployments`);
  return lines;
}

function logsPresentation(data: DataRecord): CommandPresentation {
  const source = stringValue(data.source) ?? 'service';
  const context = [
    stringValue(data.environment),
    source === 'release-command' ? stringValue(data.execution) ?? 'release command (all executions)' : stringValue(data.service),
    stringValue(data.provider),
  ].filter(Boolean).join(' · ');
  const sections: PresentationSection[] = [];
  let summary: string | undefined;

  if (source === 'service' || source === 'release-command') {
    const logs = arrayValue(data.logs);
    const count = numberValue(data.count) ?? logs.length;
    const deploymentStatus = stringValue(data.deploymentStatus);
    summary = [plural(count, 'log entry', 'log entries'), deploymentStatus ? `deployment ${deploymentStatus}` : undefined]
      .filter(Boolean).join(' · ');
    sections.push({ title: '📜  LOGS', lines: runtimeLogRows(logs) });
  } else if (source === 'build') {
    const lines = textLines(data.buildLogs);
    const returned = numberValue(data.returnedLines);
    const total = numberValue(data.lineCount);
    summary = [
      compactId(data.deploymentId) ? `deployment ${compactId(data.deploymentId)}` : undefined,
      returned !== undefined ? `${returned} returned` : undefined,
      total !== undefined ? `${total} total` : undefined,
      data.truncated === true ? 'tail truncated' : undefined,
    ].filter(Boolean).join(' · ');
    sections.push({ title: '🏗️  BUILD LOG', lines: lines.length > 0 ? lines.map((line) => `│ ${line}`) : ['(no build log returned)'] });
  } else if (source === 'deployments') {
    const deployments = arrayValue(data.deployments);
    summary = plural(deployments.length, 'deployment');
    sections.push({ title: '🚀  DEPLOYMENTS', lines: deploymentRows(deployments) });
  } else if (source === 'request') {
    const events = arrayValue(data.events);
    summary = [plural(events.length, 'request event'), 'App-reported delivery ' + (stringValue(data.appReportedDelivery) ?? 'unknown'),
      'Provider-confirmed delivery ' + (stringValue(data.delivery) ?? 'unknown')].join(' · ');
    const lines = events.slice(-25).flatMap(item => {
      const event = record(item);
      return event ? [[event.at, event.service, event.stage, 'attempt ' + event.attempt].join(' · ')] : [];
    });
    if (events.length > lines.length) lines.unshift('Showing the latest ' + lines.length + ' events.');
    sections.push({ title: 'REQUEST EVENTS', lines: lines.length ? lines : ['No events matched this reference in the searched logs.'] });
  } else if (source === 'stripe-webhooks') {
    const webhooks = arrayValue(data.webhooks);
    summary = [plural(webhooks.length, 'webhook'), stringValue(data.mode)].filter(Boolean).join(' · ');
    sections.push({ title: '🪝  WEBHOOKS', lines: formatCommandDataLines({ webhooks }) });
  }

  const details = genericLines(data, new Set([
    'source', 'provider', 'environment', 'service', 'deploymentStatus', 'deploymentId',
    'count', 'logs', 'execution', 'buildLogs', 'lineCount', 'returnedLines', 'truncated', 'deployments', 'webhooks', ...(source === 'request' ? ['events', 'appReportedDelivery', 'delivery'] : []),
  ]));
  if (details.length > 0) sections.push({ title: '📎  DETAILS', lines: details });
  return {
    tone: 'success',
    icon: '✅',
    title: 'LOGS',
    ...(context ? { context } : {}),
    ...(summary ? { summary } : {}),
    sections,
  };
}

function ciPresentation(data: DataRecord): CommandPresentation {
  const repository = record(data.repository);
  const repositoryName = stringValue(data.repository)
    ?? stringValue(repository?.scope)
    ?? stringValue(repository?.path);
  const phase = stringValue(data.phase);
  if (phase && data.attempt && data.runId) {
    const active = phase === 'queued' || phase === 'running';
    const succeeded = phase === 'succeeded';
    const failed = phase === 'failed';
    const rows = arrayValue(data.jobs).map(record).flatMap(job => job
      ? [[job.name, job.phase, job.step].filter(Boolean).join(' · ')] : []);
    if (data.additionalJobs) rows.push(String(data.additionalJobs) + ' more jobs');
    return {
      tone: succeeded ? 'success' : active ? 'info' : failed ? 'danger' : 'warning',
      icon: succeeded ? '✅' : active ? '⏳' : failed ? '❌' : '⚠️',
      title: 'CI · ' + phase.toUpperCase(),
      context: [data.project, repositoryName, data.definition, 'run ' + data.runId, 'attempt ' + data.attempt].filter(Boolean).join(' · '),
      summary: [data.ref, data.sha, data.nativeStatus].filter(Boolean).join(' · '),
      sections: [
        ...(rows.length ? [{ title: 'JOBS', lines: rows }] : []),
        ...(data.url ? [{ lines: [String(data.url)] }] : []),
        ...(data.suggestedCall ? [{ title: 'NEXT CHECK', lines: [JSON.stringify(data.suggestedCall)] }] : []),
      ],
    };
  }
  const sectionKeys = ['definitions', 'workflows', 'runs', 'jobs', 'logs', 'artifacts', 'diagnostics']
    .filter((key) => data[key] !== undefined);
  const partial = sectionKeys.some((key) => {
    const value = data[key];
    if (typeof record(value)?.error === 'string') return true;
    return key === 'logs' && arrayValue(value).some((entry) => typeof record(entry)?.error === 'string');
  });
  const sections = sectionKeys
    .filter((key) => data[key] !== undefined)
    .map((key) => ({
      title: `${key === 'logs' ? '📜' : key === 'diagnostics' ? '🩺' : '⚙️'}  ${key.replace(/([a-z])([A-Z])/g, '$1 $2').toUpperCase()}`,
      lines: key === 'logs'
        ? Array.isArray(data.logs)
          ? ciLogRows(data.logs)
          : formatCommandDataLines({ logs: data.logs })
        : key === 'runs' && Array.isArray(data.runs)
          ? ciRunRows(data.runs)
        : formatCommandDataLines({ [key]: data[key] }),
    }));
  const details = genericLines(data, new Set([
    'repository', 'codeProvider', 'ciProvider', 'definitions', 'workflows', 'runs', 'jobs',
    'logs', 'artifacts', 'diagnostics',
  ]));
  if (details.length > 0) sections.push({ title: '📎  DETAILS', lines: details });
  return {
    tone: partial ? 'warning' : 'success',
    icon: partial ? '⚠️' : '✅',
    title: partial ? 'CI STATUS PARTIAL' : 'CI STATUS',
    context: [
      repositoryName,
      stringValue(data.codeProvider),
      stringValue(data.ciProvider),
    ].filter(Boolean).join(' · '),
    sections,
  };
}

function listOfStrings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

function coverageIssueRows(details: unknown[]): string[] | undefined {
  const issues = details.map(record);
  if (!issues.every((issue) => (
    issue
    && typeof issue.key === 'string'
    && typeof issue.reason === 'string'
  ))) {
    return undefined;
  }

  return issues.flatMap((issue) => {
    const key = stringValue(issue!.key)!;
    const environment = stringValue(issue!.environment);
    const reason = stringValue(issue!.reason)!.replace(/_/g, ' ');
    const declaredIn = listOfStrings(issue!.declaredIn);
    const requiredIn = listOfStrings(issue!.requiredEnvironments);
    const scope = environment ? ` → ${environment}` : '';
    const context = [
      reason,
      declaredIn.length > 0 ? `declared in ${declaredIn.join(', ')}` : undefined,
      requiredIn.length > 0 ? `required in ${requiredIn.join(', ')}` : undefined,
    ].filter(Boolean).join(' · ');
    return [
      `• ${key}${scope}`,
      ...(context ? [`  ${context}`] : []),
    ];
  });
}

function validationIssueRows(details: unknown[]): string[] | undefined {
  const coverage = coverageIssueRows(details);
  if (coverage) return coverage;

  const issues = details.map(record);
  if (!issues.every((issue) => issue && typeof issue.message === 'string')) {
    return undefined;
  }
  return issues.map((issue) => {
    const path = Array.isArray(issue!.path)
      ? issue!.path.filter((entry): entry is string | number => (
        typeof entry === 'string' || typeof entry === 'number'
      )).join('.')
      : stringValue(issue!.path);
    return `• ${path ? `${path} · ` : ''}${issue!.message}`;
  });
}

function errorPresentation(commandId: string, envelope: CommandEnvelope): CommandPresentation {
  const code = envelope.error?.code ?? 'UNKNOWN';
  const command = commandLabel(commandId);
  const details = envelope.error?.details;
  const validationRows = Array.isArray(details) ? validationIssueRows(details) : undefined;
  const releaseDetails = commandId === 'hv_deploy' ? record(details) : undefined;
  const releaseResults = Array.isArray(releaseDetails?.results)
    ? releaseDetails.results.map(record) : undefined;
  const releaseLines = releaseResults?.every(result => result && typeof result.service === 'string')
    ? [
        ...genericLines(releaseDetails!, new Set(['results'])),
        ...releaseResults.flatMap(result => [
          '',
          `${result!.service} · ${result!.status ?? 'unknown'}`,
          ...formatCommandDataLines(Object.fromEntries(
            Object.entries(result!).filter(([key]) => key !== 'service' && key !== 'status')
          )),
        ]),
      ]
    : undefined;
  const detailLines = validationRows ?? releaseLines
    ?? (details !== undefined ? formatCommandDataLines(details) : []);
  const isConfirmation = code === 'CONFIRM_REQUIRED';
  const isBlocked = code === 'MISSING_CONNECTION';
  const title = isConfirmation
    ? 'CONFIRMATION REQUIRED'
    : isBlocked
      ? `${command ? `${command} ` : ''}BLOCKED`
      : code === 'VALIDATION'
        ? `${command ? `${command} ` : ''}REJECTED`
        : `${command ? `${command} ` : ''}ERROR`;

  return {
    tone: isConfirmation || isBlocked ? 'warning' : 'danger',
    icon: isConfirmation ? '🔐' : isBlocked ? '🚧' : '❌',
    title,
    summary: `${code} · ${envelope.error?.message ?? 'Unknown error'}`,
    sections: detailLines.length > 0
      ? [{
          title: validationRows
            ? `🔎  ${details && Array.isArray(details) ? details.length : 0} ISSUES`
            : '🔎  DETAILS',
          lines: detailLines,
        }]
      : [],
  };
}

function specPresentation(data: DataRecord): CommandPresentation {
  const project = record(data.project);
  const initialized = data.initialized !== false;
  const details = genericLines(data, new Set(['initialized', 'project', 'revision']));
  return {
    tone: initialized ? 'success' : 'info',
    icon: initialized ? '✅' : '🌱',
    title: initialized ? 'SPEC READY' : 'PROJECT SETUP',
    context: [
      stringValue(project?.name) ?? stringValue(project?.id),
      numberValue(data.revision) !== undefined ? `revision ${data.revision}` : undefined,
    ].filter(Boolean).join(' · '),
    summary: data.changed ? 'Desired state saved.' : initialized ? 'Desired state loaded.' : 'No desired state has been defined yet.',
    sections: details.length > 0 ? [{ title: '📎  DETAILS', lines: details }] : [],
  };
}

function backupFilePresentation(data: DataRecord): CommandPresentation {
  const { files, dates, nextOffset, ...details } = data;
  const view = commandPresentation('hv_backup_file', details);
  if (Array.isArray(dates)) {
    const lines = dates.map(row => `${row.date}  ·  ${row.objectCount} files  ·  ${row.totalBytes} bytes`);
    view.sections.push({ title: 'BACKUP DATES (UTC)', lines: lines.length ? lines : ['No completed dates are available.'] });
  }
  if (Array.isArray(files)) {
    // Quoting preserves spaces and escapes control characters in object names.
    const lines = files.map(file => `${JSON.stringify(file.objectKey)}  ·  ${file.bytes} bytes`);
    if (typeof nextOffset === 'number') lines.push(`To see more files, continue at offset ${nextOffset}.`);
    view.sections.push({ title: 'FILES', lines: lines.length ? lines : ['No files at this position.'] });
  }
  return view;
}

function rollbackPresentation(data: DataRecord): CommandPresentation {
  const presentation = commandPresentation('hv_rollback', data);
  if (data.mode !== 'preview') return presentation;
  const blocked = statusWord(data) === 'blocked';
  return { ...presentation, tone: 'warning', icon: blocked ? '🚧' : '🔎',
    title: blocked ? 'ROLLBACK PREVIEW BLOCKED' : 'ROLLBACK PREVIEW',
    summary: 'Read-only evidence inspection. No workflow dispatched; restoration remains unverified.' };
}

function inspectionPresentation(data: DataRecord): CommandPresentation {
  const presentation = commandPresentation('hv_inspect', data);
  const databases = arrayValue(record(data.observed)?.databases);
  const lines: string[] = [];
  if (data.databaseAliasCoverage === 'unknown') lines.push('Declared database alias coverage: unknown; desired state was unavailable.');
  const comparisonLabel = (value: unknown): string => {
    const comparison = record(value);
    if (comparison?.result === 'match' || comparison?.result === 'mismatch') return comparison.result;
    const reason = stringValue(comparison?.reason);
    return reason && ['missing', 'malformed', 'unresolved_reference', 'read_failed', 'scope_unverified', 'unsupported_url_options'].includes(reason)
      ? `unknown (${reason})` : 'unknown';
  };
  for (const database of databases.slice(0, 25)) {
    const item = record(database);
    const alignment = record(item?.credentialAlignment);
    if (!alignment) continue;
    lines.push(`${stringValue(item?.name) ?? stringValue(item?.externalId) ?? 'Database'}: configured-variable-values; authentication unverified`);
    lines.push('  Raw references, deployed configuration, and application operation: unchecked.');
    const comparisons = arrayValue(record(alignment.issuer)?.comparisons);
    for (const value of comparisons.slice(0, 25)) {
      const comparison = record(value);
      lines.push(`  ${stringValue(comparison?.source) ?? 'Source'} vs ${stringValue(comparison?.against) ?? 'issuer'}: ${comparisonLabel(comparison?.comparison)}`);
    }
    const consumers = arrayValue(alignment.consumers);
    for (const value of consumers.slice(0, 25)) {
      const consumer = record(value);
      lines.push(`  ${stringValue(consumer?.name) ?? 'Consumer'} ${stringValue(consumer?.source) ?? 'source'} vs issuer ${stringValue(consumer?.issuerSource) ?? 'source'}: credentials ${comparisonLabel(consumer?.credentialComparison)}; target ${comparisonLabel(consumer?.target)}`);
    }
    if (comparisons.length > 25 || consumers.length > 25) lines.push('  Additional comparisons are available in the structured result.');
  }
  if (lines.length > 0) {
    if (databases.length > 25) lines.push('Additional database comparisons are available in the structured result.');
    presentation.sections.push({ title: 'DATABASE CONFIGURATION COMPARISONS', lines });
  }
  return presentation;
}

const PRESENTERS: Record<string, (data: DataRecord, envelope: CommandEnvelope) => CommandPresentation> = {
  hv_runs: runsPresentation,
  hv_launch: launchPresentation,
  hv_inspect: inspectionPresentation,
  hv_rollback: rollbackPresentation,
  hv_backup_file: backupFilePresentation,
  hv_spec: specPresentation,
  hv_plan: planPresentation,
  hv_apply: applyPresentation,
  hv_status: statusPresentation,
  hv_health: healthPresentation,
  hv_ci_status: ciPresentation,
  hv_logs: logsPresentation,
};

function formatWarningForDisplay(warning: string): string {
  return warning
    .replace(/^Infrastructure is planned by OpenTofu\.\s*/, '')
    .replace(/^DNS changes use the saved OpenTofu (plans?)\./, 'DNS changes use the saved $1.');
}

/** Names the cloud account a plan or apply changes, so it is visible in the harness before approval. */
function cloudTargetLine(value: unknown, name?: string): string | undefined {
  const target = record(value);
  const named = (label: string, id: unknown, extra?: unknown) => stringValue(id)
    && [`Target: ${label} ${name ? `${name} (${stringValue(id)})` : stringValue(id)}`, stringValue(extra)].filter(Boolean).join(' · ');
  switch (target?.provider) {
    case 'gcp': return named('Google Cloud project', target.projectId) || undefined;
    case 'aws': return named('AWS account', target.accountId, target.region) || undefined;
    case 'azure': return named('Azure subscription', target.subscriptionId,
      stringValue(target.resourceGroup) && `resource group ${stringValue(target.resourceGroup)}`) || undefined;
    default: return undefined;
  }
}

/** The login on this machine is the person reviewing; Hypervibe's deployment access makes the change. */
function cloudLoginLine(value: unknown, provider: unknown): string | undefined {
  const login = record(value);
  const cloud = provider === 'gcp' ? 'Google Cloud' : provider === 'aws' ? 'AWS' : provider === 'azure' ? 'Azure' : 'cloud';
  const account = stringValue(login?.account);
  switch (login?.status) {
    case 'signed_in': return login.reachesTarget === true ? `Signed in: ${stringValue(login.user)}`
      : `Signed in: ${stringValue(login.user)}. ⚠️ This login cannot open the target; Hypervibe's deployment access makes the change.`;
    case 'not_signed_in': return account
      ? `Signed in: not signed in (project account: ${account})`
      : `Signed in: no usable ${cloud} login on this machine`;
    case 'unknown': {
      const reason = stringValue(login.reason);
      if (account) return reason ? `Signed in: ${account} (could not be checked: ${reason})` : `Signed in: ${account} (could not be checked)`;
      return `Signed in: could not be checked. ${reason ?? ''}`.trimEnd();
    }
    default: return undefined;
  }
}

function renderPresentation(presentation: CommandPresentation, envelope: CommandEnvelope): string {
  const lines = [formatHypervibeHeader(presentation.icon, presentation.title)];
  if (presentation.context) lines.push(presentation.context);
  const review = record(envelope.data) ?? record(envelope.error?.details);
  const login = record(review?.cloudLogin);
  const target = cloudTargetLine(review?.cloudTarget, stringValue(login?.targetName));
  if (target) lines.push(target);
  const signedIn = target && cloudLoginLine(login, record(review?.cloudTarget)?.provider);
  if (signedIn) lines.push(signedIn);
  if (presentation.summary) lines.push('', presentation.summary);
  const reviewUrl = stringValue(review?.reviewUrl);
  const reviewError = stringValue(review?.reviewError);
  const reportPath = stringValue(review?.htmlPath) ?? stringValue(record(review?.grants)?.htmlPath);
  if (reviewUrl) lines.push('', stringValue(review?.reviewStatus) ?? 'Open review', reviewUrl);
  else if (reviewError) lines.push('', 'Review page unavailable', reviewError);
  else if (reportPath) lines.push('', 'Open the plan in a browser', clickableReportLink(reportPath));

  for (const section of presentation.sections) {
    if (section.lines.length === 0) continue;
    lines.push('', section.title ?? '', '─'.repeat(48), ...section.lines);
  }

  const displayEnvelope = envelope.warnings?.length
    ? { ...envelope, warnings: envelope.warnings.map(formatWarningForDisplay).filter(Boolean) }
    : envelope;
  lines.push(...formatCommandGuidanceLines(displayEnvelope));
  return lines.join('\n');
}

/**
 * Human rendering shared by MCP text content and the CLI. The JSON/MCP
 * structured envelope is deliberately not modified.
 */
export function formatCommandResult(commandId: string, envelope: CommandEnvelope): string {
  const original = envelope;
  const dataWithReview = record(envelope.data) ?? record(envelope.error?.details);
  if (dataWithReview?.reviewUrl || dataWithReview?.reviewError) {
    // The structured API retains the export path. Human output links to the same review once (or explains why it could not open).
    const { reviewUrl: _url, reviewStatus: _status, reviewError: _error, htmlPath: _path, ...publicFields } = dataWithReview;
    const grants = record(publicFields.grants);
    if (grants?.htmlPath) {
      const { htmlPath: _nestedPath, ...rest } = grants;
      publicFields.grants = rest;
    }
    envelope = envelope.ok ? { ...envelope, data: publicFields } : { ...envelope, error: { ...envelope.error!, details: publicFields } };
  }
  // The target has its own line above the summary; keep it out of the generic detail rows.
  const shown = record(envelope.data);
  if (envelope.ok && shown?.cloudTarget) {
    const { cloudTarget: _target, cloudLogin: _login, ...rest } = shown;
    envelope = { ...envelope, data: rest };
  }
  if (!envelope.ok) {
    const text = renderPresentation(errorPresentation(commandId, envelope), original);
    return envelope.error?.build ? `${text}\nHypervibe ${envelope.error.build.version}` : text;
  }
  const data = record(envelope.data);
  const presenter = PRESENTERS[commandId];
  return renderPresentation(
    data && presenter ? presenter(data, envelope) : commandPresentation(commandId, envelope.data),
    original
  );
}
