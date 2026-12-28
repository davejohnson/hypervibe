import { gcpInfrastructureNotes } from '../domain/plan/gcp-infrastructure-notes.js';
import { incidentEmailOffer } from '../domain/spec/runtime-observation.js';
import { STAGED_PLAN_NOTE_PREFIX } from '../domain/plan/staged-plan-note.js';
import type { PlanReport } from '../domain/plan/plan-report.js';

export const startupMigrationWarning = 'Hypervibe does not undo database migrations or manual cloud changes. The app may run migrations when it deploys or starts.';

// Recognize only the complete database summary recorded by the planner. If it
// gains a new qualification, keep the full message visible as a warning.
const databaseSummary = /^Database: (?:shared CPU|\d+ vCPU), \d+(?:\.\d+)? GB, about US\$\d+ a month plus storage\. New databases start with \d+ daily backups and \d+ days of point-in-time recovery; existing backup and recovery settings are preserved\. Deletion protection is (?:on|off)\.$/;
// What a first-step plan reports only because the rest of the environment has not been created yet.
const notYetCreated = [
  /^Reusing \w+ project binding /,
  /^Could not resolve \w+ environment for "/,
  /^Database observation failed: /,
  /^Database consumer [^:]+: Exact consumer identity and provider scope could not be verified\./,
  /^Storage observation unavailable \(/,
  /^Service-volume attachment observation is incomplete/,
  /^Observation was partial; some diffs may be incomplete\.$/,
  /^Managed CI reconciliation is deferred until provider identity changes converge\./,
  /^(?:Child infrastructure|Volume creation) and application deployment are deferred until /,
  /^Applied deployment-contract sync is deferred until /,
];
const setupKinds = new Set(['database', 'cache', 'service', 'secret', 'storage']);

export function groupPlanNotices(report: PlanReport): { warnings: string[]; costs: string[]; next: string[];
  detail?: { index: number; label: string }; background?: string[] } {
  const warnings: string[] = [];
  const costs: string[] = [];
  const next: string[] = [];
  // Keep optional questions and follow-up commands for the agent. Match the whole
  // saved message so additional consequences still reach the person approving it.
  const offer = report.environment && incidentEmailOffer(report.project, report.environment);
  const messages = report.warnings.filter(message => message !== offer && message !== gcpInfrastructureNotes.monitoring);
  if (report.scope !== 'infrastructure-engine' || !messages.includes(gcpInfrastructureNotes.release)) {
    const staged = messages.find(message => message.startsWith(STAGED_PLAN_NOTE_PREFIX));
    if (!staged) return { warnings: messages, costs, next };
    // The later parts do not exist yet, so Hypervibe could not look at them. In a first step that is
    // expected, not a risk: those lines are kept, folded away. Anything unrecognised stays in view.
    const rest = messages.filter(message => message !== staged);
    const background = rest.filter(message => notYetCreated.some(pattern => pattern.test(message)));
    return { warnings: rest.filter(message => !background.includes(message)), costs,
      next: [staged.slice(STAGED_PLAN_NOTE_PREFIX.length).replace(/^./, first => first.toUpperCase())], background };
  }

  const prerequisites: string[] = [];
  const connections: string[] = [];
  for (const message of messages) {
    if (message === gcpInfrastructureNotes.database) {
      prerequisites.push('creates the database login');
      connections.push('the database');
    } else if (message === gcpInfrastructureNotes.redis) {
      prerequisites.push('makes the Redis address available');
      connections.push('Redis');
    } else if (databaseSummary.test(message)) {
      costs.push(message.slice('Database: '.length).replace('; existing', '. Existing'));
    } else if (message !== gcpInfrastructureNotes.release) {
      warnings.push(message);
    }
  }
  if (connections.length) {
    next.push(`Once Hypervibe ${prerequisites.join(' and ')}, your coding agent prepares the plan to connect your app to ${connections.join(' and ')}. Your agent shows you any changes that need your approval before applying that plan.`);
  }
  // Other plans can update a live service or change where a domain sends traffic.
  const setupOnly = !warnings.length && !report.blocked.length && report.actions.length > 0
    && report.actions.every(action => action.provider === 'gcp' && action.type === 'create' && setupKinds.has(action.kind));
  next.push(setupOnly ? 'Releasing the app, copying production data and switching live traffic are separate steps.'
    : 'Releasing the app is a separate step.');
  return { warnings, costs, next };
}
