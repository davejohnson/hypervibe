import { z } from 'zod';
import { gcpInfrastructureNotes } from './gcp-infrastructure-notes.js';
import { CI_ROLLBACK_NOTE } from './plan-notes.js';
import { reviewMessage } from './plan-review-facts.js';
import { STAGED_PLAN_NOTE_PREFIX, stagedPlanSummary, type StagedPlanNoteInput } from './staged-plan-note.js';
import { incidentEmailOffer } from '../spec/runtime-observation.js';

/**
 * Structured review notices bound 1-to-1 to exact entries in `warnings`.
 * Persisted optionally on new `PlanRunDocument`s and hydrated onto `PlanReport`
 * at render time (never stored in `.report.json` or hashed into saved approvals).
 */
export type PlanNotice =
  | { readonly kind: 'suppress'; readonly text: string }
  | { readonly kind: 'decision'; readonly text: string; readonly display?: string }
  | { readonly kind: 'file-ownership'; readonly text: string; readonly path: string }
  | { readonly kind: 'file-unreadable'; readonly text: string; readonly path: string }
  | { readonly kind: 'partial-observation'; readonly text: string }
  | { readonly kind: 'no-services-declared'; readonly text: string }
  | { readonly kind: 'unverified-database-binding'; readonly text: string }
  | { readonly kind: 'ci-rollback'; readonly text: string }
  | { readonly kind: 'shared-env-fallback'; readonly text: string; readonly keys: readonly string[]; readonly environmentName: string }
  | { readonly kind: 'cost'; readonly text: string; readonly display: string }
  | { readonly kind: 'next'; readonly text: string; readonly display: string; readonly affectsCost?: boolean }
  | { readonly kind: 'staged-plan'; readonly text: string; readonly display: string; readonly affectsCost?: boolean }
  | { readonly kind: 'gcp-next-prerequisite'; readonly text: string; readonly resource: 'database' | 'redis' }
  | { readonly kind: 'gcp-release-step'; readonly text: string }
  | { readonly kind: 'staged-background'; readonly text: string; readonly display?: string }
  | { readonly kind: 'technical'; readonly text: string; readonly display?: string };

export const planNoticeSchema: z.ZodType<PlanNotice> = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('suppress'), text: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('decision'), text: z.string().min(1), display: z.string().min(1).optional() }).strict(),
  z.object({ kind: z.literal('file-ownership'), text: z.string().min(1), path: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('file-unreadable'), text: z.string().min(1), path: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('partial-observation'), text: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('no-services-declared'), text: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('unverified-database-binding'), text: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('ci-rollback'), text: z.string().min(1) }).strict(),
  z.object({
    kind: z.literal('shared-env-fallback'),
    text: z.string().min(1),
    keys: z.array(z.string().min(1)).nonempty(),
    environmentName: z.string().min(1),
  }).strict(),
  z.object({ kind: z.literal('cost'), text: z.string().min(1), display: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('next'), text: z.string().min(1), display: z.string().min(1), affectsCost: z.boolean().optional() }).strict(),
  z.object({ kind: z.literal('staged-plan'), text: z.string().min(1), display: z.string().min(1), affectsCost: z.boolean().optional() }).strict(),
  z.object({ kind: z.literal('gcp-next-prerequisite'), text: z.string().min(1), resource: z.enum(['database', 'redis']) }).strict(),
  z.object({ kind: z.literal('gcp-release-step'), text: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('staged-background'), text: z.string().min(1), display: z.string().min(1).optional() }).strict(),
  z.object({ kind: z.literal('technical'), text: z.string().min(1), display: z.string().min(1).optional() }).strict(),
]);

export const PARTIAL_OBSERVATION_WARNING = 'Observation was partial; some diffs may be incomplete.';
export const NO_SERVICES_DECLARED_WARNING = 'This environment declares no services; any previously created services will be deleted.';
export const UNVERIFIED_DATABASE_BINDING_WARNING = 'The database runtime URL reference could not be independently verified. No binding repair is authorized.';
export const SELECTED_SECRETS_NEXT_WARNING = 'This plan updates only the selected secrets. Services keep running with their current configuration until the managed CI deployment completes. To activate without new commits, run hv_deploy with redeployCurrent=true.';
export const DATABASE_STAGE_FOLLOWUP_WARNING = 'Run hv_plan again after this step to continue the database attachment or removal.';
export const EXISTING_CLOUD_SQL_SETTINGS_WARNING = 'The existing Cloud SQL instance keeps its current size and deletion protection wherever those settings are omitted.';

