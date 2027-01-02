import { requiresActionConfirmation, type PlanActionType } from './plan.types.js';
import type { PlanNotice } from './plan-notices.js';
import {
  collectActionDiff,
  displayReportString,
  isGitHubPublicationAction,
  isValidReportRepositoryPath,
  reviewActionReason,
  reviewMessage,
  type ActionReviewFacts,
} from './plan-review-facts.js';
export { reviewActionReason } from './plan-review-facts.js';
import { parse as parseDomain } from 'tldts';
import { dnsHostnameSchema } from '../spec/dns.schema.js';

/** Display facts from the matching Google setup configuration. Never part of the saved approval. */
export type SetupAccess =
  | { kind: 'operator'; account: string; role: 'roles/iam.serviceAccountTokenCreator'; target: string }
  | { kind: 'account'; account: string; service: string; environment: string }
  | { kind: 'browser'; account: string; role: 'roles/iap.httpsResourceAccessor'; target: string; region: string }
  | { kind: 'desktop'; account: string; target: string; region: string }
  | { kind: 'probe'; account: string; role: 'roles/iap.httpsResourceAccessor'; target: string; region: string; path: string }
  | { kind: 'project'; account: string; role: string; condition?: string }
  | { kind: 'service'; account: string; role: string; target: string };

export interface PlanReportAction {
  id: string;
  type: PlanActionType;
  kind: string;
  name: string;
  provider: string;
  fields: string[];
  fieldChanges?: string[];
  githubSecretTarget?: string;
  dependsOn: string[];
  billable: boolean;
  dataBearing: boolean;
  requiresConfirm: boolean;
  verified: boolean;
  reason?: string;
  addresses: string[];
  setupAccess?: SetupAccess;
  /** Display-only structured review facts. Never persisted or part of the saved approval. */
  reviewFacts?: ActionReviewFacts;
  repositoryFiles?: Array<{ path: string; comments: string[] }>;
}

export type ReportCloudTarget =
  | { provider: 'gcp'; projectId: string }
  | { provider: 'aws'; accountId: string; region?: string; partition?: string }
  | { provider: 'azure'; subscriptionId: string; resourceGroup?: string; tenantId?: string };

/** Display-only cloud account login for this review. Never persisted or part of the saved approval. */
export type ReportCloudAccount =
  | { status: 'signed_in'; user: string; reachesTarget?: boolean; targetName?: string }
  | { status: 'not_signed_in'; account?: string }
  | { status: 'unknown'; reason?: string; account?: string };

/** The address identifies a browser permission, but never proves who receives it. */
export function browserPermissionKey(action: PlanReportAction): string | undefined {
  const [address] = action.addresses;
  if (action.provider !== 'gcp' || action.kind !== 'project' || action.addresses.length !== 1 ||
      !address || action.id !== 'project-setup:' + address) return;
  return /^google_iap_web_cloud_run_service_iam_member\.(iap_[a-f0-9]{24})$/.exec(address)?.[1];
}

export function clientPermission(action: PlanReportAction) {
  const [address] = action.addresses;
  if (action.provider !== 'gcp' || action.kind !== 'project' || action.addresses.length !== 1 ||
      !address || action.id !== 'project-setup:' + address) return;
  const match = /^(google_iap_settings|google_iap_web_cloud_run_service_iam_member)\.(iap_clients_[a-f0-9]{24})$/.exec(address);
  if (match) return { key: match[2], kind: match[1] === 'google_iap_settings' ? 'desktop' as const : 'probe' as const };
}

/**
 * A saved report page names its plan so a friendly-named copy can be matched to the
 * native report. New pages carry it in the head; pages saved before 2026-11-24 showed it as a field.
 */
export const planIdMeta = (planId: string) => `<meta name="hypervibe-plan-id" content="${planId.replace(/[^A-Za-z0-9_-]/g, '')}">`;
export function planIdInSavedReport(html: string): string | undefined {
  return (/<meta name="hypervibe-plan-id" content="([a-z0-9-]{36,42})">/i.exec(html) ?? /<dt>Plan ID<\/dt>\s*<dd>([a-z0-9-]{36,42})<\/dd>/i.exec(html))?.[1];
}

