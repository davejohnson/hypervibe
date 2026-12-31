import { nativeId } from '../adapters/storage/local-review-files.js';
import { waitForReview } from '../application/wait-for-review.js';
import { hasCompleteEngineReceipts, incompleteRun, runProgress } from '../application/run-progress.js';
import type { CommandRegistrar } from '../application/commands.js';
import { z } from 'zod';
import type { CommandContext } from '../application/context.js';
import { projectField, envField } from './schemas.js';
import { commandSuccess, commandError, wrapCommandHandler, HvError, CORRECT_CALL } from '../application/results.js';
import { ignoredOptionWarnings } from '../application/command-options.js';
import { findSavedSetupReport } from '../adapters/storage/plan-report-files.js';

/**
 * Redact secret-bearing fields when returning stored run plans to chat.
 * Preserve safe key-name metadata, remove encrypted override payloads, and
 * mask plaintext vars carried by plans persisted before encryption.
 */
function redactRunPlan(plan: unknown): unknown {
  if (!plan || typeof plan !== 'object') return plan;
  const record = plan as Record<string, unknown>;
  const redacted: Record<string, unknown> = { ...record };
  const overrides = record.overrides as Record<string, unknown> | undefined;
  if (overrides && typeof overrides === 'object' && !Array.isArray(overrides)) {
    redacted.overrides = Object.fromEntries(
      Object.entries(overrides).filter(([key]) => !key.endsWith('Encrypted'))
    );
  }
  if (Array.isArray(record.steps)) {
    redacted.steps = record.steps.map((step) => {
      if (!step || typeof step !== 'object') return step;
      const stepRecord = step as Record<string, unknown>;
      const params = stepRecord.params as Record<string, unknown> | undefined;
      if (!params || typeof params.vars !== 'object' || params.vars === null) return step;
      return {
        ...stepRecord,
        params: {
          ...params,
          vars: Object.fromEntries(Object.keys(params.vars as Record<string, unknown>).map((key) => [key, '***'])),
        },
      };
    });
  }
  return redacted;
}