function sanitizeNoticeText(value: string): string {
  return reviewMessage(value);
}

function sanitizeNotice(notice: PlanNotice): PlanNotice {
  const text = sanitizeNoticeText(notice.text);
  switch (notice.kind) {
    case 'suppress':
    case 'partial-observation':
    case 'no-services-declared':
    case 'unverified-database-binding':
    case 'ci-rollback':
    case 'gcp-next-prerequisite':
    case 'gcp-release-step':
      return { ...notice, text };
    case 'file-ownership':
    case 'file-unreadable':
      return { ...notice, text, path: sanitizeNoticeText(notice.path) };
    case 'shared-env-fallback':
      return {
        ...notice,
        text,
        keys: notice.keys.map(sanitizeNoticeText),
        environmentName: sanitizeNoticeText(notice.environmentName),
      };
    case 'cost':
    case 'next':
    case 'staged-plan':
      return { ...notice, text, display: sanitizeNoticeText(notice.display) };
    case 'decision':
    case 'staged-background':
    case 'technical':
      return {
        ...notice,
        text,
        ...(notice.display !== undefined ? { display: sanitizeNoticeText(notice.display) } : {}),
      };
  }
}

export const suppressNotice = (text: string): PlanNotice => ({ kind: 'suppress', text });
export const decisionNotice = (text: string, display?: string): PlanNotice => ({ kind: 'decision', text, ...(display ? { display } : {}) });
export const fileOwnershipNotice = (filePath: string): PlanNotice => ({
  kind: 'file-ownership',
  text: `Publication requires ownership of ${filePath}. Review the existing file before adopting it into the managed repository manifest.`,
  path: filePath,
});
export const fileUnreadableNotice = (filePath: string): PlanNotice => ({
  kind: 'file-unreadable',
  text: `Cannot verify the current contents of ${filePath}. Restore read access and run hv_plan again.`,
  path: filePath,
});
export const partialObservationNotice = (): PlanNotice => ({ kind: 'partial-observation', text: PARTIAL_OBSERVATION_WARNING });
export const noServicesDeclaredNotice = (): PlanNotice => ({ kind: 'no-services-declared', text: NO_SERVICES_DECLARED_WARNING });
export const unverifiedDatabaseBindingNotice = (): PlanNotice => ({ kind: 'unverified-database-binding', text: UNVERIFIED_DATABASE_BINDING_WARNING });
export const ciRollbackNotice = (): PlanNotice => ({ kind: 'ci-rollback', text: CI_ROLLBACK_NOTE });
export const sharedEnvFallbackNotice = (
  keys: readonly string[],
  environmentName: string,
  envFileBasename: string,
): PlanNotice => ({
  kind: 'shared-env-fallback',
  text: `Using ${keys.join(', ')} from the shared .env, because ${envFileBasename} has no value for ${keys.length > 1 ? 'them' : 'it'}. Check ${keys.length > 1 ? 'these are' : 'this is'} right for "${environmentName}".`,
  keys: [...keys],
  environmentName,
});
export const costNotice = (text: string, display: string): PlanNotice => ({ kind: 'cost', text, display });
export const nextStepNotice = (text: string, display: string, affectsCost?: boolean): PlanNotice => ({
  kind: 'next',
  text,
  display,
  ...(affectsCost !== undefined ? { affectsCost } : {}),
});
export const stagedPlanNotice = (input: StagedPlanNoteInput): PlanNotice | undefined => {
  const summary = stagedPlanSummary(input);
  if (!summary) return undefined;
  return { kind: 'staged-plan', text: summary.text, display: summary.display, affectsCost: false };
};
export const gcpNextPrerequisiteNotice = (resource: 'database' | 'redis'): PlanNotice => ({
  kind: 'gcp-next-prerequisite',
  text: resource === 'database' ? gcpInfrastructureNotes.database : gcpInfrastructureNotes.redis,
  resource,
});
export const gcpReleaseStepNotice = (): PlanNotice => ({
  kind: 'gcp-release-step',
  text: gcpInfrastructureNotes.release,
});
export const stagedBackgroundNotice = (text: string, display?: string): PlanNotice => ({
  kind: 'staged-background',
  text,
  ...(display ? { display } : {}),
});
export const technicalNotice = (text: string, display?: string): PlanNotice => ({
  kind: 'technical',
  text,
  ...(display ? { display } : {}),
});

