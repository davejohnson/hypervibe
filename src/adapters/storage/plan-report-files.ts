import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { Run } from '../../domain/entities/run.entity.js';
import { displayCloudTarget, makePlanReport, reportSiteHostname, type PlanReport, type ReportCloudTarget } from '../../domain/plan/plan-report.js';
import { extractPlanReviewNotices } from '../../domain/plan/plan-notices.js';
import { extractPlanReviewFacts, hydratePlanReport } from '../../domain/plan/plan-review-facts.js';
import { savedEngineTarget } from '../../domain/plan/saved-engine-target.js';
import { getDb } from '../db/sqlite.adapter.js';
import { ProjectRepository } from '../db/repositories/project.repository.js';
import { getDataDir } from './paths.js';
import { safeProjectCloudAccount } from './project-cloud-account.js';
import { savedWorkflowReviewActions } from './saved-workflow-review.js';
import { planReportPath, writePlanReport } from './write-plan-report.js';

export { findSavedSetupReport } from './gcp-setup-report.js';

let memoryReports: string | undefined;
function reportDirectory(): string {
  const db = getDb();
  if (db.memory) return memoryReports ??= mkdtempSync(path.join(tmpdir(), 'hypervibe-plan-reports-'));
  return path.resolve(path.dirname(db.name), 'reports');
}

export function runPlanReportPath(runId: string): string {
  return planReportPath(reportDirectory(), runId);
}

/** The cloud account a saved plan changes, named exactly as its review page names it. */
export function savedPlanCloudTarget(run: Pick<Run, 'plan'>): ReportCloudTarget | undefined {
  const target = savedEngineTarget((run.plan as Record<string, unknown>).engine as Record<string, unknown> | undefined).cloudTarget;
  return target && displayCloudTarget(target);
}

function reviewedEnvironment(db: Database.Database, projectId: string, revision: unknown, environment: unknown):
  Pick<PlanReport, 'hostingProvider' | 'siteHostname'> {
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || typeof environment !== 'string') return {};
  // Use the plan's immutable spec revision even after another site becomes current.
  const row = db.prepare<[string, number, string], {
    provider: unknown; primaryDomain: unknown; edgeDomain: unknown; aliases: number | null; firstAlias: unknown;
  }>(`SELECT env.value->>'$.hosting.provider' AS provider, env.value->>'$.domain' AS primaryDomain,
      env.value->>'$.edgeDomain.hostname' AS edgeDomain, json_array_length(env.value,'$.domains') AS aliases,
      env.value->>'$.domains[0].domain' AS firstAlias
    FROM project_specs s, json_each(CASE WHEN json_valid(s.document) THEN s.document END, '$.environments') env
    WHERE s.project_id=? AND s.revision=? AND env.key=? AND env.type='object'`).get(projectId, revision, environment);
  if (!row) return {};
  const { provider } = row;
  const hostingProvider = provider === 'cloudrun' || provider === 'aws' || provider === 'azure'
    ? provider : undefined;
  let siteHostname = reportSiteHostname(row.primaryDomain);
  if (row.primaryDomain == null && (row.aliases ?? 0) <= 1) {
    const routes = row.aliases === 1 ? [row.firstAlias] : [];
    if (row.edgeDomain != null) routes.push(row.edgeDomain);
    const names = new Set(routes.map(reportSiteHostname));
    if (names.size === 1) siteHostname = [...names][0];
  }
  return { hostingProvider, siteHostname };
}

export function savedRunReport(run: Pick<Run, 'id' | 'type' | 'createdAt' | 'plan'> & { projectId?: string }, projectName: string,
  actions?: unknown, db?: Database.Database): PlanReport {
  const document = run.plan as Record<string, unknown>;
  if (run.type !== 'plan' || document.kind !== 'hv_plan') throw new Error('This run does not contain a saved infrastructure plan.');
  const engine = document.engine as Record<string, unknown> | undefined;
  const aws = engine?.aws as { accountId?: unknown } | undefined;
  // Older engine plans omitted the confirmation list. AWS teardown requested every action ID.
  const savedConfirm = document.reviewConfirmActions;
  const confirmActions = Array.isArray(savedConfirm) && savedConfirm.every(id => typeof id === 'string')
    ? savedConfirm : (document.scope === 'infrastructure-engine' && engine?.teardown === true && aws ? 'all' : undefined);
  const blockers = Array.isArray(document.reviewBlockers) ? [...document.reviewBlockers] : [];
  if (Array.isArray(document.inputRequired)) {
    for (const requirement of document.inputRequired) {
      if (requirement && typeof requirement.key === 'string') blockers.push(`Supply a value for ${requirement.key} before applying.`);
    }
  }
  return makePlanReport({
    planId: run.id, project: projectName, createdAt: run.createdAt.toISOString(),
    environment: typeof document.environmentName === 'string' ? document.environmentName : undefined,
    ...(db && run.projectId && reviewedEnvironment(db, run.projectId, document.specRevision, document.environmentName)),
    ...savedEngineTarget(engine),
    scope: typeof document.scope === 'string' ? document.scope : 'full',
    actions: actions ?? document.actions, confirmActions, blocked: blockers, warnings: document.warnings,
  });
}

export function writeRunPlanReport(run: Run): { htmlPath: string } {
  const project = new ProjectRepository().findById(run.projectId);
  const db = getDb();
  const document = run.plan as Record<string, unknown>;
  const actions = savedWorkflowReviewActions(db, run.id, document.actions);
  const baseReport = savedRunReport(run, project?.name ?? run.projectId, actions, db);
  const cloudAccount = baseReport.cloudTarget && run.projectId
    ? safeProjectCloudAccount(db.memory ? getDataDir() : path.dirname(db.name), run.projectId, baseReport.cloudTarget, { db })
    : undefined;
  const report = hydratePlanReport(baseReport, {
    reviewFacts: extractPlanReviewFacts(actions),
    reviewNotices: extractPlanReviewNotices(document, baseReport),
    ...(cloudAccount ? { cloudAccount } : {}),
  });
  return writePlanReport(reportDirectory(), report);
}
