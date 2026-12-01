import { redactCommandEnvelope, type CommandEnvelope } from './results.js';
import type { CommandContext } from './context.js';
import type { Project } from '../domain/entities/project.entity.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';
import { unknownSpend, type BillingReport } from '../domain/services/billing-report.js';
import type { CloudEngine } from './cloud-engines.js';

export interface SpendContext { ctx: CommandContext; project: Project; environment: Environment; spec: ProjectSpec; signal: AbortSignal }

async function environmentSpend(engine: CloudEngine, ctx: CommandContext, project: Project, spec: ProjectSpec, environment: Environment | null): Promise<BillingReport> {
  if (!environment || environment.platformBindings.provider !== engine.hostingProvider || !environment.platformBindings.projectId) {
    return unknownSpend('No verified cloud billing scope is bound to this environment.');
  }
  if (!engine.readSpend) return unknownSpend('This cloud connection has no spending reader.');
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<BillingReport>(resolve => {
    timer = setTimeout(() => {
      resolve({ state: 'unknown', checkedAt: new Date().toISOString(), reason: 'The cloud billing read timed out.' });
      controller.abort();
    }, 3_000);
  });
  try { return await Promise.race([deadline, engine.readSpend({ ctx, project, environment, spec, signal: controller.signal })]); }
  catch { return unknownSpend('The cloud billing report could not be read. Access, reporting delays or a provider error may affect availability.'); }
  finally { clearTimeout(timer); }
}

/** Cost and workload readers are independent. Preserve billing evidence even if a workload read is blocked. */
export async function statusWithSpend(engine: CloudEngine, ctx: CommandContext, project: Project, spec: ProjectSpec, name: string, environment: Environment | null,
  observe: () => Promise<CommandEnvelope>): Promise<CommandEnvelope> {
  const [result, spend] = await Promise.all([observe(), environmentSpend(engine, ctx, project, spec, environment)]);
  const desired = spec.environments[name]!;
  const costs = { spend, costCoverage: 'Provider-attributed environment charges only. Shared and untagged charges are excluded.',
    ...(desired.spendWarning ? { requestedSpendWarning: engine.costReview(desired, name, spec).warning } : {}) };
  return redactCommandEnvelope(result.error
    ? { ...result, error: { ...result.error, details: { ...costs, ...result.error.details as object } } }
    : { ...result, data: { ...costs, ...result.data as object } });
}

export async function awsSpend({ ctx, project, environment, spec, signal }: SpendContext): Promise<BillingReport> {
  const { resolveAwsEngineTarget, resolveAwsEngineContext } = await import('./infrastructure-engine-aws.js');
  const { savedAwsReport } = await import('./aws-spend.js');
  const saved = savedAwsReport.safeParse(environment.platformBindings.awsBillingReport).data;
  const today = new Date().toISOString().slice(0, 10);
  if (saved?.report.state === 'reported' && saved.review.endExclusive === today
    && saved.review.accountId === environment.platformBindings.projectId && saved.review.environmentId === environment.id) {
    const target = resolveAwsEngineTarget(ctx, project, environment.name, spec);
    if ('blocked' in target || target.environment.id !== environment.id || target.connection.accountId !== saved.review.accountId) {
      return unknownSpend('The AWS billing account could not be verified.');
    }
    return saved.report;
  }
  const context = await resolveAwsEngineContext(ctx, project, environment.name, spec, signal);
  if ('blocked' in context || context.environment.id !== environment.id || context.connection.accountId !== environment.platformBindings.projectId) return unknownSpend('The AWS billing account could not be verified.');
  const { readAwsBudget } = await import('../adapters/providers/aws/aws-environment-spend.js');
  try { return await readAwsBudget(context.connection.accountId, context.prefix, environment.id, context.credentials, signal); }
  catch (error) {
    // AWS spend is read from the budget behind the monthly warning. With none set, "the budget does not exist" is the
    // expected answer, not a failed read (observed live on 2026-12-01).
    if ((error as { name?: string }).name === 'NotFoundException' && !spec.environments[environment.name]?.spendWarning) {
      return unknownSpend('AWS reports this environment\'s spend through its monthly spend warning, and none is set. Add a monthly spend warning to see spend here.');
    }
    throw error;
  }
}

export async function azureSpend({ project, environment, signal }: SpendContext): Promise<BillingReport> {
  const { resolveAzureConnection } = await import('./infrastructure-engine-azure.js');
  const access = resolveAzureConnection(project);
  if ('blocked' in access || access.connection.subscriptionId !== environment.platformBindings.projectId
    || access.connection.resourceGroup !== environment.platformBindings.environmentId) return unknownSpend('The Azure connection does not match the saved billing scope.');
  const { azureEnvironmentSpend } = await import('../adapters/providers/azure/azure-environment-spend.js');
  return azureEnvironmentSpend(access.connection, environment.id, new Date(), fetch, signal);
}
