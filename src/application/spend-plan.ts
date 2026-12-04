import { billingReadAction, billingReadId, type SpendReview } from '../domain/plan/billing-read.contract.js';
import { ConvergeExecutor, type ActionResult } from '../domain/plan/converge.executor.js';
import type { EnginePlanParams } from './cloud-engines.js';
import type { CommandContext } from './context.js';

export type SpendApplyParams = EnginePlanParams & { planId: string; confirmActions: string[] };
export type SpendPlanResult = { blocked: string } | { planId: string; action: { id: string; change: string }; confirmActions: string[] };
export function saveSpendPlan(ctx: CommandContext, params: EnginePlanParams, review: SpendReview, provider: 'aws' | 'gcp', reason: string): SpendPlanResult {
  const id = billingReadId(review);
  const action = billingReadAction.parse({ id, type: 'update', verified: true, requiresConfirm: true, billable: true,
    resource: { kind: 'environment', name: params.environmentName, provider }, metadata: review, reason });
  const run = ctx.repos.runs.create({ projectId: params.project.id, environmentId: review.environmentId, type: 'plan', plan: {
    kind: 'hv_plan', scope: 'spend', environmentName: params.environmentName, specRevision: params.specRevision,
    observedFingerprint: null, actions: [action], reviewConfirmActions: [id] } });
  ctx.repos.runs.updateStatus(run.id, 'succeeded');
  return { planId: run.id, confirmActions: [id], action: { id, change: action.reason } };
}

export async function executeSpendPlan(params: SpendApplyParams, reviewed: SpendReview, read: () => Promise<ActionResult>) {
  const executor = new ConvergeExecutor();
  const result = await executor.execute({ planRunId: params.planId, currentSpecRevision: params.specRevision, confirmActions: params.confirmActions,
    handler: async action => {
      if (action.id !== billingReadId(reviewed) || !params.confirmActions.includes(action.id)) {
        return { success: false, status: 'blocked', message: 'The exact billing read needs its own approval.' };
      }
      return read();
    } });
  return { kind: 'executed' as const, envName: params.environmentName, result, actionScopedWarnings: [] };
}
