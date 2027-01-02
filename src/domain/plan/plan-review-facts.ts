import { redactSensitiveString } from '../../utils/redact-sensitive-string.js';
import {
  hasLegacyEngineOperationClause,
  parseLegacyEngineOperations,
  structuredEngineOperations,
  type EnginePlannedOperation,
} from './engine-operations.js';
import {
  legacyGitHubFileReview,
  reviewGitHubFileDetails,
  type GitHubFileReview,
} from '../services/github-file-review.js';
import {
  parseActionNameFacts,
  parseLegacyDatabaseAliasRepair,
  parseLegacyDatabaseHostAccess,
  parseLegacyDelegatedSecretInput,
  parseLegacyGeneratedSessionSecret,
  parseLegacyMonitoringFacts,
  parseLegacyProjectRename,
  parseLegacyQueueBackend,
  parseLegacyReasonSummary,
  parseLegacyRollbackRestart,
  parseLegacySecretGrant,
} from './legacy-review-parsers.js';
import {
  otherFieldChange,
  parseLegacyFieldChange,
  reportField,
  type ReviewedFieldChange,
} from './plan-report-fields.js';
import type { PlanNotice } from './plan-notices.js';
import type { PlanActionType } from './plan.types.js';
import type { PlanReport, PlanReportAction, ReportCloudAccount, SetupAccess } from './plan-report.js';

export type ReviewedRepositoryFile = GitHubFileReview & { path: string };

export type SecretStoreLabel = 'Secret Manager' | 'Parameter Store' | 'Key Vault';

export type MonitoringAccessFact =
  | { readonly kind: 'viewer-grant'; readonly account: string }
  | { readonly kind: 'note'; readonly text: string };

export interface MonitoringOperationFact {
  readonly verb: 'create' | 'update' | 'destroy' | 'replace';
  readonly name: string;
}

export interface MonitoringReviewFacts {
  readonly summary: readonly string[];
  readonly setup: readonly string[];
  readonly access: readonly MonitoringAccessFact[];
  readonly incidentEmails: readonly string[];
  readonly httpErrors: readonly string[];
  readonly workerMemory: readonly string[];
  readonly resources: readonly string[];
  readonly cost: readonly string[];
  readonly operations: readonly MonitoringOperationFact[];
  readonly administratorApply?: boolean;
  readonly explainsCost?: boolean;
}

export interface DatabaseHostAccessGrantFact {
  readonly action: 'grant' | 'remove';
  readonly role: string;
  readonly member: string;
}

export interface DatabaseHostAccessReviewFact {
  readonly hostProjectId: string;
  readonly region: string;
  readonly instanceName: string;
  readonly grants: readonly DatabaseHostAccessGrantFact[];
}

export interface SecretGrantReviewFact {
  readonly resource: string;
  readonly secretId: string;
  readonly before?: string;
  readonly after?: string;
}

export interface ProjectRenameReviewFact {
  readonly before: string;
  readonly after: string;
}

export interface DnsRecordFact {
  readonly host: string;
  readonly recordType: 'TXT' | 'CNAME' | 'A' | 'AAAA' | 'MX' | 'NS' | 'CAA';
}

export interface GoogleSetupGrantFact {
  readonly accountId: string;
  readonly projectId: string;
  readonly role: string;
}

export interface GoogleIamLabelFact {
  readonly product: string;
  readonly roleName: string;
}

export type ActionReasonSummary =
  | { readonly kind: 'omit' }
  | { readonly kind: 'text'; readonly text: string };

/**
 * Display-only structured facts derived from the raw plan action.
 * Never persisted in `.report.json` or hashed into saved browser approval digests.
 */
