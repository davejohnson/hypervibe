import { engineBucketName } from '../domain/services/resource-names.js';
import { hostingWorkloadTarget, type WorkloadAddress } from '../domain/ports/hosting.port.js';
import { gcpDatabaseLocation, gcpDatabaseOnSharedServer, gcpDatabasePlanBlocker, type GcpDatabaseBinding } from '../domain/services/gcp-database-location.js';
import { pubsubQueueResourceIds } from '../domain/services/queue-env.js';
import { buildGcpPreparationConfiguration } from '../adapters/providers/gcp/tofu/gcp-setup.backend.js';
import { buildGcpObservationDashboard, type GcpMetricTarget } from '../adapters/providers/gcp/tofu/gcp-observer-dashboard.config.js';
import type { EnvironmentSpec } from '../domain/spec/spec.schema.js';
import type { PlanAction } from '../domain/plan/plan.types.js';
import { monitoringReviewReason, type MonitoringAccessFact, type MonitoringOperationFact, type MonitoringReviewFacts } from '../domain/plan/plan-review-facts.js';
import {
  authorizationPlanId,
  isConfirmedAuthorization,
} from '../domain/plan/setup-authorization.js';
import type { ActionResult } from '../domain/plan/converge.executor.js';
import { resolveLaunchSetupAuthorization } from './setup-authorization.js';
import { isDeepStrictEqual } from 'node:util';
import { disableGcpObserverConfiguration, observerKey, retainObserverRemovals } from '../adapters/providers/gcp/tofu/gcp-observer.config.js';
import { getDefaultAdminAccessToken } from '../domain/services/cloud-prepare.execute.js';
import { getCloudPreparation } from '../domain/services/cloud-prepare.js';
import { GCP_ALARM_READER_ROLE } from '../adapters/providers/gcp/gcp-alarms.js';
import { getGcpProjectSetupContribution, runGcpProjectSetup } from '../domain/services/gcp-project-setup.service.js';
import { monitorsEnvironment, type MonitoredGcpService } from '../domain/spec/runtime-observation.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';
import type { Project } from '../domain/entities/project.entity.js';
import type { CommandContext } from './context.js';
import type { LaunchResult } from './launch.js';

interface Setup { project: Project; spec: ProjectSpec; environmentName: string; approveAccess?: string[]; browserAccess?: string; gcpSetupPlanId?: string }

function appliedGcpMetricTargets(env: EnvironmentSpec, name: string, scope: Record<string, unknown>, project: string, region: string, environmentId: string) {
  const engine = scope.engine as (GcpDatabaseBinding & { cache?: { instanceName?: string }; storage?: string[]; queues?: string[] }) | undefined;
  const targets: GcpMetricTarget[] = [];
  const need = (native: string | undefined, field: string) => {
    if (!native || !/^[a-zA-Z0-9_.-]+$/.test(native)) throw new Error('Apply the native identity for ' + field + ' before planning its monitoring.');
    return native;
  };
  if (env.database && !env.database.hostEnvironment && !engine?.database?.hostEnvironment) {
    const db = gcpDatabaseLocation(project, engine);
    if (!db) throw new Error('Apply the Cloud SQL database before planning its monitoring.');
    const blocked = gcpDatabasePlanBlocker(project, engine, environmentId);
    if (blocked) throw new Error(blocked);
    targets.push({ kind: 'database', name: 'postgres', native: need(db.instanceName, 'Cloud SQL'), region: db.region ?? region,
      ...(gcpDatabaseOnSharedServer(engine) && { tenantDatabase: need(db.databaseName, 'the shared PostgreSQL database') }) });
  }
  if (env.cache) targets.push({ kind: 'cache', name: 'redis', native: need(engine?.cache?.instanceName, 'Memorystore Redis'), region });
  for (const bucket of Object.keys(env.storage ?? {}).sort()) {
    const native = engine?.storage?.includes(bucket) ? engineBucketName(project, name, bucket) : undefined;
    targets.push({ kind: 'storage', name: bucket, native: need(native, 'Cloud Storage ' + bucket), region });
  }
  for (const queue of Object.keys(env.queues ?? {}).sort()) {
    const id = engine?.queues?.includes(queue) ? pubsubQueueResourceIds({ name, platformBindings: { projectId: project } }, queue, project).subscriptionId : undefined;
    targets.push({ kind: 'queue', name: queue, native: need(id, 'Pub/Sub ' + queue), region });
  }
  return targets;
}

