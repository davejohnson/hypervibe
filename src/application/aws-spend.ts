import { isDeepStrictEqual } from 'node:util';
import { awsBillingReview, readAwsCostExplorer } from '../adapters/providers/aws/aws-cost-explorer.js';
import { awsBillingReadMetadata, type AwsBillingRead } from '../domain/plan/billing-read.contract.js';
import { billingReportSchema } from '../domain/services/billing-report.js';
import { z } from 'zod';
import type { CommandContext } from './context.js';
import type { EnginePlanParams } from './cloud-engines.js';
import { resolveAwsEngineContext } from './infrastructure-engine-aws.js';
import { executeSpendPlan, saveSpendPlan, type SpendApplyParams } from './spend-plan.js';

export const savedAwsReport = z.object({ review: awsBillingReadMetadata, report: billingReportSchema }).strict();

async function identify(ctx: CommandContext, params: EnginePlanParams, endExclusive: string) {
  const environment = ctx.repos.environments.findByProjectAndName(params.project.id, params.environmentName);
  if (environment?.platformBindings.provider !== 'aws') return;
  const context = await resolveAwsEngineContext(ctx, params.project, params.environmentName, params.spec);
  if ('blocked' in context || context.environment.id !== environment.id || environment.platformBindings.projectId !== context.connection.accountId) return;
  return { review: awsBillingReview(context.connection.accountId, environment.id, endExclusive), context };
}

export async function planAwsSpend(ctx: CommandContext, params: EnginePlanParams) {
  const today = new Date().toISOString().slice(0, 10);
  if (today.endsWith('-01')) return { blocked: 'There are no completed UTC usage days this month yet.' };
  const target = await identify(ctx, params, today);
  if (!target) return { blocked: 'A deployed environment and a matching AWS billing account are required for this spending report.' };
  const { review } = target;
  return saveSpendPlan(ctx, params, review, 'aws', `Read daily service costs on the primary AWS billing view of account ${review.accountId}, for hv-environment=${review.environmentId.toLowerCase()}, through the last completed UTC day before ${today}. Compare with last month. Up to ${review.maximumRequests} Cost Explorer requests at USD 0.01 each (USD 0.04 maximum).`);
}

export function applyAwsSpend(ctx: CommandContext, params: SpendApplyParams, reviewed: AwsBillingRead) {
  return executeSpendPlan(params, reviewed, async () => {
    const today = new Date().toISOString().slice(0, 10);
    if (today !== reviewed.endExclusive) return { success: false, status: 'blocked', message: 'The billing period advanced. Review a fresh spending report.' };
    const target = await identify(ctx, params, today);
    if (!target || !isDeepStrictEqual(reviewed, target.review)) return { success: false, status: 'blocked', message: 'The billing account, environment or query changed. Review a new spend plan.' };
    // Cost Explorer has no idempotency key. Reserve this paid read on the plan itself before the first network call.
    const run = ctx.repos.runs.findById(params.planId);
    if (!run || run.receipts.some(r => r.step === 'cost-explorer-submitted')) {
      return { success: false, status: 'blocked', message: 'This plan already submitted its Cost Explorer read. Check hv_status. A further paid request needs a new plan and approval.' };
    }
    if (!ctx.repos.runs.addReceipt(run.id, { step: 'cost-explorer-submitted', status: 'pending', timestamp: new Date().toISOString() })) {
      return { success: false, status: 'blocked', message: 'The billing read could not be recorded. Review a new spending report.' };
    }
    try {
      const report = await readAwsCostExplorer(reviewed, target.context.credentials);
      ctx.repos.environments.updatePlatformBindings(reviewed.environmentId, { awsBillingReport: savedAwsReport.parse({ review: reviewed, report }) });
      return { success: true, message: 'The approved Cost Explorer read completed. Its result is available in hv_status.', data: { report } };
    } catch {
      return { success: false, status: 'blocked', message: 'The billing report could not be collected. Check Cost Explorer access and activation of the environment cost allocation tag. A further paid read needs a new plan and approval.' };
    }
  });
}