/** Small collector so planners emit `warnings` and typed `reviewNotices` from one call without drift. */
export class PlanNoticeCollector {
  private readonly items: PlanNotice[] = [];

  add(notice: PlanNotice | undefined): string | undefined {
    if (!notice) return undefined;
    this.items.push(notice);
    return notice.text;
  }

  addMany(notices: readonly PlanNotice[]): void {
    for (const notice of notices) this.items.push(notice);
  }

  notices(): PlanNotice[] {
    return [...this.items];
  }
}

// --- Legacy compatibility classifier for pre-upgrade saved plans & bare report fixtures ---

const LEGACY_DATABASE_SUMMARY = /^Database: (?:shared CPU|\d+ vCPU), \d+(?:\.\d+)? GB, about US\$\d+ a month plus storage\. New databases start with \d+ daily backups and \d+ days of point-in-time recovery; existing backup and recovery settings are preserved\. Deletion protection is (?:on|off)\.$/;

const LEGACY_NOT_YET_CREATED: readonly RegExp[] = [
  /^Reusing \w+ project binding /,
  /^Could not resolve \w+ environment for "/,
  /^Database observation failed: /,
  /^Database consumer [^:]+: Exact consumer identity and provider scope could not be verified\./,
  /^Storage observation unavailable \(/,
  /^Service-volume attachment observation is incomplete/,
  /^Managed CI reconciliation is deferred until provider identity changes converge\./,
  /^(?:Child infrastructure|Volume creation) and application deployment are deferred until /,
  /^Applied deployment-contract sync is deferred until /,
];

const LEGACY_WORKING_NOTES: readonly RegExp[] = [
  /^(?:Loaded|Skipped|Ignored|Excluded) \d+ /,
  /^Applied deployment-contract sync is deferred until /,
  /^Managed CI reconciliation is deferred until /,
  /^This plan is limited to managed CI workflow publication\./,
  /^This plan repairs database variable references only\./,
  /^Database consumer [^:]+: .*remain unchecked\.$/,
  /^Delegated secret \S+ has not been supplied by .+ Hypervibe preserved the live value/,
  /^Could not verify delegated secret .+ Hypervibe preserved it/,
  /^Sender verification needs the application’s exact SendGrid credential/,
  /^Hypervibe requires both From and Reply-To to match /,
  /^SPF\/\w+ checks cover /,
  /^\S+ iOS builds use secrets and protection rules from the GitHub environment /,
  /^Maintenance transition for "[^"]+" must complete before unrelated reconciliation\.$/,
  /^The existing Cloud SQL instance keeps its current size and deletion protection /,
  /^AWS [\w-]+, \w+ profile\.$/,
];

const LEGACY_ROUTINE_COVERAGE_ITEM = /^(?:Google sign-in for [\w-]+|release command|secrets|identities and access grants|the image build and registry|the base network and environment|the source repository)$/;

function stripLegacyEngineLead(text: string): string {
  return text
    .replace(/(^|[.!?]\s+|\n)OpenTofu will ([a-z])/g, (_, start: string, first: string) => start + first.toUpperCase())
    .replace(/^OpenTofu reports no changes\.?$/, 'No changes.');
}

function legacyNoticeText(recorded: string): string {
  let text = recorded
    .replace(gcpInfrastructureNotes.release, 'Releasing the app is a separate step.')
    .replace(gcpInfrastructureNotes.database, 'Connecting the app to the database needs a separate review.')
    .replace(gcpInfrastructureNotes.monitoring, 'Monitoring needs a separate review.')
    .replace(/^Runtime monitoring has no dedicated health signal for /, 'No separate alerts for ')
    .replace(/^New service "([^"]+)" will receive the managed database contract through (\w+)\. .*$/s,
      'The new service "$1" gets its database address as $2. If the app reads a different name, add it to databaseEnvAliases for this service.')
    .replace(/The rest of "[^"]+" cannot be planned until that exists\. After this plan is applied, a second plan covers (.+?); it is shown for approval before anything in it is created\./,
      'A second plan then covers $1, for you to approve separately.')
    .replace(/ That second plan needs values for (.+?)\. This one does not\./, ' It needs values for $1; this one does not.');
  for (let before = ''; before !== text;) {
    before = text;
    text = text.replace(/(the [\w ]+ "[^"]+"), \1(?=,| and )/g, '$1');
  }
  return stripLegacyEngineLead(text);
}