export interface PlanReport {
  planId: string;
  project: string;
  environment?: string;
  hostingProvider?: 'cloudrun' | 'aws' | 'azure';
  siteHostname?: string;
  scope: string;
  setupPurpose?: 'google-project-rename';
  bootstrapConnection?: { scope: string; deploymentAccount: string };
  bootstrapCapabilityAccess?: string[];
  ciReleaseAccess?: string[];
  runtimeObservationAccess?: string[];
  target?: string;
  cloudTarget?: ReportCloudTarget;
  billingAccount?: string;
  createdAt?: string;
  /** The complete setup preview receives one approval, independently of action IDs. */
  approval?: 'whole-plan';
  actions: PlanReportAction[];
  blocked: string[];
  warnings: string[];
  /** Display-only structured review notices. Never persisted or part of the saved approval. */
  reviewNotices?: readonly PlanNotice[];
  /** Display-only cloud account login for this review. Never persisted or part of the saved approval. */
  cloudAccount?: ReportCloudAccount;
}

const actionTypes = new Set<unknown>(['create', 'update', 'replace', 'destroy', 'noop']);

/** Link only an exact public hostname. Saved specs may predate hostname validation. */
export function reportSiteHostname(value: unknown): string | undefined {
  const hostname = dnsHostnameSchema.safeParse(value).data;
  if (!hostname) return;
  const parsed = parseDomain(hostname);
  if (parsed.isIcann && parsed.domain && !hostname.endsWith('.arpa')) return hostname;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

const display = displayReportString;

// Keep only identifiers used for display and navigation. Native connection objects may carry credentials.
export function displayCloudTarget(target: ReportCloudTarget): ReportCloudTarget {
  switch (target.provider) {
    case 'gcp': return { provider: 'gcp', projectId: display(target.projectId) };
    case 'aws': return { provider: 'aws', accountId: display(target.accountId),
      ...(target.region && { region: display(target.region) }), ...(target.partition && { partition: display(target.partition) }) };
    case 'azure': return { provider: 'azure', subscriptionId: display(target.subscriptionId),
      ...(target.resourceGroup && { resourceGroup: display(target.resourceGroup) }), ...(target.tenantId && { tenantId: display(target.tenantId) }) };
  }
}

function strings(value: unknown, format = display): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string').map(format) : [];
}

export const isReportRepositoryPath = isValidReportRepositoryPath;

function githubSecretLocation(type: unknown, metadata: Record<string, unknown> | undefined): string | undefined {
  const sync = metadata?.operation === 'githubDelegatedSecretSync' && (type === 'update' || type === 'noop');
  const remove = metadata?.operation === 'githubDelegatedSecretDestroy' && type === 'destroy';
  if (!metadata || (!sync && !remove)) return;
  if (metadata.targetScope === 'repository') return 'this GitHub repository';
  if (metadata.targetScope === 'environment') {
    const name = metadata.targetEnvironment;
    return typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name) && display(name) === name
      ? 'the GitHub environment “' + name + '”' : 'a GitHub environment';
  }
}

export function actionForReport(value: unknown, confirmIds?: ReadonlySet<string> | 'all'): PlanReportAction | undefined {
  const action = record(value);
  const resource = record(action?.resource);
  if (!action || !actionTypes.has(action.type) || typeof action.id !== 'string'
    || typeof resource?.kind !== 'string' || typeof resource.name !== 'string' || typeof resource.provider !== 'string') return;
  const metadata = record(action.metadata);
  const segment = record(metadata?.engineSegment);
  const githubSecretTarget = resource.kind === 'secret' && resource.provider === 'github'
    ? githubSecretLocation(action.type, metadata) : undefined;
  const publication = isGitHubPublicationAction(
    action.type,
    { kind: resource.kind, provider: resource.provider },
    action.id,
    metadata,
  );
  const collected = collectActionDiff({ diff: action.diff, resourceKind: resource.kind, publication });
  const repositoryFiles = collected.repositoryFiles.map(({ path, comments }) => ({ path, comments: [...comments] }));
  const fields = collected.fields;
  const fieldChanges = collected.fieldChanges.map(change => change.description);
  const flags = { type: action.type as PlanActionType, billable: action.billable === true,
    dataBearing: action.dataBearing === true, requiresConfirm: action.requiresConfirm === true };
  const requiresConfirm = confirmIds === 'all' || (confirmIds?.has(action.id) ?? requiresActionConfirmation(flags));
  return {
    id: display(action.id), type: action.type as PlanActionType,
    kind: display(resource.kind), name: display(resource.name), provider: display(resource.provider),
    fields, dependsOn: strings(action.dependsOn), addresses: strings(segment?.addresses),
    ...(repositoryFiles.length > 0 && { repositoryFiles }),
    ...(fieldChanges.length > 0 && action.type !== 'noop' && { fieldChanges }),
    ...(githubSecretTarget && { githubSecretTarget }),
    billable: flags.billable, dataBearing: flags.dataBearing, requiresConfirm, verified: action.verified === true,
    ...(typeof action.reason === 'string' ? { reason: reviewActionReason(action.id, action.reason) } : {}),
  };
}

