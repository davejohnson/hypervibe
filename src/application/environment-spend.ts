import type { CommandContext } from './context.js';
import type { Project } from '../domain/entities/project.entity.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';
import { unknownSpend, type BillingReport } from '../domain/services/billing-report.js';
import { cloudEngineFor } from './cloud-engines.js';

export interface SpendContext { ctx: CommandContext; project: Project; environment: Environment; spec: ProjectSpec }

export async function environmentSpend(ctx: CommandContext, project: Project, spec: ProjectSpec, environmentName: string, environment?: Environment | null): Promise<BillingReport> {
  const engine = cloudEngineFor(spec, environmentName);
  if (!engine || !environment || environment.platformBindings.provider !== engine.hostingProvider || !environment.platformBindings.projectId) {
    return unknownSpend('No verified cloud billing scope is bound to this environment.');
  }
  if (!engine.readSpend) return unknownSpend('This cloud connection has no spending reader.');
  try { return await engine.readSpend({ ctx, project, environment, spec }); }
  catch { return unknownSpend('The cloud billing report could not be read. Access, reporting delays or a provider error may affect availability.'); }
}

export async function awsSpend({ ctx, project, environment, spec }: SpendContext): Promise<BillingReport> {
  const { resolveAwsEngineContext } = await import('./infrastructure-engine-aws.js');
  const context = await resolveAwsEngineContext(ctx, project, environment.name, spec);
  if ('blocked' in context || context.environment.id !== environment.id) return unknownSpend('The AWS billing account could not be verified.');
  const { savedAwsReport } = await import('./aws-spend.js');
  const saved = savedAwsReport.safeParse(environment.platformBindings.awsBillingReport).data;
  if (saved && saved.review.accountId === context.connection.accountId && saved.review.environmentId === environment.id
    && saved.review.endExclusive.slice(0, 7) === new Date().toISOString().slice(0, 7)) return saved.report;
  const { readAwsBudget } = await import('../adapters/providers/aws/aws-environment-spend.js');
  return readAwsBudget(context.connection.accountId, context.prefix, environment.id, context.credentials);
}

export async function azureSpend({ project, environment }: SpendContext): Promise<BillingReport> {
  const { resolveAzureConnection } = await import('./infrastructure-engine-azure.js');
  const access = resolveAzureConnection(project);
  if ('blocked' in access || access.connection.subscriptionId !== environment.platformBindings.projectId
    || access.connection.resourceGroup !== environment.platformBindings.environmentId) return unknownSpend('The Azure connection does not match the saved billing scope.');
  const { azureEnvironmentSpend } = await import('../adapters/providers/azure/azure-environment-spend.js');
  return azureEnvironmentSpend(access.connection, environment.id);
}
