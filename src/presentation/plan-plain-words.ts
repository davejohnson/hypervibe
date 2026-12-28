// Pure presentation formatters for structured review facts and disclosure text.
// Legacy prose parsing lives strictly in src/domain/plan/ so presentation never regex-parses planner sentences.
import { ABSENT, ADDED, CHANGED, EXISTING, googleSignIn } from '../domain/plan/access-review.js';
import type { ReviewedFieldChange } from '../domain/plan/plan-report-fields.js';
import type { ActionReviewFacts } from '../domain/plan/plan-review-facts.js';

/** Keep operations and qualifications from saved plans, without narrating the executor. */
export function approvalWords(text: string): string {
  return text.replace(/(^|[.!?]\s+|\n)OpenTofu will ([a-z])/g, (_, start: string, first: string) => start + first.toUpperCase())
    .replace(/^OpenTofu reports no changes\.?$/, 'No changes.');
}

/** The reason to show beside an action, read from its structured review summary. */
export function plainActionReason(facts: ActionReviewFacts): string | undefined {
  if (!facts.reasonSummary || facts.reasonSummary.kind === 'omit') return undefined;
  return approvalWords(facts.reasonSummary.text);
}

export function isAddedAccessRule(change: ReviewedFieldChange): boolean {
  return change.kind === 'access' && change.from === ABSENT && change.to === ADDED;
}

/** A setting change the review could name or read, told as what it means for the reader. */
export function plainFieldChange(change: ReviewedFieldChange): string {
  if (change.kind !== 'access') return change.description;
  if (change.from === EXISTING && change.to === googleSignIn.enabled) return 'Visitors will need to sign in with an approved Google account.';
  if (change.from === EXISTING && change.to === googleSignIn.disabled) return 'Google will no longer check visitors before they reach the app.';
  if (change.from === ABSENT && change.to === googleSignIn.agent) return 'Google’s sign-in service receives this permission.';
  if (change.from === ABSENT && change.to === 'permission to invoke this service') return 'The account can send requests to this service.';
  if (change.from === EXISTING && change.to === CHANGED) return 'Changes an access rule. The permission details are incomplete.';
  if (isAddedAccessRule(change)) return 'Adds an access rule. The permission details are incomplete.';
  return change.description;
}