export interface ActionReviewFacts {
  engineOperations?: readonly EnginePlannedOperation[];
  isEngineAction: boolean;
  hasRawEngineOperationSummary: boolean;
  fieldChanges: readonly ReviewedFieldChange[];
  repositoryFiles?: readonly ReviewedRepositoryFile[];
  monitoring?: MonitoringReviewFacts;
  databaseHostAccess?: DatabaseHostAccessReviewFact;
  secretGrant?: SecretGrantReviewFact;
  generatedSessionSecret?: { readonly store: SecretStoreLabel };
  projectRename?: ProjectRenameReviewFact;
  queueBackend?: 'postgres';
  delegatedSecretInput?: boolean;
  rollbackRestart?: { readonly commitSha?: string };
  databaseAliasRepair?: { readonly readOnlyVerification: boolean };
  reasonSummary?: ActionReasonSummary;
  deployBranch?: string;
  dnsRecord?: DnsRecordFact;
  googleSetupGrant?: GoogleSetupGrantFact;
  googleApiService?: string;
  googleIamLabel?: GoogleIamLabelFact;
}

const ACTION_TYPES = new Set<unknown>(['create', 'update', 'replace', 'destroy', 'noop']);
const MONITORING_VERBS = new Set<unknown>(['create', 'update', 'destroy', 'replace']);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