export interface NoticeReportContext {
  project: string;
  environment?: string;
  scope: string;
  warnings: readonly string[];
  reviewNotices?: readonly PlanNotice[];
}

function classifyLegacyWarning(
  warning: string,
  options: {
    offer?: string;
    gcpEngineRelease: boolean;
    hasStagedNote: boolean;
  },
): PlanNotice {
  if ((options.offer && warning === options.offer) || warning === gcpInfrastructureNotes.monitoring) {
    return { kind: 'suppress', text: warning };
  }
  if (options.gcpEngineRelease) {
    if (warning === gcpInfrastructureNotes.release) return { kind: 'gcp-release-step', text: warning };
    if (warning === gcpInfrastructureNotes.database) return { kind: 'gcp-next-prerequisite', text: warning, resource: 'database' };
    if (warning === gcpInfrastructureNotes.redis) return { kind: 'gcp-next-prerequisite', text: warning, resource: 'redis' };
    if (LEGACY_DATABASE_SUMMARY.test(warning)) {
      return {
        kind: 'cost',
        text: warning,
        display: warning.slice('Database: '.length).replace('; existing', '. Existing'),
      };
    }
  } else if (warning.startsWith(STAGED_PLAN_NOTE_PREFIX)) {
    const body = warning.slice(STAGED_PLAN_NOTE_PREFIX.length).replace(/^./, first => first.toUpperCase());
    const display = legacyNoticeText(body);
    return {
      kind: 'staged-plan',
      text: warning,
      display,
      affectsCost: /\b(?:charg|cost|bill)/i.test(display),
    };
  }
  if (warning === PARTIAL_OBSERVATION_WARNING) {
    return { kind: 'partial-observation', text: warning };
  }
  if (options.hasStagedNote && LEGACY_NOT_YET_CREATED.some(pattern => pattern.test(warning))) {
    const display = legacyNoticeText(warning);
    return { kind: 'staged-background', text: warning, ...(display !== warning ? { display } : {}) };
  }
  if (warning === DATABASE_STAGE_FOLLOWUP_WARNING) {
    return { kind: 'technical', text: warning, display: 'Any further database changes need a separate plan.' };
  }
  if (warning === SELECTED_SECRETS_NEXT_WARNING) {
    return {
      kind: 'next',
      text: warning,
      display: 'The running app picks up the new secrets on its next deployment. Redeploying the current version also activates them.',
      affectsCost: false,
    };
  }
  const ownership = /^Publication requires ownership of (\S+)\. Review the existing file before adopting it into the managed repository manifest\.$/.exec(warning);
  if (ownership) return { kind: 'file-ownership', text: warning, path: ownership[1]! };
  const unreadable = /^Cannot verify the current contents of (\S+)\. Restore read access and run hv_plan again\.$/.exec(warning);
  if (unreadable) return { kind: 'file-unreadable', text: warning, path: unreadable[1]! };
  if (warning === NO_SERVICES_DECLARED_WARNING) return { kind: 'no-services-declared', text: warning };
  if (warning === UNVERIFIED_DATABASE_BINDING_WARNING) return { kind: 'unverified-database-binding', text: warning };
  if (warning === CI_ROLLBACK_NOTE) return { kind: 'ci-rollback', text: warning };
  const shared = /^Using ([A-Za-z0-9_, ]+) from the shared \.env(?:, because [^\r\n]+ has no value for (?:it|them))?\. Check (?:this is|these are|it is) right for "([^"\r\n]+)"\.$/.exec(warning);
  if (shared) {
    const keys = shared[1]!.split(', ').map(key => key.trim()).filter(Boolean);
    if (keys.length > 0) return { kind: 'shared-env-fallback', text: warning, keys, environmentName: shared[2]! };
  }
  const coverage = /^Runtime monitoring has no dedicated health signal for (.+)\.$/.exec(warning);
  if (coverage) {
    const display = `No separate alerts for ${coverage[1]!}.`;
    const routineOnly = coverage[1]!.split(', ').every(item => LEGACY_ROUTINE_COVERAGE_ITEM.test(item));
    return routineOnly
      ? { kind: 'technical', text: warning, display }
      : { kind: 'decision', text: warning, display };
  }
  if (LEGACY_WORKING_NOTES.some(pattern => pattern.test(warning))) {
    const display = legacyNoticeText(warning);
    return { kind: 'technical', text: warning, ...(display !== warning ? { display } : {}) };
  }
  const display = legacyNoticeText(warning);
  return { kind: 'decision', text: warning, ...(display !== warning ? { display } : {}) };
}