export function gcpObserverNeedsRevocation(projectId: string, name: string, scope?: Record<string, unknown>) {
  if (scope?.runtimeObserver || scope?.runtimeObserverSetupPending) return true;
  const target = scope?.projectId;
  if (typeof target !== 'string' || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(target)) return false;
  const key = observerKey(projectId, name);
  const saved = getGcpProjectSetupContribution(projectId, target, key);
  if (!saved) return false;
  const file = saved.files[key.replaceAll('_', '-') + '.tf.json'] as { resource?: { google_service_account?: Record<string, { disabled?: boolean }> } } | undefined;
  const dashboard = saved.files['observer-dashboard-' + key.replaceAll('_', '-') + '.tf.json'];
  // The read access given for alarms is removed with them, even after the alarms themselves are gone.
  const reads = Object.values(saved.files).some(document => Object.values((document as { resource?: Record<string, Record<string, { role?: string }>> }).resource?.google_project_iam_member ?? {})
    .some(member => member.role === GCP_ALARM_READER_ROLE));
  return Boolean(dashboard || reads || (file && file.resource?.google_service_account?.[key]?.disabled !== true) || scope?.runtimeObserver !== null);
}

/** Adds the resources of `extra` to `base`, file by file and type by type. Nothing in `base` is replaced by a different value. */
function withResources<T extends { files: Record<string, unknown>; resources: Record<string, unknown> }>(base: T, extra: T | undefined): T {
  if (!extra) return base;
  const files: Record<string, unknown> = { ...base.files };
  for (const [name, added] of Object.entries(extra.files)) {
    const existing = files[name] as { resource?: Record<string, Record<string, unknown>> } | undefined;
    const incoming = added as { resource?: Record<string, Record<string, unknown>> };
    if (!existing) { files[name] = added; continue; }
    if (!incoming.resource) continue;
    const resource: Record<string, Record<string, unknown>> = { ...existing.resource };
    for (const [type, entries] of Object.entries(incoming.resource ?? {})) resource[type] = { ...entries, ...resource[type] };
    files[name] = { ...existing, resource };
  }
  return { ...base, files, resources: { ...extra.resources, ...base.resources } };
}

/** Takes the alarm read grant out of a setup that no longer has alarms. Returns the addresses it removed. */
function withoutAlarmReader(config: { files: Record<string, unknown>; resources: Record<string, unknown> }): string[] {
  const removed: string[] = [];
  for (const document of Object.values(config.files)) {
    const members = (document as { resource?: Record<string, Record<string, { role?: string }>> }).resource?.google_project_iam_member;
    for (const [label, member] of Object.entries(members ?? {})) {
      if (member.role !== GCP_ALARM_READER_ROLE) continue;
      delete members![label];
      delete config.resources['google_project_iam_member.' + label];
      removed.push('google_project_iam_member.' + label);
    }
    if (members && !Object.keys(members).length) delete (document as { resource: Record<string, unknown> }).resource.google_project_iam_member;
  }
  return removed;
}

