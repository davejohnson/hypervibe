import { redactSensitiveString } from '../../utils/redact-sensitive-string.js';
import { requiresActionConfirmation, type PlanActionType } from './plan.types.js';
import { githubFileReviewComments } from '../services/github-file-review.js';
import { reportField } from './plan-report-fields.js';
import { parse as parseDomain } from 'tldts';
import { dnsHostnameSchema } from '../spec/dns.schema.js';

export const transferAccessCheckScope = 'Google Cloud transfer access check';
export const transferFileAccessCheckScope = 'Google Cloud export file access check';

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
  repositoryFiles?: Array<{ path: string; comments: string[] }>;
}

export type ReportCloudTarget =
  | { provider: 'gcp'; projectId: string }
  | { provider: 'aws'; accountId: string; region?: string; partition?: string }
  | { provider: 'azure'; subscriptionId: string; resourceGroup?: string; tenantId?: string };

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
  hostingProvider?: 'cloudrun' | 'aws' | 'azure' | 'railway';
  siteHostname?: string;
  scope: string;
  setupPurpose?: 'google-project-rename' | 'railway-transfer' | 'railway-transfer-isolation' | 'railway-bucket-copy';
  bucketCopy?: { storageName: string; sourceBucket: string; targetBucket: string; copyAccount: string };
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

