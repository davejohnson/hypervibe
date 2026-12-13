import { RejectedCloudCredential } from '../domain/errors/rejected-cloud-credential.js';
import { redactCommandEnvelope, type CommandEnvelope } from './results.js';
import type { CommandContext } from './context.js';
import type { Project } from '../domain/entities/project.entity.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';
import { unknownSpend, type BillingReport } from '../domain/services/billing-report.js';
import type { CloudEngine } from './cloud-engines.js';
import { alarmReport, alarmsOff, unknownAlarms, type AlarmReport } from '../domain/services/alarm-report.js';
import { incidentEmailSuggestions, monitorsEnvironment } from '../domain/spec/runtime-observation.js';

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
  catch (error) { return unknownSpend(RejectedCloudCredential.reason(error, 'The cloud billing report could not be read. Access, reporting delays or a provider error may affect availability.')); }
  finally { clearTimeout(timer); }
}

/** Alarm state is read from the cloud each time it is asked for. Nothing is cached, and a failed read is never reported as quiet. */
async function environmentAlarms(engine: CloudEngine, ctx: CommandContext, project: Project, spec: ProjectSpec, name: string, environment: Environment | null): Promise<AlarmReport> {
  if (!monitorsEnvironment(spec.environments[name])) return alarmsOff();
  if (!environment || environment.platformBindings.provider !== engine.hostingProvider) return unknownAlarms('This environment has not been created yet. Run hv_plan and hv_apply.');
  if (!engine.readAlarms) return unknownAlarms('Hypervibe cannot read alarm state on this cloud yet.');
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<AlarmReport>(resolve => { timer = setTimeout(() => { resolve(unknownAlarms('The cloud alarm read timed out.')); controller.abort(); }, 8_000); });
  try { return await Promise.race([deadline, engine.readAlarms({ ctx, project, environment, spec, signal: controller.signal })]); }
  catch (error) { return unknownAlarms(RejectedCloudCredential.reason(error, 'The cloud alarms could not be read. Check the cloud connection and try again.')); }
  finally { clearTimeout(timer); }
}

/** Cost and workload readers are independent. Preserve billing evidence even if a workload read is blocked. */
export async function statusWithSpend(engine: CloudEngine, ctx: CommandContext, project: Project, spec: ProjectSpec, name: string, environment: Environment | null,
  observe: () => Promise<CommandEnvelope>): Promise<CommandEnvelope> {
  const [result, spend, alarms] = await Promise.all([observe(), environmentSpend(engine, ctx, project, spec, environment), environmentAlarms(engine, ctx, project, spec, name, environment)]);
  const desired = spec.environments[name]!;
  const suggestions = incidentEmailSuggestions(spec, name);
  if (suggestions.length && !result.error) result.warnings = [...(result.warnings ?? []), ...suggestions];
  const costs = { alarms, spend, costCoverage: 'Provider-attributed environment charges only. Shared and untagged charges are excluded.',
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
  if ('blocked' in context) return unknownSpend(context.credentialRejected ? context.blocked : 'The AWS billing account could not be verified.');
  if (context.environment.id !== environment.id || context.connection.accountId !== environment.platformBindings.projectId) return unknownSpend('The AWS billing account could not be verified.');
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
  return azureEnvironmentSpend(access.connection, environment.id, new Date(), fetch, signal, access.onCredentialRejected);
}

export async function awsAlarms({ ctx, project, environment, spec, signal }: SpendContext): Promise<AlarmReport> {
  const { resolveAwsEngineContext } = await import('./infrastructure-engine-aws.js');
  const context = await resolveAwsEngineContext(ctx, project, environment.name, spec, signal);
  if ('blocked' in context) return unknownAlarms(context.credentialRejected ? context.blocked : 'The AWS connection for this environment could not be verified.');
  if (context.environment.id !== environment.id) return unknownAlarms('The AWS connection for this environment could not be verified.');
  const { awsAlarmNames, readAwsAlarms } = await import('../adapters/providers/aws/aws-alarms.js');
  const names = awsAlarmNames(context.prefix, spec.environments[environment.name]!, { dedicated: context.shared.placement === 'dedicated' });
  if (!names.length) return alarmReport([], []);
  return alarmReport(names, await readAwsAlarms({ region: context.connection.region, credentials: context.credentials }, names, signal));
}

export async function azureAlarms({ project, environment, spec }: SpendContext): Promise<AlarmReport> {
  const { resolveAzureConnection } = await import('./infrastructure-engine-azure.js');
  const access = resolveAzureConnection(project);
  if ('blocked' in access || access.connection.subscriptionId !== environment.platformBindings.projectId
    || access.connection.resourceGroup !== environment.platformBindings.environmentId) return unknownAlarms('The Azure connection for this environment could not be verified.');
  const { readAzureAlarms } = await import('../adapters/providers/azure/azure-alarms.js');
  // An environment whose database is on the project's shared server also depends on that server's storage alarm.
  const desired = spec.environments[environment.name]!;
  const { azureBinding, azureEngineLayout } = await import('./infrastructure-engine-azure.js');
  const sharesServer = Boolean(desired.database) && azureBinding(environment).databasePlacement !== 'dedicated';
  const { own: read, shared } = await readAzureAlarms(access.tokens, { subscriptionId: access.connection.subscriptionId, resourceGroup: access.connection.resourceGroup, environmentId: environment.id,
    ...(sharesServer ? { sharedLabel: azureEngineLayout(project, environment.name, environment.id, access.connection).shared.label } : {}) });
  // One alarm per service, one for storage and one for errors in the logs. Fewer than that means some are not created yet.
  const services = Object.keys(desired.services).length;
  const expected = services + (services ? 1 : 0) + (Object.keys(desired.storage ?? {}).length ? 1 : 0);
  if (read.length < expected) return unknownAlarms(`Azure has ${read.length} of this environment's ${expected} alarms. Run hv_plan and hv_apply to create the rest.`);
  const all = [...read, ...shared];
  return alarmReport(all.map(alarm => alarm.name), all);
}

export async function gcpAlarms({ ctx, project, environment, spec }: SpendContext): Promise<AlarmReport> {
  const { resolveEngineContext } = await import('./infrastructure-engine.js');
  const context = await resolveEngineContext(ctx, project, spec, environment.name);
  if ('blocked' in context || context.environment.id !== environment.id) return unknownAlarms('The Google Cloud connection for this environment could not be verified.');
  const { readGcpAlarms } = await import('../adapters/providers/gcp/gcp-alarms.js');
  let read;
  try { read = await readGcpAlarms(await context.adapter.engineAccessToken(), { gcpProjectId: context.gcpProjectId, prefix: `${project.name} / ${environment.name} / ` }); }
  catch (error) {
    // The deployment identity is given read access to Cloud Monitoring by the same approval that creates the alarms.
    if (/HTTP 403/.test(error instanceof Error ? error.message : '')) return unknownAlarms('Hypervibe is not yet allowed to read alarms in this Google project. Run hv_launch and approve the monitoring change, which creates the alarms and grants that read access.');
    throw error;
  }
  // One alarm for each service, database, cache, queue and bucket.
  const desired = spec.environments[environment.name]!;
  const expected = Object.keys(desired.services).length + (desired.database ? 1 : 0) + (desired.cache ? 1 : 0)
    + Object.keys(desired.storage ?? {}).length + Object.keys(desired.queues ?? {}).length;
  if (read.length < expected) return unknownAlarms(`Google Cloud has ${read.length} of this environment's ${expected} alarms. Run hv_launch and approve the monitoring change to create the rest.`);
  return alarmReport(read.map(alarm => alarm.name), read);
}