export function registerHvDevxTools(commands: CommandRegistrar, ctx: CommandContext): void {
  commands.register(
    'hv_review_wait',
    'Check the saved browser approval for this exact plan. Follow the returned instruction to continue watching, stop waiting, or resume the approved command.',
    {
      planId: z.string().regex(nativeId).describe('Exact saved plan ID from waitForApproval.'),
      reviewDigest: z.string().regex(/^[a-f0-9]{64}$/).describe('Exact project, target and plan digest from waitForApproval.'),
      waitUntil: z.string().datetime().optional().describe('Copy the original watch deadline from waitForApproval. Omit for a single check or wait.'),
      waitSeconds: z.number().int().min(0).max(45).optional().describe('Maximum seconds for this wait (default 25). Use 0 to check once.'),
    },
    ({ planId, reviewDigest, waitSeconds = 25, waitUntil }) => waitForReview(planId, reviewDigest, waitSeconds, waitUntil)
  );
  commands.register(
    'hv_runs',
    'Follow local operations with action="progress" and runId, or planId for its latest apply. Use suggestedCall to wait for changes. "list" (default) shows recent runs, "get" returns full details, "report" exports a plan review, and "audit" lists events. Use "mark-interrupted" only for an older local apply with no process ID after the operator confirms it stopped. It preserves receipts and leaves the cloud outcome unknown.',
    {
      action: z.enum(['list', 'get', 'progress', 'audit', 'report', 'mark-interrupted']).optional().describe('Operation (default: list)'),
      confirmStopped: z.boolean().optional().describe('For mark-interrupted only. Confirm the original apply ran on this Mac with this local database, and the deployment process and its provider operations stopped.'),
      runId: z.string().optional().describe('Exact run ID for progress, get or mark-interrupted, or saved plan ID for report.'),
      planId: z.string().min(1).optional().describe('Progress only. Follow the latest apply of this saved plan until you have its runId.'),
      waitSeconds: z.number().int().min(0).max(45).optional().describe('Progress only. Wait up to this many seconds for a change (default 0).'),
      afterReceipt: z.number().int().nonnegative().optional().describe('Progress only. Return immediately if the receipt count has changed for this runId.'),
      project: projectField.describe('Filter runs by project. Required with gcpProjectId for a Google Cloud setup report.'),
      env: envField.describe('Filter ordinary runs by environment name.'),
      gcpProjectId: z.string().min(1).optional().describe('Google Cloud project ID for a saved setup plan (action="report" with project only).'),
      limit: z.number().int().min(1).max(100).optional().describe('action=list/audit: max items to return (default: 20 runs, 50 audit events; maximum 100). action=get returns one run and ignores limit with a warning.'),
      resourceType: z.string().optional().describe('Audit filter: resource type (project, environment, run, ...)'),
      resourceId: z.string().optional().describe('Audit filter: resource id (used with resourceType)'),
      auditAction: z.string().optional().describe('Audit filter: action name (e.g. deploy.started)'),
    },
    wrapCommandHandler(async ({ action = 'list', runId, planId, waitSeconds, afterReceipt, project: projectRef, env, gcpProjectId, limit, resourceType, resourceId, auditAction, confirmStopped }) => {
      if (action === 'mark-interrupted' && (!confirmStopped || !runId || !projectRef || !env)) {
        return commandError('VALIDATION', 'Choose the exact project, environment and run, and confirm the original apply has stopped.');
      }
      if (action !== 'mark-interrupted' && confirmStopped !== undefined) return commandError('VALIDATION', 'confirmStopped applies only to mark-interrupted.');
      if (gcpProjectId !== undefined && action !== 'report') {
        throw new HvError('VALIDATION', 'gcpProjectId is only used for a Google Cloud setup report.');
      }
      if (action === 'progress') {
        if ([limit, resourceType, resourceId, auditAction].some(value => value !== undefined)) {
          return commandError('VALIDATION', 'Progress does not accept list or audit filters.', { agentInstruction: CORRECT_CALL });
        }
        return runProgress(ctx, { runId, planId, project: projectRef, env, waitSeconds, afterReceipt });
      }
      if ([planId, waitSeconds, afterReceipt].some(value => value !== undefined)) {
        return commandError('VALIDATION', 'planId, waitSeconds and afterReceipt require action="progress".', { agentInstruction: CORRECT_CALL });
      }
      if (action === 'audit') {
        const invalid = [
          runId !== undefined ? 'runId' : undefined,
          projectRef !== undefined ? 'project' : undefined,
          env !== undefined ? 'env' : undefined,
        ].filter((field): field is string => Boolean(field));
        if (invalid.length > 0) {
          throw new HvError('VALIDATION', 'Audit history does not accept run selectors.', {
            agentInstruction: CORRECT_CALL,
            details: { invalid },
            hint: 'Use resourceType/resourceId or auditAction to filter audit events.',
          });
        }
        if (Boolean(resourceType) !== Boolean(resourceId)) {
          throw new HvError('VALIDATION', 'resourceType and resourceId must be supplied together for action="audit".');
        }
        if (auditAction && resourceType) {
          throw new HvError('VALIDATION', 'Choose either auditAction or resourceType/resourceId for action="audit", not both.', { agentInstruction: CORRECT_CALL });
        }
        const max = limit ?? 50;
        const events = (resourceType && resourceId
          ? ctx.repos.audit.findByResource(resourceType, resourceId, max)
          : auditAction
            ? ctx.repos.audit.findByAction(auditAction, max)
            : ctx.repos.audit.findRecent(max)).slice(0, max);
        return commandSuccess({
          count: events.length,
          events: events.map((e) => ({
            id: e.id,
            timestamp: e.timestamp,
            actor: e.actor,
            action: e.action,
            resourceType: e.resourceType,
            resourceId: e.resourceId,
            details: e.details,
          })),
        });
      }

      const describeRun = (run: NonNullable<ReturnType<typeof ctx.repos.runs.findById>>) => ({
        id: run.id,
        type: run.type,
        status: run.status,
        project: ctx.repos.projects.findById(run.projectId)?.name,
        environment: ctx.repos.environments.findById(run.environmentId)?.name,
        startedAt: run.startedAt,
        completedAt: run.completedAt,
        error: run.error,
      });

      if (action === 'get' || action === 'report' || action === 'mark-interrupted') {
        const invalid = [
          resourceType !== undefined ? 'resourceType' : undefined,
          resourceId !== undefined ? 'resourceId' : undefined,
          auditAction !== undefined ? 'auditAction' : undefined,
        ].filter((field): field is string => Boolean(field));
        if (invalid.length > 0) {
          throw new HvError('VALIDATION', 'Run detail received selectors for another action.', {
            details: { invalid },
            hint: `Use runId with optional project and env constraints for action="${action}".`,
          });
        }
        if (!runId) {
          throw new HvError('VALIDATION', `runId is required for action="${action}".`);
        }
        const warnings = ignoredOptionWarnings('hv_runs', `action="${action}"`, { limit });
        if (action === 'report' && runId.startsWith('setup-')) {
          if (!projectRef || !gcpProjectId || env !== undefined) {
            return commandError('VALIDATION', 'To reopen this Google Cloud report, supply project and gcpProjectId and omit env.');
          }
          const project = ctx.resolveProjectOrThrow({ project: projectRef });
          const report = findSavedSetupReport(project.id, gcpProjectId, runId, project.name);
          if (!report) return commandError('NOT_FOUND', `Plan ${runId} was not found in this project.`);
          return commandSuccess({ planId: runId, ...report }, { warnings });
        }
        if (gcpProjectId !== undefined) {
          return commandError('VALIDATION', 'Use gcpProjectId with a Google Cloud setup plan ID.');
        }
        const run = ctx.repos.runs.findById(runId);
        if (!run) {
          return commandError('NOT_FOUND', `Run not found: ${runId}`, { hint: 'List runs with hv_runs action="list".' });
        }
        if (projectRef) {
          const project = ctx.resolveProjectOrThrow({ project: projectRef });
          if (run.projectId !== project.id) {
            return commandError('NOT_FOUND', `Run not found in project "${project.name}": ${runId}`, {
              hint: 'List runs for the selected project with hv_runs action="list".',
            });
          }
        }
        if (env) {
          const environment = ctx.repos.environments.findById(run.environmentId);
          if (!environment || environment.name !== env) {
            return commandError('NOT_FOUND', `Run not found in environment "${env}": ${runId}`, {
              hint: 'List runs for the selected environment with hv_runs action="list".',
            });
          }
        }
        if (action === 'report') {
          const report = ctx.repos.runs.planReport(run.id, true);
          if (!report) return commandError('VALIDATION', `Run ${run.id} is not a saved plan.`);
          return commandSuccess({ planId: run.id, ...report }, { warnings });
        }
        if (action === 'mark-interrupted') {
          const closed = ctx.repos.runs.markLegacyApplyInterrupted(run);
          if (!closed) return commandError('VALIDATION', 'Hypervibe could not confirm that this is an interrupted local apply from before process IDs were recorded. Its history was preserved.');
          return commandSuccess({ run: describeRun(closed) }, { hint: 'Inspect current infrastructure and make a fresh plan before applying changes.' });
        }
        if (!hasCompleteEngineReceipts(ctx, run)) return incompleteRun();
        return commandSuccess(
          {
            run: { ...describeRun(run), plan: redactRunPlan(run.plan), receipts: run.receipts, createdAt: run.createdAt },
          },
          { warnings, ...(run.type === 'apply' && run.status === 'running' && !('owner' in run.plan)
            && { hint: 'This older apply has no recorded process ID. If it ran on this Mac, check the original deployment and the cloud operations. Once they have stopped, use mark-interrupted with the exact project, environment and run ID.' }) }
        );
      }

      // action === 'list'
      const invalid = [
        runId !== undefined ? 'runId' : undefined,
        resourceType !== undefined ? 'resourceType' : undefined,
        resourceId !== undefined ? 'resourceId' : undefined,
        auditAction !== undefined ? 'auditAction' : undefined,
      ].filter((field): field is string => Boolean(field));
      if (invalid.length > 0) {
        throw new HvError('VALIDATION', 'Run listing received selectors for another action.', {
          details: { invalid },
          hint: 'Use project, env, and limit for action="list".',
        });
      }
      if (env && !projectRef) {
        throw new HvError('VALIDATION', 'project is required when env filters action="list".', {
          hint: 'Pass both project and env to list runs for one environment.',
        });
      }
      const max = limit ?? 20;
      let runs;
      if (projectRef) {
        const project = ctx.resolveProjectOrThrow({ project: projectRef, readOnly: 'identity' });
        if (env) {
          const environment = ctx.resolveEnvironmentOrThrow(project, env);
          runs = ctx.repos.runs.findByEnvironmentId(environment.id, max);
        } else {
          runs = ctx.repos.runs.findByProjectId(project.id, max);
        }
      } else {
        runs = ctx.repos.runs.findRecent(max);
      }

      // SQL LIMIT is the efficient path, but the shared command contract is
      // still responsible for its own hard output bound.
      const enriched = runs.slice(0, max).map(run => {
        const summary = describeRun(run);
        return hasCompleteEngineReceipts(ctx, run) ? summary :
          { ...summary, status: 'unknown', error: 'The saved results do not confirm every planned change. Do not retry automatically.' };
      });
      const latest = enriched[0] ?? null;
      return commandSuccess(
        { count: enriched.length, latest, runs: enriched },
        latest ? { hint: `Latest run ${latest.id} is ${latest.status} (${latest.type}). Use hv_runs action="progress" with the intended runId to follow it, or "get" for full details.` } : undefined
      );
    })
  );
}
