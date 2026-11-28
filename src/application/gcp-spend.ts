import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { GcpBillingExportReader } from '../adapters/providers/gcp/gcp-billing-export.js';
import { billingReadMetadata, type BillingRead } from '../domain/plan/billing-read.contract.js';
import { executeSpendPlan, saveSpendPlan, type SpendApplyParams } from './spend-plan.js';
import { billingReportSchema, unknownSpend, type BillingReport } from '../domain/services/billing-report.js';
import type { CommandContext } from './context.js';
import type { EnginePlanParams } from './cloud-engines.js';
import type { SpendContext } from './environment-spend.js';
import { resolveEngineContext } from './infrastructure-engine.js';

const savedReport = z.object({ review: billingReadMetadata, report: billingReportSchema }).strict();

export function gcpSpend({ environment, spec }: SpendContext): Promise<BillingReport> {
  const source = spec.environments[environment.name]?.billingExport;
  let result: BillingReport = unknownSpend('Google Cloud Budgets returns warning settings. To read actual charges, select an existing native BigQuery billingExport.');
  if (source) {
    const parsed = savedReport.safeParse(environment.platformBindings.billingReport);
    const saved = parsed.data;
    result = saved && saved.review.projectId === environment.platformBindings.projectId && saved.review.environmentId === environment.id
      && saved.review.table === source.table && saved.review.endExclusive.slice(0, 7) === new Date().toISOString().slice(0, 7)
      ? saved.report : unknownSpend('No current-month report from this billing export is available. Review a capped query with hv_plan scope="spend".');
  }
  return Promise.resolve(result);
}

async function identify(ctx: CommandContext, params: EnginePlanParams, endExclusive: string) {
  const { spec, environmentName, project } = params;
  const selected = spec.environments[environmentName];
  const source = selected?.billingExport;
  const environment = ctx.repos.environments.findByProjectAndName(project.id, environmentName);
  if (!source || selected.hosting.provider !== 'cloudrun' || !environment || environment.platformBindings.provider !== 'cloudrun') {
    throw new Error('Select an existing native billingExport for a deployed Google environment.');
  }
  const context = await resolveEngineContext(ctx, project, spec, environmentName);
  if ('blocked' in context || context.environment.id !== environment.id || environment.platformBindings.projectId !== context.gcpProjectId) {
    throw new Error('The environment billing project does not match the current cloud connection.');
  }
  const reader = new GcpBillingExportReader(await context.adapter.engineAccessToken());
  const review = await reader.identify(source, context.gcpProjectId, environment.id, endExclusive);
  return { review, reader, environment };
}

export async function planGcpSpend(ctx: CommandContext, params: EnginePlanParams, today = new Date().toISOString().slice(0, 10)) {
  if (today.endsWith('-01')) return { blocked: 'There are no completed UTC usage days in the new month yet.' };
  try {
    const { review, reader } = await identify(ctx, params, today);
    const estimate = await reader.preview(review);
    return saveSpendPlan(ctx, params, review, 'gcp', `Read tagged charges from ${review.table} for ${params.environmentName} in ${review.projectId}, through the last completed UTC day before ${today}. Compare against the prior month. BigQuery will run one on-demand query in ${review.location}, estimated at ${estimate} bytes with a hard cap of ${review.maximumBytesBilled} billed bytes. On-demand scan pricing applies. An account that disallows the override will refuse the query.`);
  } catch (error) {
    return { blocked: error instanceof Error && error.name === 'BillingExportError' ? error.message :
      'The billing export preview could not verify the table, its linked billing account, read permissions or scan cap. Check the existing native export and the connected deployment identity’s access.' };
  }
}

export async function applyGcpSpend(ctx: CommandContext, params: SpendApplyParams, reviewed: BillingRead) {
  return executeSpendPlan(params, reviewed, async () => {
    try {
      const { review, reader, environment } = await identify(ctx, params, reviewed.endExclusive);
      if (!isDeepStrictEqual(reviewed, review)) return { success: false, status: 'blocked', message: 'The billing query, source table or environment changed. Review a new spend plan.' };
      const read = await reader.read(review, params.planId);
      if ('pending' in read) return { success: false, status: 'pending', message: 'The approved BigQuery job is still running. Reapply this same plan to collect its result.' };
      const previous = savedReport.safeParse(environment.platformBindings.billingReport).data;
      if (!previous || previous.review.table !== review.table || previous.review.endExclusive <= review.endExclusive) {
        ctx.repos.environments.updatePlatformBindings(environment.id, { billingReport: savedReport.parse({ review, report: read.report }) });
      }
      return { success: true, message: 'The approved billing query completed. Its dated result is available in hv_status.', data: { report: read.report } };
    } catch (error) {
      return { success: false, status: 'blocked', message: error instanceof Error && error.name === 'BillingExportError' ? error.message :
        'The reviewed billing query could not be verified. Reapply this same plan to check its job before starting another query.' };
    }
  });
}
