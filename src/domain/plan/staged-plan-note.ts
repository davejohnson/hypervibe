import type { PlanAction } from './plan.types.js';

/**
 * Some environments are planned in steps: the hosting environment or a workload identity has to
 * exist before Hypervibe can plan what goes inside it. A reader shown only the first step sees a
 * one-line plan and cannot tell that the service, database and bucket they asked for are coming.
 * This note says so. The review page recognises it by its prefix and shows it as what happens next.
 */
export const STAGED_PLAN_NOTE_PREFIX = 'First step only: ';

const kindNames: Record<string, [string, string]> = {
  environment: ['environment', 'environments'], service: ['service', 'services'], database: ['database', 'databases'],
  storage: ['bucket', 'buckets'], cache: ['cache', 'caches'], queue: ['queue', 'queues'], volume: ['volume', 'volumes'],
  domain: ['domain', 'domains'], secret: ['secret', 'secrets'],
};

function describe(actions: readonly PlanAction[]): string[] {
  const named: string[] = [];
  const counted = new Map<string, number>();
  for (const { resource } of actions) {
    // A long run of secrets or settings says less than their number.
    if (kindNames[resource.kind] && resource.kind !== 'secret') named.push(`the ${kindNames[resource.kind]![0]} "${resource.name}"`);
    else counted.set(resource.kind, (counted.get(resource.kind) ?? 0) + 1);
  }
  for (const [kind, count] of counted) {
    const [one, many] = kindNames[kind] ?? [`${kind} change`, `${kind} changes`];
    named.push(`${count} ${count === 1 ? one : many}`);
  }
  return named;
}

function listed(items: string[]): string {
  return items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

export function stagedPlanNote(input: {
  environmentName: string;
  inThisPlan: readonly PlanAction[];
  later: readonly PlanAction[];
  /** Externally owned values the later plan will ask for; this step does not need them. */
  laterSecretInputs: readonly string[];
}): string | undefined {
  const later = describe(input.later.filter(action => action.type !== 'noop'));
  if (!later.length) return undefined;
  const now = describe(input.inThisPlan.filter(action => action.type !== 'noop'));
  const inputs = [...new Set(input.laterSecretInputs)].sort();
  return `${STAGED_PLAN_NOTE_PREFIX}this plan only sets up ${listed(now) || 'the hosting identity'}. `
    + `The rest of "${input.environmentName}" cannot be planned until that exists. After this plan is applied, a second plan covers ${listed(later)}; it is shown for approval before anything in it is created.`
    + (inputs.length ? ` That second plan needs values for ${listed(inputs)}. This one does not.` : '');
}
