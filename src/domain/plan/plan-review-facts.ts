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
  otherFieldChange,
  parseLegacyFieldChange,
  reportField,
  type ReviewedFieldChange,
} from './plan-report-fields.js';
import type { PlanActionType } from './plan.types.js';
import type { PlanReport, PlanReportAction, SetupAccess } from './plan-report.js';

export type ReviewedRepositoryFile = GitHubFileReview & { path: string };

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
}

const ACTION_TYPES = new Set<unknown>(['create', 'update', 'replace', 'destroy', 'noop']);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

export function displayReportString(value: string): string {
  return redactSensitiveString(value)
    .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
    .replace(/(https?:\/\/[^\s?#]+)\?[^\s]*/gi, '$1?[redacted]');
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
  const reason = typeof action.reason === 'string' ? displayReportString(action.reason) : undefined;
  const engineOperations = segmentOperationsFromRaw(segment, addresses, reason);
  const hasEngineClause = hasLegacyEngineOperationClause(reason);
  const type = action.type as PlanActionType;
  return {
    id: displayReportString(action.id),
    facts: {
      ...(engineOperations ? { engineOperations } : {}),
      isEngineAction: engineOperations !== undefined || addresses.length > 0 || hasEngineClause,
      hasRawEngineOperationSummary: engineOperations !== undefined || hasEngineClause,
      fieldChanges: type === 'noop' ? [] : collected.fieldChanges,
      ...(collected.repositoryFiles.length > 0 ? { repositoryFiles: collected.repositoryFiles } : {}),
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
  };
}

export interface PlanReportDisplayHydration {
  setupAccess?: ReadonlyMap<string, SetupAccess>;
  reviewFacts?: ReadonlyMap<string, ActionReviewFacts>;
}

/** Attach non-persisted render facts onto a shallow copy of a PlanReport without altering the saved snapshot. */
export function hydratePlanReport(report: PlanReport, display: PlanReportDisplayHydration): PlanReport {
  if (!display.setupAccess?.size && !display.reviewFacts?.size) return report;
  return {
    ...report,
    actions: report.actions.map(action => {
      const setupAccess = display.setupAccess?.get(action.id) ?? action.setupAccess;
      const reviewFacts = display.reviewFacts?.get(action.id) ?? action.reviewFacts;
      if (setupAccess === action.setupAccess && reviewFacts === action.reviewFacts) return action;
      return {
        ...action,
        ...(setupAccess ? { setupAccess } : {}),
        ...(reviewFacts ? { reviewFacts } : {}),
      };
    }),
  };
}