function resolveWithCandidateNotices(
  report: Pick<NoticeReportContext, 'project' | 'environment' | 'scope' | 'warnings'>,
  candidates: readonly PlanNotice[] | undefined,
): readonly PlanNotice[] {
  const pool = new Map<string, PlanNotice[]>();
  for (const notice of candidates ?? []) {
    const queue = pool.get(notice.text);
    if (queue) queue.push(notice);
    else pool.set(notice.text, [notice]);
  }
  const matched: Array<PlanNotice | undefined> = report.warnings.map(warning => {
    const queue = pool.get(warning);
    return queue?.length ? queue.shift() : undefined;
  });
  const offer = report.environment ? incidentEmailOffer(report.project, report.environment) : undefined;
  const gcpEngineRelease = report.scope === 'infrastructure-engine'
    && (matched.some(notice => notice?.kind === 'gcp-release-step')
      || report.warnings.includes(gcpInfrastructureNotes.release));
  const hasStagedNote = !gcpEngineRelease
    && (matched.some(notice => notice?.kind === 'staged-plan')
      || report.warnings.some(warning => warning.startsWith(STAGED_PLAN_NOTE_PREFIX)));

  return report.warnings.map((warning, index) => {
    const structured = matched[index];
    if (structured) {
      // Staged-background notices only fold when a staged-plan notice is also present.
      if (structured.kind === 'staged-background' && !hasStagedNote) {
        return { kind: 'decision', text: structured.text, ...(structured.display ? { display: structured.display } : {}) };
      }
      return structured;
    }
    return classifyLegacyWarning(warning, { offer, gcpEngineRelease, hasStagedNote });
  });
}

/**
 * Extract display-only structured notices from a raw persisted plan document.
 * Validates each persisted notice and binds it 1-to-1 against `report.warnings` by exact text;
 * any unmatched or modified warning falls back cleanly to legacy classification.
 */
export function extractPlanReviewNotices(
  document: unknown,
  report: Pick<NoticeReportContext, 'project' | 'environment' | 'scope' | 'warnings'>,
): readonly PlanNotice[] | undefined {
  if (!report.warnings.length) return undefined;
  const record = document && typeof document === 'object' && !Array.isArray(document)
    ? document as Record<string, unknown> : undefined;
  const rawNotices = Array.isArray(record?.reviewNotices) ? record.reviewNotices : undefined;
  if (!rawNotices?.length) return undefined;
  const parsed: PlanNotice[] = [];
  for (const entry of rawNotices) {
    const validated = planNoticeSchema.safeParse(entry);
    if (validated.success) parsed.push(sanitizeNotice(validated.data));
  }
  if (!parsed.length) return undefined;
  return resolveWithCandidateNotices(report, parsed);
}

/**
 * Resolve structured notices for any PlanReport.
 * Hydrated reports aligned 1-to-1 with `report.warnings` use their typed notices directly;
 * pre-upgrade saved snapshots, mutated warning arrays, and bare test fixtures fall back cleanly.
 */
export function resolvePlanNotices(report: NoticeReportContext): readonly PlanNotice[] {
  if (!report.warnings.length) return [];
  if (report.reviewNotices
    && report.reviewNotices.length === report.warnings.length
    && report.reviewNotices.every((notice, index) => notice.text === report.warnings[index])) {
    return report.reviewNotices;
  }
  return resolveWithCandidateNotices(report, report.reviewNotices);
}
