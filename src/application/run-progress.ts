import type { Run } from '../domain/entities/run.entity.js';
import type { CommandContext } from './context.js';
import { commandError, commandSuccess, CORRECT_CALL } from './results.js';

function active(run: Run) {
  // A pending receipt can end an attempt. Only the original command can say how to resume.
  return run.status === 'running' || (run.status === 'pending' && !run.completedAt);
}

export function progressCall(runId: string) {
  return { command: 'hv_runs', input: { action: 'progress', runId } };
}

export async function runProgress(ctx: CommandContext, input: {
  runId?: string; planId?: string; project?: string; env?: string; waitSeconds?: number; afterReceipt?: number;
}) {
  const { runId, planId, project, env, waitSeconds = 0, afterReceipt } = input;
  const id = runId ?? planId;
  if (!id || (runId !== undefined && planId !== undefined) || (afterReceipt !== undefined && !runId)) {
    return commandError('VALIDATION', 'Choose one runId or one planId. Use afterReceipt only with a runId.', { agentInstruction: CORRECT_CALL });
  }
  const { runs, projects, environments } = ctx.repos;
  const selected = runs.findById(id);
  const owner = selected && projects.findById(selected.projectId);
  const target = selected && environments.findById(selected.environmentId);
  if (!selected || !owner || !target || target.projectId !== owner.id || (env !== undefined && target.name !== env)
    || (project !== undefined && ctx.resolveProject({ project, readOnly: 'identity' })?.id !== owner.id)) {
    return commandError('NOT_FOUND', 'No local run matches that ID and scope.');
  }
  if (planId && selected.type !== 'plan') {
    return commandError('VALIDATION', 'Use runId to follow this run. planId selects the most recent apply of a saved plan.', { agentInstruction: CORRECT_CALL });
  }
  const scope = { project: owner.name, environment: target.name };
  let run = planId ? runs.latestApplyForPlan(selected) : selected;
  const initialCount = afterReceipt ?? run?.receipts.length;
  const initialStatus = run?.status;
  const deadline = performance.now() + waitSeconds * 1000;
  while (!run || (active(run) && run.status === initialStatus && run.receipts.length === initialCount)) {
    const left = deadline - performance.now();
    if (left <= 0) break;
    await new Promise(resolve => setTimeout(resolve, Math.min(left, 1000)));
    // Once an attempt exists, never switch to another attempt while waiting.
    if (!run) run = runs.latestApplyForPlan(selected);
    else {
      run = runs.findById(run.id);
      if (!run || run.projectId !== owner.id || run.environmentId !== target.id) {
        return commandError('NOT_FOUND', 'The selected run is no longer available in this scope.');
      }
    }
  }
  if (!run) return commandSuccess({ ...scope, status: 'no_apply_recorded' }, {
    hint: 'The outcome is unknown. The apply may have started elsewhere. Check the original command before considering a retry.',
  });
  const last = run.receipts.at(-1);
  const snapshot = {
    ...scope, runId: run.id, type: run.type, status: run.status,
    startedAt: run.startedAt?.toISOString() ?? null, completedAt: run.completedAt?.toISOString() ?? null,
    receiptCount: run.receipts.length,
    ...(last && { lastStep: { step: last.step, status: last.status, timestamp: last.timestamp } }),
  };
  if (active(run)) {
    const call = progressCall(run.id);
    return commandSuccess({
      ...snapshot, suggestedCall: { ...call, input: { ...call.input, afterReceipt: run.receipts.length, waitSeconds: 25 } },
    }, { hint: 'While the original command is active, wait for a recorded change. Do not restart it after a quiet interval.' });
  }
  if (run.status === 'succeeded') return commandSuccess(snapshot, {
    hint: run.type === 'plan' ? 'Planning finished. Use planId to follow an apply of this plan.' : 'This local run succeeded. Check the original command for any remaining work.',
  });
  return commandSuccess(snapshot, { agentInstruction: { action: 'stop_and_report',
    message: `This attempt ended with status ${run.status}. Waiting will not advance it. Inspect hv_runs action="get" runId="${run.id}" before deciding how to proceed. Do not retry automatically.`,
  } });
}