function display(value: string): string {
  return redactSensitiveString(value)
    .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
    .replace(/(https?:\/\/[^\s?#]+)\?[^\s]*/gi, '$1?[redacted]');
}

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

export function isReportRepositoryPath(value: string): boolean {
  return value.length <= 512 && !/[^A-Za-z0-9._/-]/.test(value)
    && value.split('/').every(part => part && part !== '.' && part !== '..');
}

// Older plan records embed unrestricted shell commands in these descriptions.
// The review can explain their effect without copying command arguments to disk.
function reviewMessage(value: string): string {
  if (value.startsWith('migrations.mode="releaseCommand" is set but no web service exists')) {
    return 'The migration release command has no web service to run it. Configure a service to run the migration.';
  }
  if (value.startsWith('migrations.mode="releaseCommand" is set to ')) {
    return 'A web service has an explicit release command. Check that it runs the configured migration.';
  }
  if (value.startsWith('Project runtime changes from ')) return 'Update the project runtime configuration.';
  if (value.startsWith('Open or update a pull request in ')) {
    return display(value.replace(/( to review the managed repository files) \([\s\S]*$/, '$1.'));
  }
  // These native reasons append the original field list. A historical or provider field
  // name can itself contain private text. Keep independent observations, such as a failed deployment.
  if (value.startsWith('Redis configuration drift on ')) return 'The running cache settings differ from the requested settings.';
  if (value.startsWith('A prior Redis reconciliation is unverified and configuration still differs on ')) {
    return 'The previous cache update is unverified and the running settings still differ.';
  }
  if (/^(?:Queue|TestFlight group) "[^"\r\n]+" config drifted \(/.test(value)) return 'Configuration differs.';
  return display(value.replace(/(^|; )Configuration drift on [\s\S]*$/, '$1Service configuration differs.'));
}

export function reviewActionReason(id: unknown, value: string): string {
  return id === 'release-command:migrations'
    ? 'Run the configured release command before switching services to the new code.' : reviewMessage(value);
}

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
  // The public command omits execution metadata. Its canonical action ID still identifies a workflow PR.
  const publication = action.type === 'update' && resource.kind === 'repo' && resource.provider === 'github'
    && (metadata?.operation === 'githubInfrastructurePullRequest'
      || (metadata?.operation === undefined && action.id === 'repo:github-infrastructure-pr'));
  const repositoryFiles: NonNullable<PlanReportAction['repositoryFiles']> = [];
  const fields: string[] = [];
  const fieldChanges = new Set<string>();
  const unexplained = new Set<string>();
  const explained = new Set<string>();
  for (const value of Array.isArray(action.diff) ? action.diff : []) {
    const entry = record(value);
    if (!entry || typeof entry.field !== 'string') {
      unexplained.add('Other settings');
      continue;
    }
    if (publication && entry.field.startsWith('file:')) {
      const candidate = entry.field.slice(5);
      const path = isReportRepositoryPath(candidate) ? display(candidate) : 'Unrecognized file path';
      repositoryFiles.push({ path, comments: githubFileReviewComments(entry) });
      fields.push('file:' + path);
    } else {
      const change = reportField(resource.kind, entry);
      if (change) {
        fields.push(display(entry.field));
        fieldChanges.add(change.description);
        if (change.alsoDescribes) explained.add(change.alsoDescribes);
      } else unexplained.add(entry.field);
    }
  }
  for (const field of explained) {
    if (unexplained.delete(field)) fields.push(display(field));
  }
  if (unexplained.size) {
    // Historical setup reviews replay the field list. Preserve the gap without saving a private map key.
    fields.push('Other settings');
    fieldChanges.add(fieldChanges.size || repositoryFiles.length
      ? 'Other settings also change. This plan does not describe them individually.'
      : 'This plan does not describe the changed settings individually.');
  }
  const flags = { type: action.type as PlanActionType, billable: action.billable === true,
    dataBearing: action.dataBearing === true, requiresConfirm: action.requiresConfirm === true };
  const requiresConfirm = confirmIds === 'all' || (confirmIds?.has(action.id) ?? requiresActionConfirmation(flags));
  return {
    id: display(action.id), type: action.type as PlanActionType,
    kind: display(resource.kind), name: display(resource.name), provider: display(resource.provider),
    fields, dependsOn: strings(action.dependsOn), addresses: strings(segment?.addresses),
    ...(repositoryFiles.length > 0 && { repositoryFiles }),
    ...(fieldChanges.size > 0 && action.type !== 'noop' && { fieldChanges: [...fieldChanges] }),
    ...(githubSecretTarget && { githubSecretTarget }),
    billable: flags.billable, dataBearing: flags.dataBearing, requiresConfirm, verified: action.verified === true,
    ...(typeof action.reason === 'string' ? { reason: reviewActionReason(action.id, action.reason) } : {}),
  };
}

export function reportBucketCopy(value: unknown): PlanReport['bucketCopy'] {
  const item = record(value);
  const safeName = (field: unknown): field is string => typeof field === 'string' && /^[A-Za-z0-9][A-Za-z0-9._@-]{0,253}$/.test(field);
  if (!item || !safeName(item.storageName) || !safeName(item.sourceBucket) || !safeName(item.targetBucket) || !safeName(item.copyAccount)) return;
  return { storageName: item.storageName, sourceBucket: item.sourceBucket, targetBucket: item.targetBucket, copyAccount: item.copyAccount };
}

export function makePlanReport(input: Omit<PlanReport, 'actions' | 'blocked' | 'warnings'> & {
  actions: unknown; blocked?: unknown; warnings?: unknown;
  confirmActions?: readonly string[] | 'all';
}): PlanReport {
  const bucketCopy = input.setupPurpose === 'railway-bucket-copy' ? reportBucketCopy(input.bucketCopy) : undefined;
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
    ...((input.setupPurpose === 'google-project-rename' || input.setupPurpose === 'railway-transfer' || input.setupPurpose === 'railway-transfer-isolation' || input.setupPurpose === 'railway-bucket-copy')
      ? { setupPurpose: input.setupPurpose } : {}),
    ...(bucketCopy && { bucketCopy }),
    ...(input.bootstrapConnection && { bootstrapConnection: { scope: display(input.bootstrapConnection.scope), deploymentAccount: display(input.bootstrapConnection.deploymentAccount) } }),
    ...(Array.isArray(input.bootstrapCapabilityAccess) && { bootstrapCapabilityAccess: strings(input.bootstrapCapabilityAccess) }),
    ...(Array.isArray(input.runtimeObservationAccess) && { runtimeObservationAccess: strings(input.runtimeObservationAccess) }),
    ...(Array.isArray(input.ciReleaseAccess) && { ciReleaseAccess: strings(input.ciReleaseAccess) }),
    actions, blocked: [...blocked], warnings,
  };
}

const reviewTitles: Record<string, string> = {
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
