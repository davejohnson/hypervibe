import { resolvePlanNotices, type PlanNotice } from '../domain/plan/plan-notices.js';
import type { PlanReport } from '../domain/plan/plan-report.js';

export const startupMigrationWarning = 'Hypervibe does not undo database migrations or manual cloud changes. The app may run migrations when it deploys or starts.';

const setupKinds = new Set(['database', 'cache', 'service', 'secret', 'storage']);

export interface GroupedPlanNotices {
  warnings: PlanNotice[];
  costs: string[];
  next: string[];
  nextAffectsCost: boolean;
  detail?: { index: number; label: string };
  background?: string[];
  technical: string[];
}

export function groupPlanNotices(report: PlanReport): GroupedPlanNotices {
  const notices = resolvePlanNotices(report);
  const warnings: PlanNotice[] = [];
  const costs: string[] = [];
  const next: string[] = [];
  const technical: string[] = [];
  let nextAffectsCost = false;

  const hasGcpRelease = report.scope === 'infrastructure-engine'
    && notices.some(notice => notice.kind === 'gcp-release-step');
  const hasStagedPlan = !hasGcpRelease && notices.some(notice => notice.kind === 'staged-plan');
  const background: string[] = [];
  const prerequisites: string[] = [];
  const connections: string[] = [];

  for (const notice of notices) {
    switch (notice.kind) {
      case 'suppress':
        break;
      case 'gcp-release-step':
        if (!hasGcpRelease) warnings.push({ kind: 'decision', text: notice.text, display: 'Releasing the app is a separate step.' });
        break;
      case 'gcp-next-prerequisite':
        if (hasGcpRelease) {
          if (notice.resource === 'database') {
            prerequisites.push('creates the database login');
            connections.push('the database');
          } else {
            prerequisites.push('makes the Redis address available');
            connections.push('Redis');
          }
        } else {
          warnings.push({
            kind: 'decision',
            text: notice.text,
            ...(notice.resource === 'database' ? { display: 'Connecting the app to the database needs a separate review.' } : {}),
          });
        }
        break;
      case 'cost':
        if (hasGcpRelease) costs.push(notice.display);
        else warnings.push({ kind: 'decision', text: notice.text });
        break;
      case 'staged-plan':
        next.push(notice.display);
        if (notice.affectsCost) nextAffectsCost = true;
        break;
      case 'next':
        next.push(notice.display);
        if (notice.affectsCost) nextAffectsCost = true;
        break;
      case 'staged-background':
        if (hasStagedPlan) background.push(notice.display ?? notice.text);
        else warnings.push({ kind: 'decision', text: notice.text, ...(notice.display ? { display: notice.display } : {}) });
        break;
      case 'partial-observation':
        if (hasStagedPlan) background.push(notice.text);
        else warnings.push(notice);
        break;
      case 'technical':
        technical.push(notice.display ?? notice.text);
        break;
      default:
        warnings.push(notice);
        break;
    }
  }

  if (hasGcpRelease) {
    if (connections.length) {
      next.push(`Once Hypervibe ${prerequisites.join(' and ')}, your coding agent prepares the plan to connect your app to ${connections.join(' and ')}. Your agent shows you any changes that need your approval before applying that plan.`);
    }
    // Other plans can update a live service or change where a domain sends traffic.
    const setupOnly = !warnings.length && !technical.length && !report.blocked.length && report.actions.length > 0
      && report.actions.every(action => action.provider === 'gcp' && action.type === 'create' && setupKinds.has(action.kind));
    next.push(setupOnly ? 'Releasing the app, copying production data and switching live traffic are separate steps.'
      : 'Releasing the app is a separate step.');
  }

  return {
    warnings,
    costs,
    next,
    nextAffectsCost,
    ...(hasStagedPlan ? { background } : {}),
    technical,
  };
}