export function displayReportString(value: string): string {
  return redactSensitiveString(value)
    .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
    .replace(/(https?:\/\/[^\s?#]+)\?[^\s]*/gi, '$1?[redacted]');
}

// Older plan records embed unrestricted shell commands in these descriptions.
// The review can explain their effect without copying command arguments to disk.
export function reviewMessage(value: string): string {
  if (value.startsWith('migrations.mode="releaseCommand" is set but no web service exists')) {
    return 'The migration release command has no web service to run it. Configure a service to run the migration.';
  }
  if (value.startsWith('migrations.mode="releaseCommand" is set to ')) {
    return 'A web service has an explicit release command. Check that it runs the configured migration.';
  }
  if (value.startsWith('Project runtime changes from ')) return 'Update the project runtime configuration.';
  if (value.startsWith('Open or update a pull request in ')) {
    return displayReportString(value.replace(/( to review the managed repository files) \([\s\S]*$/, '$1.'));
  }
  // These native reasons append the original field list. A historical or provider field
  // name can itself contain private text. Keep independent observations, such as a failed deployment.
  if (value.startsWith('Redis configuration drift on ')) return 'The running cache settings differ from the requested settings.';
  if (value.startsWith('A prior Redis reconciliation is unverified and configuration still differs on ')) {
    return 'The previous cache update is unverified and the running settings still differ.';
  }
  if (/^(?:Queue|TestFlight group) "[^"\r\n]+" config drifted \(/.test(value)) return 'Configuration differs.';
  return displayReportString(value.replace(/(^|; )Configuration drift on [\s\S]*$/, '$1Service configuration differs.'));
}

export function reviewActionReason(id: unknown, value: string): string {
  return id === 'release-command:migrations'
    ? 'Run the configured release command before switching services to the new code.' : reviewMessage(value);
}

/** Canonical persisted reason string derived from structured MonitoringReviewFacts. */
export function monitoringReviewReason(review: MonitoringReviewFacts): string {
  return [
    ...review.summary,
    ...review.incidentEmails,
    ...review.httpErrors,
    ...review.workerMemory,
    ...review.access.map(entry => entry.kind === 'viewer-grant'
      ? `Grant ${entry.account} roles/monitoring.viewer, read-only, so hv_status can read the state of these alert policies.`
      : entry.text),
    ...review.resources,
    ...review.operations.map(op => `${op.verb} ${op.name}.`),
    ...review.setup,
    ...(review.administratorApply ? ['Apply the saved Google project setup with administrator access.'] : []),
    ...review.cost,
  ].filter(Boolean).join(' ');
}

export function isValidReportRepositoryPath(value: string): boolean {
  return value.length <= 512 && !/[^A-Za-z0-9._/-]/.test(value)
    && value.split('/').every(part => part && part !== '.' && part !== '..');
}

export function isGitHubPublicationAction(
  type: unknown,
  resource: { kind: string; provider: string },
  id: string,
  metadata: Record<string, unknown> | undefined,
): boolean {
  // The public command omits execution metadata. Its canonical action ID still identifies a workflow PR.
  return type === 'update' && resource.kind === 'repo' && resource.provider === 'github'
    && (metadata?.operation === 'githubInfrastructurePullRequest'
      || (metadata?.operation === undefined && id === 'repo:github-infrastructure-pr'));
}

export interface CollectedActionDiff {
  fields: string[];
  fieldChanges: ReviewedFieldChange[];
  repositoryFiles: ReviewedRepositoryFile[];
}

export function collectActionDiff(input: {
  diff: unknown;
  resourceKind: string;
  publication: boolean;
}): CollectedActionDiff {
  const repositoryFiles: ReviewedRepositoryFile[] = [];
  const fields: string[] = [];
  const fieldChanges: ReviewedFieldChange[] = [];
  const seenDescriptions = new Set<string>();
  const unexplained = new Set<string>();
  const explained = new Set<string>();

  for (const rawEntry of Array.isArray(input.diff) ? input.diff : []) {
    const entry = asRecord(rawEntry);
    if (!entry || typeof entry.field !== 'string') {
      unexplained.add('Other settings');
      continue;
    }
    if (input.publication && entry.field.startsWith('file:')) {
      const candidate = entry.field.slice(5);
      const path = isValidReportRepositoryPath(candidate) ? displayReportString(candidate) : 'Unrecognized file path';
      const details = reviewGitHubFileDetails(entry);
      repositoryFiles.push({
        path,
        ...(details ?? {
          status: 'unavailable' as const,
          changedSections: [],
          pinsDependencies: false,
          updatesHypervibeHelper: false,
          comments: [],
        }),
      });
      fields.push('file:' + path);
    } else {
      const change = reportField(input.resourceKind, entry);
      if (change) {
        fields.push(displayReportString(entry.field));
        if (!seenDescriptions.has(change.description)) {
          seenDescriptions.add(change.description);
          fieldChanges.push(change);
        }
        if (change.alsoDescribes) explained.add(change.alsoDescribes);
      } else {
        unexplained.add(entry.field);
      }
    }
  }
  for (const field of explained) {
    if (unexplained.delete(field)) fields.push(displayReportString(field));
  }
  if (unexplained.size) {
    // Historical setup reviews replay the field list. Preserve the gap without saving a private map key.
    fields.push('Other settings');
    const other = otherFieldChange(fieldChanges.length > 0 || repositoryFiles.length > 0);
    if (!seenDescriptions.has(other.description)) {
      seenDescriptions.add(other.description);
      fieldChanges.push(other);
    }
  }
  return { fields, fieldChanges, repositoryFiles };
}

function displayStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') return undefined;
    out.push(displayReportString(entry));
  }
  return out;
}

function monitoringFactsFromMetadata(raw: unknown): MonitoringReviewFacts | undefined {
  const record = asRecord(raw);
  if (!record) return undefined;
  const summary = displayStringList(record.summary);
  const setup = displayStringList(record.setup);
  const incidentEmails = displayStringList(record.incidentEmails);
  const httpErrors = displayStringList(record.httpErrors);
  const workerMemory = displayStringList(record.workerMemory);
  const resources = displayStringList(record.resources);
  const cost = displayStringList(record.cost);
  if (!summary || !setup || !incidentEmails || !httpErrors || !workerMemory || !resources || !cost
    || !Array.isArray(record.access) || !Array.isArray(record.operations)) {
    return undefined;
  }
  const access: MonitoringAccessFact[] = [];
  for (const entry of record.access) {
    const item = asRecord(entry);
    if (item?.kind === 'viewer-grant' && typeof item.account === 'string' && item.account) {
      access.push({ kind: 'viewer-grant', account: displayReportString(item.account) });
    } else if (item?.kind === 'note' && typeof item.text === 'string' && item.text) {
      access.push({ kind: 'note', text: displayReportString(item.text) });
    } else {
      return undefined;
    }
  }
  const operations: MonitoringOperationFact[] = [];
  for (const entry of record.operations) {
    const item = asRecord(entry);
    if (!item || !MONITORING_VERBS.has(item.verb) || typeof item.name !== 'string' || !item.name) return undefined;
    operations.push({ verb: item.verb as MonitoringOperationFact['verb'], name: displayReportString(item.name) });
  }
  return {
    summary,
    setup,
    access,
    incidentEmails,
    httpErrors,
    workerMemory,
    resources,
    cost,
    operations,
    ...(record.administratorApply === true ? { administratorApply: true } : {}),
    ...(record.explainsCost === true ? { explainsCost: true } : {}),
  };
}

function databaseHostAccessFromMetadata(raw: unknown): DatabaseHostAccessReviewFact | undefined {
  const record = asRecord(raw);
  if (!record || typeof record.hostProjectId !== 'string' || typeof record.region !== 'string'
    || typeof record.instanceName !== 'string' || !Array.isArray(record.grants) || !record.grants.length) {
    return undefined;
  }
  const grants: DatabaseHostAccessGrantFact[] = [];
  for (const entry of record.grants) {
    const item = asRecord(entry);
    if (!item || (item.action !== 'grant' && item.action !== 'remove')
      || typeof item.role !== 'string' || typeof item.member !== 'string') {
      return undefined;
    }
    grants.push({
      action: item.action,
      role: displayReportString(item.role),
      member: displayReportString(item.member),
    });
  }
  return {
    hostProjectId: displayReportString(record.hostProjectId),
    region: displayReportString(record.region),
    instanceName: displayReportString(record.instanceName),
    grants,
  };
}

function secretGrantFromMetadata(raw: unknown): SecretGrantReviewFact | undefined {
  const record = asRecord(raw);
  if (!record || typeof record.resource !== 'string' || typeof record.secretId !== 'string') return undefined;
  const before = typeof record.before === 'string' && record.before ? displayReportString(record.before) : undefined;
  const after = typeof record.after === 'string' && record.after ? displayReportString(record.after) : undefined;
  if (!before && !after) return undefined;
  return {
    resource: displayReportString(record.resource),
    secretId: displayReportString(record.secretId),
    ...(before ? { before } : {}),
    ...(after ? { after } : {}),
  };
}

function projectRenameFromMetadata(raw: unknown): ProjectRenameReviewFact | undefined {
  const record = asRecord(raw);
  if (!record || typeof record.before !== 'string' || typeof record.after !== 'string'
    || !record.before || !record.after || record.before === record.after) {
    return undefined;
  }
  return { before: displayReportString(record.before), after: displayReportString(record.after) };
}

const SECRET_STORE_BY_OPERATION: Record<string, SecretStoreLabel> = {
  gcpSecretManagerEnsure: 'Secret Manager',
  awsParameterEnsure: 'Parameter Store',
  azureSecretEnsure: 'Key Vault',
};

function generatedSessionSecretFromMetadata(
  action: { id: string; type: PlanActionType; verified: boolean; kind: string; name: string },
  metadata: Record<string, unknown> | undefined,
  reason: string | undefined,
): { readonly store: SecretStoreLabel } | undefined {
  if (!action.verified || action.kind !== 'secret' || action.name !== 'SESSION_SECRET'
    || action.id !== 'secret:SESSION_SECRET' || (action.type !== 'create' && action.type !== 'update')) {
    return undefined;
  }
  const operation = typeof metadata?.operation === 'string' ? metadata.operation : undefined;
  if (operation && Object.hasOwn(SECRET_STORE_BY_OPERATION, operation)) {
    if (metadata?.generatesSecret === true) {
      return { store: SECRET_STORE_BY_OPERATION[operation]! };
    }
    if (metadata?.generatesSecret === false) return undefined;
  }
  return parseLegacyGeneratedSessionSecret(reason);
}

function shortenSha(value: string): string {
  return value.replace(/\b([0-9a-f]{7})[0-9a-f]{5,}\b/g, '$1');
}

function structuredReasonSummary(
  action: { id: string; type: PlanActionType; kind: string; name: string; provider: string },
  metadata: Record<string, unknown> | undefined,
  reason: string | undefined,
): ActionReasonSummary | undefined {
  const operation = typeof metadata?.operation === 'string' ? metadata.operation : undefined;
  if (operation === 'gcpDatabaseHostLogins') {
    const reviewed = asRecord(metadata?.reviewed);
    const hostName = asRecord(asRecord(reviewed?.target)?.host)?.name;
    const remove = reviewed?.remove;
    if (typeof hostName === 'string' && typeof remove === 'boolean') {
      const marker = 'The owner application keeps its existing logins.';
      const index = reason ? reason.indexOf(marker) : -1;
      const suffix = index >= 0 ? reason!.slice(index + marker.length).trim() : '';
      const base = remove
        ? `Apps using the removed logins will lose access to the database server shared with “${displayReportString(hostName)}”.`
        : `This environment gets its own logins on the database server shared with “${displayReportString(hostName)}”.`;
      return { kind: 'text', text: suffix ? `${base} ${suffix}` : base };
    }
  }
  if (operation === 'awsDatabaseLoginEnsure' && metadata?.appLogin === true && action.id === 'database-login:postgres') {
    const marker = 'before any service starts.';
    const index = reason ? reason.indexOf(marker) : -1;
    const suffix = index >= 0 ? reason!.slice(index + marker.length).trim() : '';
    const base = 'The app gets its own database on the Aurora server. AWS saves its login in Parameter Store before the app starts.';
    return { kind: 'text', text: suffix ? `${base} ${suffix}` : base };
  }
  if (operation === 'azureDatabaseLoginEnsure' && action.id === 'database-login:postgres') {
    const marker = "the step runs as a short job inside the project's private network.";
    const index = reason ? reason.indexOf(marker) : -1;
    const suffix = index >= 0 ? reason!.slice(index + marker.length).trim() : '';
    const waker = metadata?.waker === true ? ", and a read-only login for the worker's scale rule" : '';
    const base = `Azure creates the database and app login${waker}. It saves the connection details in Key Vault. The server stays private.`;
    return { kind: 'text', text: suffix ? `${base} ${suffix}` : base };
  }
  if (operation === 'delegatedSecretSync' && metadata?.inputProvided === true && action.type === 'update') {
    return { kind: 'text', text: 'Saves the new value for this environment’s app services.' };
  }
  if (operation === 'githubDelegatedSecretSync' && action.type === 'update' && metadata?.inputProvided === true) {
    return { kind: 'text', text: 'Makes the new value available to GitHub Actions workflows.' };
  }
  if (operation === 'storageWire' && action.type === 'update' && typeof metadata?.serviceName === 'string' && !metadata?.blockedReason) {
    return { kind: 'text', text: `Gives “${displayReportString(metadata.serviceName)}” access to the “${displayReportString(action.name)}” file storage.` };
  }
  if (operation === 'githubActionsRollback' && metadata?.selection === 'current' && typeof metadata?.targetSha === 'string') {
    return { kind: 'text', text: `Restarts the app on the code it is already running (${shortenSha(displayReportString(metadata.targetSha))}).` };
  }
  if (operation === 'engineImageRelease' && typeof metadata?.commitSha === 'string') {
    return { kind: 'text', text: `Releases new code (${shortenSha(displayReportString(metadata.commitSha))}). Settings stay the same.` };
  }
  return undefined;
}

function segmentOperationsFromRaw(
  segment: Record<string, unknown> | undefined,
  addresses: readonly string[],
  reason: string | undefined,
): readonly EnginePlannedOperation[] | undefined {
  if (segment && segment.operations !== undefined) {
    const opsRecord = asRecord(segment.operations);
    const updated = Array.isArray(segment.updatedOnImport)
      ? segment.updatedOnImport.filter((entry): entry is string => typeof entry === 'string')
      : segment.updatedOnImport === undefined ? undefined : [];
    if (!opsRecord) return undefined;
    if (segment.updatedOnImport !== undefined && (!Array.isArray(segment.updatedOnImport) || updated?.length !== segment.updatedOnImport.length)) {
      return undefined;
    }
    const structured = structuredEngineOperations({
      addresses: [...addresses],
      operations: opsRecord,
      ...(updated !== undefined ? { updatedOnImport: updated } : {}),
    });
    if (!structured) return undefined;
    // Older mixed plans saved `operations` before `updatedOnImport` existed; recover import-update flags only when legacy wording agrees exactly.
    if (updated === undefined && structured.some(entry => entry.operation === 'import') && reason) {
      const legacy = parseLegacyEngineOperations(reason, addresses);
      if (legacy && legacy.length === structured.length
        && legacy.every((entry, index) => entry.address === structured[index]!.address && entry.operation === structured[index]!.operation)) {
        return legacy;
      }
    }
    return structured;
  }
  return parseLegacyEngineOperations(reason, addresses.length ? addresses : undefined);
}

/** Extract render-only structured facts from a raw PlanAction without mutating the persisted report shape. */
export function extractActionReviewFacts(value: unknown): { id: string; facts: ActionReviewFacts } | undefined {
  const action = asRecord(value);
  const resource = asRecord(action?.resource);
  if (!action || !ACTION_TYPES.has(action.type) || typeof action.id !== 'string'
    || typeof resource?.kind !== 'string' || typeof resource.name !== 'string' || typeof resource.provider !== 'string') {
    return undefined;
  }
  const metadata = asRecord(action.metadata);
  const segment = asRecord(metadata?.engineSegment);
  const addresses = Array.isArray(segment?.addresses)
    ? segment.addresses.filter((entry): entry is string => typeof entry === 'string').map(displayReportString)
    : [];
  const publication = isGitHubPublicationAction(
    action.type,
    { kind: resource.kind, provider: resource.provider },
    action.id,
    metadata,
  );
  const collected = collectActionDiff({ diff: action.diff, resourceKind: resource.kind, publication });
  const reason = typeof action.reason === 'string' ? reviewActionReason(action.id, action.reason) : undefined;
  const engineOperations = segmentOperationsFromRaw(segment, addresses, reason);
  const hasEngineClause = hasLegacyEngineOperationClause(reason);
  const type = action.type as PlanActionType;
  const verified = action.verified === true;
  const id = displayReportString(action.id);
  const name = displayReportString(resource.name);
  const kind = displayReportString(resource.kind);
  const provider = displayReportString(resource.provider);

  const isMonitoring = provider === 'gcp' && kind === 'environment' && type === 'update' && id.startsWith('gcp-monitoring:');
  const metadataMonitoring = monitoringFactsFromMetadata(metadata?.monitoringReview);
  // Fail closed: trust structured monitoringReview only when it accounts for the complete reason string.
  const monitoringMatchesReason = Boolean(
    metadataMonitoring
    && (!reason || reason === reviewActionReason(action.id, monitoringReviewReason(metadataMonitoring))),
  );
  const monitoring = monitoringMatchesReason
    ? metadataMonitoring
    : (isMonitoring && reason ? parseLegacyMonitoringFacts(reason) : undefined);

  const isHostAccess = kind === 'project' && provider === 'gcp' && type === 'update' && id.startsWith('database-host-access:');
  const databaseHostAccess = databaseHostAccessFromMetadata(metadata?.hostAccessReview)
    ?? (isHostAccess ? parseLegacyDatabaseHostAccess(reason) : undefined);

  const secretGrant = secretGrantFromMetadata(metadata?.secretGrant)
    ?? (kind === 'secret' && id.startsWith('secret-runtime-access:') ? parseLegacySecretGrant(reason) : undefined);

  const generatedSessionSecret = generatedSessionSecretFromMetadata(
    { id, type, verified, kind, name },
    metadata,
    reason,
  );

  const projectRename = projectRenameFromMetadata(metadata?.projectRename)
    ?? (kind === 'project' && provider === 'gcp' && id === 'project-setup:google_project.hypervibe' && type === 'update'
      ? parseLegacyProjectRename(name) : undefined);

  const queueBackend = kind === 'queue' && metadata?.backend === 'postgres'
    && (metadata.operation === 'queueEnsure' || metadata.operation === 'queueDestroy')
    ? 'postgres' as const
    : metadata?.operation === undefined
      ? parseLegacyQueueBackend({ id, kind, name, type, reason })
      : undefined;

  const delegatedSecretInput = metadata?.operation === 'delegatedSecretSync'
    ? (metadata.inputProvided === true && type === 'update')
    : parseLegacyDelegatedSecretInput({ id, kind, name, type, reason });

  const rollbackRestart = metadata?.operation === 'githubActionsRollback'
    ? (metadata.selection === 'current'
      ? { ...(typeof metadata.targetSha === 'string' ? { commitSha: displayReportString(metadata.targetSha) } : {}) }
      : undefined)
    : parseLegacyRollbackRestart({ id, reason });

  const databaseAliasRepair = parseLegacyDatabaseAliasRepair({ id, kind, type, verified, reason });
  const isSingleSecretGrant = Boolean(secretGrant && id.startsWith('secret-runtime-access:') && !(secretGrant.before && secretGrant.after));
  const reasonSummary = isSingleSecretGrant
    ? { kind: 'omit' as const }
    : structuredReasonSummary({ id, type, kind, name, provider }, metadata, reason)
      ?? parseLegacyReasonSummary(reason);
  const nameFacts = parseActionNameFacts({ id, kind, name, provider, type, verified, addresses });

  return {
    id,
    facts: {
      ...(engineOperations ? { engineOperations } : {}),
      isEngineAction: engineOperations !== undefined || addresses.length > 0 || hasEngineClause,
      hasRawEngineOperationSummary: engineOperations !== undefined || hasEngineClause,
      fieldChanges: type === 'noop' ? [] : collected.fieldChanges,
      ...(collected.repositoryFiles.length > 0 ? { repositoryFiles: collected.repositoryFiles } : {}),
      ...(monitoring ? { monitoring } : {}),
      ...(databaseHostAccess ? { databaseHostAccess } : {}),
      ...(secretGrant ? { secretGrant } : {}),
      ...(generatedSessionSecret ? { generatedSessionSecret } : {}),
      ...(projectRename ? { projectRename } : {}),
      ...(queueBackend ? { queueBackend } : {}),
      ...(delegatedSecretInput ? { delegatedSecretInput: true } : {}),
      ...(rollbackRestart ? { rollbackRestart } : {}),
      ...(databaseAliasRepair ? { databaseAliasRepair } : {}),
      ...(reasonSummary ? { reasonSummary } : {}),
      ...nameFacts,
    },
  };
}

/** Extract per-action render facts for a raw plan action list. Duplicate action IDs are omitted safely. */
export function extractPlanReviewFacts(actions: unknown): Map<string, ActionReviewFacts> {
  const map = new Map<string, ActionReviewFacts>();
  const duplicates = new Set<string>();
  if (!Array.isArray(actions)) return map;
  for (const value of actions) {
    const extracted = extractActionReviewFacts(value);
    if (!extracted) continue;
    if (duplicates.has(extracted.id)) continue;
    if (map.has(extracted.id)) {
      map.delete(extracted.id);
      duplicates.add(extracted.id);
      continue;
    }
    map.set(extracted.id, extracted.facts);
  }
  return map;
}

/**
 * Resolve structured review facts for any PlanReportAction.
 * Hydrated actions use their typed facts directly; legacy saved snapshots and bare
 * fixtures fall back through this single compatibility adapter.
 */
export function resolveActionReviewFacts(action: PlanReportAction): ActionReviewFacts {
  if (action.reviewFacts) return action.reviewFacts;
  const engineOperations = parseLegacyEngineOperations(action.reason, action.addresses.length ? action.addresses : undefined);
  const hasEngineClause = hasLegacyEngineOperationClause(action.reason);
  const isMonitoring = action.provider === 'gcp' && action.kind === 'environment'
    && action.type === 'update' && action.id.startsWith('gcp-monitoring:');
  const monitoring = isMonitoring && action.reason ? parseLegacyMonitoringFacts(action.reason) : undefined;
  const isHostAccess = action.kind === 'project' && action.provider === 'gcp'
    && action.type === 'update' && action.id.startsWith('database-host-access:');
  const databaseHostAccess = isHostAccess ? parseLegacyDatabaseHostAccess(action.reason) : undefined;
  const secretGrant = action.kind === 'secret' && action.id.startsWith('secret-runtime-access:')
    ? parseLegacySecretGrant(action.reason) : undefined;
  const generatedSessionSecret = action.verified && action.kind === 'secret' && action.name === 'SESSION_SECRET'
    && action.id === 'secret:SESSION_SECRET' && (action.type === 'create' || action.type === 'update')
    ? parseLegacyGeneratedSessionSecret(action.reason) : undefined;
  const projectRename = action.kind === 'project' && action.provider === 'gcp'
    && action.id === 'project-setup:google_project.hypervibe' && action.type === 'update'
    ? parseLegacyProjectRename(action.name) : undefined;
  const queueBackend = parseLegacyQueueBackend(action);
  const delegatedSecretInput = parseLegacyDelegatedSecretInput(action);
  const rollbackRestart = parseLegacyRollbackRestart(action);
  const databaseAliasRepair = parseLegacyDatabaseAliasRepair(action);
  const reasonSummary = parseLegacyReasonSummary(action.reason);
  const nameFacts = parseActionNameFacts(action);

  return {
    ...(engineOperations ? { engineOperations } : {}),
    isEngineAction: engineOperations !== undefined || action.addresses.length > 0 || hasEngineClause,
    hasRawEngineOperationSummary: engineOperations !== undefined || hasEngineClause,
    fieldChanges: (action.fieldChanges ?? []).map(parseLegacyFieldChange),
    ...(action.repositoryFiles?.length ? {
      repositoryFiles: action.repositoryFiles.map(file => ({
        path: file.path,
        ...legacyGitHubFileReview(file.comments),
      })),
    } : {}),
    ...(monitoring ? { monitoring } : {}),
    ...(databaseHostAccess ? { databaseHostAccess } : {}),
    ...(secretGrant ? { secretGrant } : {}),
    ...(generatedSessionSecret ? { generatedSessionSecret } : {}),
    ...(projectRename ? { projectRename } : {}),
    ...(queueBackend ? { queueBackend } : {}),
    ...(delegatedSecretInput ? { delegatedSecretInput: true } : {}),
    ...(rollbackRestart ? { rollbackRestart } : {}),
    ...(databaseAliasRepair ? { databaseAliasRepair } : {}),
    ...(reasonSummary ? { reasonSummary } : {}),
    ...nameFacts,
  };
}

export interface PlanReportDisplayHydration {
  setupAccess?: ReadonlyMap<string, SetupAccess>;
  reviewFacts?: ReadonlyMap<string, ActionReviewFacts>;
  reviewNotices?: readonly PlanNotice[];
  cloudAccount?: ReportCloudAccount;
}

/** Attach non-persisted render facts onto a shallow copy of a PlanReport without altering the saved snapshot. */
export function hydratePlanReport(report: PlanReport, display: PlanReportDisplayHydration): PlanReport {
  if (!display.setupAccess?.size && !display.reviewFacts?.size && !display.reviewNotices?.length && !display.cloudAccount) return report;
  const actions = display.setupAccess?.size || display.reviewFacts?.size
    ? report.actions.map(action => {
      const setupAccess = display.setupAccess?.get(action.id) ?? action.setupAccess;
      const reviewFacts = display.reviewFacts?.get(action.id) ?? action.reviewFacts;
      if (setupAccess === action.setupAccess && reviewFacts === action.reviewFacts) return action;
      return {
        ...action,
        ...(setupAccess ? { setupAccess } : {}),
        ...(reviewFacts ? { reviewFacts } : {}),
      };
    })
    : report.actions;
  return {
    ...report,
    ...(display.reviewNotices?.length ? { reviewNotices: display.reviewNotices } : {}),
    ...(display.cloudAccount ? { cloudAccount: display.cloudAccount } : {}),
    actions,
  };
}