type SetupReview = Extract<LaunchResult, { status: 'needs_access' | 'blocked' }>;
export async function ensureGcpRuntimeObserver(ctx: CommandContext, params: Setup): Promise<SetupReview | undefined> {
  const { project, spec, environmentName } = params;
  const environment = ctx.repos.environments.findByProjectAndName(project.id, environmentName);
  const env = spec.environments[environmentName]!;
  const scope = environment?.platformBindings;
  const disappeared = params.gcpSetupPlanId ? { status: 'blocked' as const, message: 'The saved monitoring target changed. Run hv_plan again.' } : undefined;
  const monitored = monitorsEnvironment(env);
  const alarmServices = Boolean(env.alarms && Object.keys(env.services).length);
  const hasNativeTargets = env.database || env.cache || Object.keys(env.storage ?? {}).length || Object.keys(env.queues ?? {}).length || alarmServices;
  if ((!monitored || !hasNativeTargets) && !scope?.projectId && !scope?.runtimeObserver && !scope?.runtimeObserverSetupPending) return disappeared;
  const gcpProject = scope?.projectId;
  if (!environment || !scope || typeof gcpProject !== 'string' || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(gcpProject)
    || scope.provider !== 'cloudrun' || (env.hosting.gcpProjectId && env.hosting.gcpProjectId !== gcpProject)) {
    if (!monitored && !scope?.runtimeObserver) return disappeared;
    return { status: 'blocked', message: 'Cloud Monitoring alarms need the applied Google Cloud project and workload bindings. Review and apply the environment infrastructure first.' };
  }
  const key = observerKey(project.id, environmentName);
  const previous = getGcpProjectSetupContribution(project.id, gcpProject, key);
  if (!monitored && !previous) {
    if (scope.runtimeObserver) return { status: 'blocked', message: 'The legacy observer binding has no matching Google setup record. Restore the project setup state before removing access.' };
    return disappeared;
  }
  let config;
  const binding = null;
  let access: string[];
  let readerGrants: string[] = [];
  const monitoringSummary: string[] = [];
  const monitoringAccess: MonitoringAccessFact[] = [];
  const monitoringIncidentEmails: string[] = [];
  const monitoringHttpErrors: string[] = [];
  const monitoringWorkerMemory: string[] = [];
  const monitoringResources: string[] = [];
  const region = scope.environmentId;
  if (typeof region !== 'string' || !/^[a-z0-9-]+$/.test(region) || (env.hosting.region && env.hosting.region !== region)) throw new Error('The monitoring region does not match the applied Google environment.');
  const targets = monitored ? appliedGcpMetricTargets(env, environmentName, scope, gcpProject, region, environment.id) : [];
  const appliedServices = (): Record<string, MonitoredGcpService> => {
    const resources = scope.services as Record<string, WorkloadAddress> | undefined;
    const services: Record<string, MonitoredGcpService> = {};
    for (const [name, service] of Object.entries(env.services)) {
      const kind = service.workloadKind ?? 'web';
      const target = hostingWorkloadTarget(resources?.[name]);
      if (!target || (kind === 'cron') !== (target.kind === 'jobs') || !/^[a-z][a-z0-9-]{0,62}$/.test(target.resource)) {
        throw new Error('Monitoring needs an applied Cloud Run workload identity for ' + name + '. Apply the environment first.');
      }
      const { kind: collection, resource: short } = target;
      services[name] = { workloadKind: kind, region, serviceId: `projects/${gcpProject}/locations/${region}/${collection}/${short}` };
    }
    return services;
  };
  // hv_status reads alarm state as the deployment identity, which otherwise cannot see Cloud Monitoring.
  const prepared = monitored && project.policies ? getCloudPreparation(project, 'cloudrun', gcpProject) ?? getCloudPreparation(project, 'cloudrun') : undefined;
  const reader = prepared?.gcpProjectId === gcpProject ? prepared.deployServiceAccountEmail : undefined;
  const prepare = (deploy: string, grantRoles: string[]) => buildGcpPreparationConfiguration({
    gcpProjectId: gcpProject, deployServiceAccountEmail: deploy, enableApis: ['monitoring.googleapis.com'], grantRoles, runtimeGrantRoles: [], runtimeServiceAccountGrantRoles: [] });
  const readerAccess = reader ? [`Grant ${reader} ${GCP_ALARM_READER_ROLE}, read-only, so hv_status can read the state of these alert policies.`] : [];
  if (monitored && (targets.length || alarmServices)) {
    // An earlier observer is switched off cleanly; the alarm read grant is added beside whatever that leaves.
    const base = withResources(previous ? disableGcpObserverConfiguration(previous, key) : prepare('', []), reader ? prepare(reader, [GCP_ALARM_READER_ROLE]) : undefined);
    const services = alarmServices ? appliedServices() : {};
    const pools = Object.keys(services).filter(name => services[name]?.serviceId.includes('/workerPools/'));
    const dashboard = buildGcpObservationDashboard({ repository: project.name, environmentName, services,
      gcp: { projectId: gcpProject }, alarmEmail: env.alarmEmail }, key, targets);
    config = { files: { ...base.files, ...dashboard.files }, resources: { ...base.resources, ...dashboard.resources } };
    if (alarmServices) {
      monitoringSummary.push('Set up the Cloud Monitoring dashboard and one alert policy per service, database, cache, queue and bucket.', 'No GitHub repository is used.');
    } else {
      monitoringSummary.push('Reconcile native Cloud Monitoring charts and alert policies.', 'No GitHub collector is needed for this resource-only environment.');
    }
    if (env.alarmEmail) {
      monitoringIncidentEmails.push(`Google Cloud will email ${Array.isArray(env.alarmEmail) ? env.alarmEmail.join(', ') : env.alarmEmail} when metric incidents open and close in ${environmentName}.`);
      monitoringHttpErrors.push('HTTP alerts require at least three server errors in five minutes per service.');
    } else {
      monitoringSummary.push('Dashboard only.');
      monitoringIncidentEmails.push('No incident emails will be sent.');
    }
    if (pools.length) {
      monitoringWorkerMemory.push(`Monitor out-of-memory events with a separate log alert for each worker pool (${pools.join(', ')}).`);
      if (env.alarmEmail) {
        monitoringWorkerMemory.push('Repeat events can send another email every five minutes, up to 20 notifications per day per pool.', 'No closing email is sent for log alerts.');
      }
    }
    if (reader) monitoringAccess.push({ kind: 'viewer-grant', account: reader });
    if (scope.runtimeObserver) monitoringAccess.push({ kind: 'note', text: 'Revoke legacy workload collector access and disable its identity.' });
    access = [alarmServices ? 'Set up the Cloud Monitoring dashboard and one alert policy per service, database, cache, queue and bucket. No GitHub repository is used.'
      : 'Reconcile native Cloud Monitoring charts and alert policies. No GitHub collector is needed for this resource-only environment.',
      env.alarmEmail ? `Google Cloud will email ${Array.isArray(env.alarmEmail) ? env.alarmEmail.join(', ') : env.alarmEmail} when metric incidents open and close in ${environmentName}. HTTP alerts require at least three server errors in five minutes per service.`
        : 'Dashboard only. No incident emails will be sent.',
      ...(pools.length ? [`Monitor out-of-memory events with a separate log alert for each worker pool (${pools.join(', ')}).`
        + (env.alarmEmail ? ' Repeat events can send another email every five minutes, up to 20 notifications per day per pool. No closing email is sent for log alerts.' : '')] : []),
      ...readerAccess,
      ...(scope.runtimeObserver ? ['Revoke legacy workload collector access and disable its identity.'] : [])];
  } else {
    if (!previous) return disappeared;
    config = disableGcpObserverConfiguration(previous, key);
    readerGrants = withoutAlarmReader(config);
    if (readerGrants.length) monitoringAccess.push({ kind: 'note', text: 'Remove the read-only Cloud Monitoring access given to the deployment identity for these alarms.' });
    monitoringAccess.push(
      { kind: 'note', text: 'Revoke impersonation and all legacy observer log and execution grants.' },
      { kind: 'note', text: 'Disable the dedicated identity, pool and provider.' },
    );
    monitoringSummary.push('Remove the monitoring dashboard and alert policies.');
    access = [...(readerGrants.length ? ['Remove the read-only Cloud Monitoring access given to the deployment identity for these alarms.'] : []), 'Revoke impersonation and all legacy observer log and execution grants. Disable the dedicated identity, pool and provider. Remove the monitoring dashboard and alert policies.'];
  }
  for (const t of targets) {
    const line = `Monitor ${t.kind} ${t.name} (${t.native}) in Google project ${gcpProject}.`;
    access.push(line);
    monitoringResources.push(line);
  }
  for (const t of targets) {
    if (!t.tenantDatabase) continue;
    const deadlocks = 'Monitor deadlocks for PostgreSQL database ' + t.tenantDatabase + ' on ' + t.native + '.';
    const cpu = 'Its server CPU is shared across tenants.';
    access.push(`${deadlocks} ${cpu}`);
    monitoringResources.push(deadlocks, cpu);
  }
  const monitoringReviewBase: Omit<MonitoringReviewFacts, 'operations' | 'administratorApply' | 'explainsCost' | 'cost'> = {
    summary: monitoringSummary,
    setup: [],
    access: monitoringAccess,
    incidentEmails: monitoringIncidentEmails,
    httpErrors: monitoringHttpErrors,
    workerMemory: monitoringWorkerMemory,
    resources: monitoringResources,
  };
  const allowDestroyAddresses = retainObserverRemovals(config, previous, key, readerGrants);
  if (!monitored && scope.runtimeObserver === null && !scope.runtimeObserverSetupPending && isDeepStrictEqual(config, previous)) return disappeared;
  const authorization = resolveLaunchSetupAuthorization(params, 'runtime-observer');
  const confirm = isConfirmedAuthorization(authorization);
  if (confirm && !authorizationPlanId(authorization)) return { status: 'blocked', message: 'Confirm runtime monitoring with the gcpSetupPlanId from its saved access preview.' };
  const token = await getDefaultAdminAccessToken();
  // The setup manifest is written before native apply. A failed reactivation must still be revocable even if the
  // last published binding was null. Record the in-flight operation without changing the exported identity.
  if (confirm && scope.runtimeObserver === null) ctx.repos.environments.updatePlatformBindings(environment.id, { runtimeObserverSetupPending: true });
  const result = await runGcpProjectSetup({ projectId: project.id, projectName: project.name, gcpProjectId: gcpProject,
    contribution: { id: key, configuration: config }, auth: { env: { GOOGLE_OAUTH_ACCESS_TOKEN: token }, redact: [token] },
    runtimeObservationAccess: access, allowDestroyAddresses, authorization, authorizationPolicy: 'plan_bound' });
  if (!result.success) return { status: 'blocked', message: result.error ?? 'Google runtime observer setup did not complete.' };
  const applied = result.actions?.every(action => action.type === 'noop') && isDeepStrictEqual(previous, config) && !scope.runtimeObserverSetupPending && isDeepStrictEqual(scope.runtimeObserver, binding);
  if (!confirm && !applied) return {
    status: 'needs_access', accessId: 'runtime-observer', cloudTarget: { provider: 'gcp', projectId: gcpProject }, access: access.join(' '), grants: { gcpProjectId: gcpProject, access, planId: result.planId, htmlPath: result.htmlPath, actions: result.actions, monitoringReviewBase },
    confirmationHint: `Review the observer setup. Approve runtime-observer with gcpSetupPlanId ${result.planId}.`,
  };
  if (confirm) ctx.repos.environments.updatePlatformBindings(environment.id, { runtimeObserver: binding, runtimeObserverSetupPending: false });
  return;
}

