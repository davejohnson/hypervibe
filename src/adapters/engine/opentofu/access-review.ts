import type { PlanFieldDiff } from '../../../domain/plan/plan.types.js';
import { ABSENT, ADDED, CHANGED, EXISTING, UNREAD, accessClassOf, accessFields, googleSignIn } from '../../../domain/plan/access-review.js';

export { accessClasses, notResourceTypes, storedAccess, type AccessClass } from '../../../domain/plan/access-review.js';

/** Labels that widen who can reach or read something. Creating a resource in one of these states needs approval. */
const open = new Set(['internet ingress enabled', 'public database address enabled', 'anyone on the internet', 'any authenticated Google identity',
  'anonymous blob reads permitted at container level', 'anonymous blob reads and listing permitted at container level',
  'container settings may allow anonymous reads', 'public access prevention inherited', 'bucket safeguard disabled',
  'public database network enabled', 'anyone on the internet may call this address']);

function setting(value: unknown, path: string, mask = false): unknown {
  for (const key of path.split('.')) {
    if (mask && value === true) return true;
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

type Change = { before?: unknown; after?: unknown; after_unknown?: unknown; before_sensitive?: unknown; after_sensitive?: unknown };
export interface AccessReview {
  facts: PlanFieldDiff[];
  /** True when this change may widen who can reach or read something and so needs its own approval. */
  approve: boolean;
}

/**
 * Only closed, non-secret labels cross the private plan boundary.
 * `changed` lists the attribute paths the engine reports as changing or unknown.
 */
export function reviewedAccess(type: string, change: Change, action = 'update', changed: Array<Array<string | number>> = []): AccessReview {
  const kind = accessClassOf(type);
  const visibleAfter = (key: string) => setting(change.after_sensitive, key, true) || setting(change.after_unknown, key, true)
    ? undefined : setting(change.after, key);
  if (kind === 'none' || action === 'noop' && kind !== 'fields') return { facts: [], approve: false };
  if (kind !== 'fields') {
    if (typeof kind === 'object') {
      const touched = action === 'update' || action === 'replace'
        ? kind.ask.filter(attribute => changed.some(path => path[0] === attribute)) : [];
      const facts = touched.map(field => {
        const enabled = type === 'google_cloud_run_v2_service' && field === 'iap_enabled' ? visibleAfter(field) : undefined;
        return { field, from: EXISTING, to: typeof enabled !== 'boolean' ? CHANGED : enabled ? googleSignIn.enabled : googleSignIn.disabled };
      });
      return { facts, approve: touched.length > 0 };
    }
    const fact = action === 'create' || action === 'import' ? { field: 'access', from: ABSENT, to: ADDED }
      : action === 'delete' ? { field: 'access', from: EXISTING, to: ABSENT }
        : changed.length || action === 'replace' ? { field: 'access', from: EXISTING, to: CHANGED } : undefined;
    return { facts: fact ? [fact] : [], approve: kind === 'ask' && !!fact && fact.to !== ABSENT };
  }
  const facts: PlanFieldDiff[] = [];
  let approve = false;
  for (const [key, choices] of Object.entries(accessFields[type] ?? {})) {
    if (setting(change.before, key) === undefined && setting(change.after, key) === undefined && !setting(change.after_unknown, key, true)) continue;
    const label = (side: unknown, mask: unknown, unknown?: unknown) => {
      if (mask === true || setting(mask, key, true) || unknown === true || setting(unknown, key, true)) return 'unknown';
      if (side === null) return ABSENT;
      const value = setting(side, key);
      return (typeof value === 'boolean' || typeof value === 'string') && Object.hasOwn(choices, String(value)) ? choices[String(value)]! : 'unknown';
    };
    const from = label(change.before, change.before_sensitive);
    let to = label(change.after, change.after_sensitive, change.after_unknown);
    // Two values the review cannot read are not the same value. The engine says whether this setting moves.
    const steps = key.split('.');
    if (from === 'unknown' && to === 'unknown' && changed.some(path => path.every((step, index) => index >= steps.length || String(step) === steps[index]))) to = UNREAD;
    // Naming the service for the reader must not alter the approval decision.
    const member = type === 'google_cloud_run_v2_service_iam_member' && key === 'member' && from === ABSENT && to === 'unknown'
      ? visibleAfter(key) : undefined;
    const isProxy = typeof member === 'string' && /^serviceAccount:service-[1-9]\d*@gcp-sa-iap\.iam\.gserviceaccount\.com$/.test(member);
    facts.push({ field: key, from, to: isProxy ? googleSignIn.agent : to });
    if (from === to || to === ABSENT) continue;
    // Opening something for the first time counts. So does a first value the review cannot read on a setting that can open.
    approve ||= from !== ABSENT || open.has(to) || (to === 'unknown' && Object.values(choices).some(choice => open.has(choice)));
  }
  return { facts, approve };
}