export function makePlanReport(input: Omit<PlanReport, 'actions' | 'blocked' | 'warnings'> & {
  actions: unknown; blocked?: unknown; warnings?: unknown;
  confirmActions?: readonly string[] | 'all';
}): PlanReport {
  const siteHostname = reportSiteHostname(input.siteHostname);
  const warnings = strings(input.warnings, reviewMessage);
  const blocked = new Set(strings(input.blocked, reviewMessage));
  const actions: PlanReportAction[] = [];
  const source = Array.isArray(input.actions) ? input.actions : [];
  const confirmActions = input.approval === 'whole-plan' ? [] : input.confirmActions;
  const confirmIds = confirmActions === 'all' ? 'all' : confirmActions && new Set(confirmActions);
  for (const value of source) {
    const action = actionForReport(value, confirmIds);
    if (action) {
      actions.push(action);
      const blocker = record(record(value)?.metadata)?.blockedReason;
      if (typeof blocker === 'string' && blocker) blocked.add(`${action.name}: ${reviewMessage(blocker)}`);
    }
  }
  if (!Array.isArray(input.actions) || actions.length !== source.length) {
    warnings.push('The saved plan contains action data that this version cannot display. Review the original plan before applying.');
  }
  return {
    planId: input.planId, project: display(input.project), scope: display(input.scope),
    ...(input.environment ? { environment: display(input.environment) } : {}),
    ...(siteHostname && { siteHostname }),
    ...(input.hostingProvider && { hostingProvider: input.hostingProvider }),
    ...(input.target ? { target: display(input.target) } : {}),
    ...(input.cloudTarget ? { cloudTarget: displayCloudTarget(input.cloudTarget) } : {}),
    ...(input.billingAccount ? { billingAccount: display(input.billingAccount) } : {}),
    ...(input.createdAt ? { createdAt: input.createdAt } : {}),
    ...(input.approval ? { approval: input.approval } : {}),
    ...(input.setupPurpose === 'google-project-rename' ? { setupPurpose: input.setupPurpose } : {}),
    ...(input.bootstrapConnection && { bootstrapConnection: { scope: display(input.bootstrapConnection.scope), deploymentAccount: display(input.bootstrapConnection.deploymentAccount) } }),
    ...(Array.isArray(input.bootstrapCapabilityAccess) && { bootstrapCapabilityAccess: strings(input.bootstrapCapabilityAccess) }),
    ...(Array.isArray(input.runtimeObservationAccess) && { runtimeObservationAccess: strings(input.runtimeObservationAccess) }),
    ...(Array.isArray(input.ciReleaseAccess) && { ciReleaseAccess: strings(input.ciReleaseAccess) }),
    actions, blocked: [...blocked], warnings,
  };
}

const reviewTitles: Record<string, string> = {
  'database-import': 'Import a PostgreSQL backup',
  full: 'Deployment plan', 'infrastructure-engine': 'Deployment plan',
  'managed-ci-bindings': 'Hosting setup, first step', 'hosting-bindings': 'Hosting setup, first step',
  'managed-ci-publication': 'Automatic deploy setup', 'managed-ci-credentials': 'Automatic deploy access',
  secrets: 'Secret updates', credentials: 'Access key updates', 'dns-engine': 'Domain setup',
  'database-bindings': 'Database connection', 'database-credential-aliases': 'Database connection',
  repository: 'Repository setup',
};
/** The heading of a saved plan's review page. Internal scope names are identifiers, not words for the reader. */
export function planReviewTitle(scope: string): string {
  if (Object.hasOwn(reviewTitles, scope)) return reviewTitles[scope]!;
  if (!/^[a-z]+(?:-[a-z]+)*$/.test(scope)) return scope;
  const words = scope.replace(/-/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}