/** Infrastructure settles first. Only the following saved plan can authorize the exact project-owner changes. */
export async function planGcpRuntimeObserver(ctx: CommandContext, params: Setup): Promise<PlanAction | { blocked: string[] } | undefined> {
  // An hv_launch caller may also carry a prior approval. A plan always previews and cannot forward it.
  const { project, spec, environmentName } = params;
  const review = await ensureGcpRuntimeObserver(ctx, { project, spec, environmentName });
  if (!review) return;
  if (review.status === 'blocked') return { blocked: [review.message] };
  const { planId, gcpProjectId, actions, htmlPath, monitoringReviewBase } = review.grants;
  if (typeof planId !== 'string' || typeof gcpProjectId !== 'string' || !Array.isArray(actions)) {
    return { blocked: ['The project monitoring review did not return a saved native plan. Run hv_plan again.'] };
  }
  const changes = (actions as PlanAction[]).filter(action => action.type !== 'noop');
  const operations: MonitoringOperationFact[] = changes.flatMap(action =>
    action.type === 'create' || action.type === 'update' || action.type === 'destroy' || action.type === 'replace'
      ? [{ verb: action.type, name: action.resource.name }] : []);
  const monitoringReview: MonitoringReviewFacts | undefined = monitoringReviewBase && typeof monitoringReviewBase === 'object'
    ? {
      ...(monitoringReviewBase as Omit<MonitoringReviewFacts, 'operations' | 'administratorApply' | 'explainsCost' | 'cost'>),
      cost: ['Operating native alert policies may incur charges.'],
      operations,
      administratorApply: true,
      explainsCost: true,
    } : undefined;
  return { id: 'gcp-monitoring:' + planId, type: 'update', resource: { kind: 'environment', name: params.environmentName, provider: 'gcp' },
    reason: monitoringReview
      ? monitoringReviewReason(monitoringReview)
      : [review.access, ...changes.map(a => a.type + ' ' + a.resource.name + '.'),
        'Apply the saved Google project setup with administrator access. Operating native alert policies may incur charges.'].join(' '),
    verified: true, requiresConfirm: true, billable: changes.some(a => a.billable),
    metadata: { operation: 'gcpRuntimeObserverSetup', gcpProjectId, setupPlanId: planId,
      ...(htmlPath ? { htmlPath } : {}), ...(monitoringReview ? { monitoringReview } : {}) } };
}

export async function applyGcpRuntimeObserver(ctx: CommandContext, params: Setup, action: PlanAction, confirmed: readonly string[]): Promise<ActionResult> {
  const id = action.metadata?.setupPlanId;
  if (typeof id !== 'string' || action.id !== 'gcp-monitoring:' + id || !confirmed.includes(action.id) || !action.requiresConfirm) {
    return { success: false, status: 'blocked', message: 'Approve the exact saved Google project monitoring action before applying it.' };
  }
  const result = await ensureGcpRuntimeObserver(ctx, { ...params, gcpSetupPlanId: id, approveAccess: ['runtime-observer'] });
  return result ? { success: false, status: 'blocked', message: result.status === 'blocked' ? result.message : result.access }
    : { success: true, message: 'Applied the reviewed Google project monitoring settings.' };
}
