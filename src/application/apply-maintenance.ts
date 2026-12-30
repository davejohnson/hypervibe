import type { Project } from '../domain/entities/project.entity.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import type { ActionResult } from '../domain/plan/converge.executor.js';
import type { PlanAction } from '../domain/plan/plan.types.js';
import {
  supportsEdgeMaintenance,
  supportsEdgeTraffic,
  supportsWorkloadMaintenance,
  type MaintenanceEdgeBinding,
  type MaintenanceEdgeObservation,
  type MaintenanceWorkloadSnapshot,
} from '../domain/ports/maintenance.port.js';
import type { IProviderAdapter } from '../domain/ports/provider.port.js';
import type { EnvironmentSpec } from '../domain/spec/spec.schema.js';
import { acquireManagedDatabaseAccess } from '../domain/services/database-access.service.js';
import { resolveCloudflareEdgeTransportThroughRegistry } from '../domain/registry/cloudflare-integration.registry.js';
import {
  observeEnvironmentMaintenance,
  maintenanceWorkloadsRestored,
  maintenanceMode,
  maintenanceModeChanged,
  maintenanceTransitionChanged,
  parseEnvironmentMaintenanceBinding,
  type EnvironmentMaintenanceBinding,
} from '../domain/services/environment-maintenance.service.js';
import {
  MAINTENANCE_OPERATIONS,
  isMaintenanceAction,
} from '../domain/services/maintenance-plan.service.js';
import { setPostgresWriteFence } from '../domain/services/postgres-maintenance.service.js';
import type { CommandContext } from './context.js';

function stringField(action: PlanAction, key: string): string | undefined {
  const value = action.metadata?.[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Cloudflare spreads a new route or script across its network over a few seconds, so the first public
 * read after a write can still show the old answer. Read again for a short while before calling the
 * change unverified; only a missing marker is waited for, never a changed route or a refused read.
 */
export const edgeSettle = { attempts: 12, pauseMs: 5000 };
async function settled(observe: () => Promise<MaintenanceEdgeObservation>): Promise<MaintenanceEdgeObservation> {
  let seen = await observe();
  for (let attempt = 0; attempt < edgeSettle.attempts && seen.state === 'unknown'
    && (seen.reason === 'maintenance_edge_marker_unverified' || seen.reason === 'traffic_edge_marker_unverified'); attempt++) {
    await new Promise(resolve => setTimeout(resolve, edgeSettle.pauseMs));
    seen = await observe();
  }
  return seen;
}

function blocked(message: string, error: string): ActionResult {
  return { success: false, status: 'blocked', message, error };
}

function saveBinding(
  ctx: CommandContext,
  environment: Environment,
  binding: EnvironmentMaintenanceBinding | undefined
): Environment {
  const platformBindings = { ...environment.platformBindings };
  if (binding) platformBindings.maintenance = binding as unknown as Record<string, unknown>;
  else delete platformBindings.maintenance;
  return ctx.repos.environments.update(environment.id, { platformBindings }) ?? {
    ...environment,
    platformBindings,
  };
}

async function hostingAdapter(params: {
  ctx: CommandContext;
  project: Project;
  environmentSpec: EnvironmentSpec;
}): Promise<IProviderAdapter | null> {
  const result = await params.ctx.adapterFactory.getProviderAdapter(
    params.environmentSpec.hosting.provider,
    params.project
  );
  if (!result.success || !result.adapter) return null;
  const adapter = result.adapter as IProviderAdapter;
  await adapter.configureTarget?.({ region: params.environmentSpec.hosting.region });
  return adapter;
}

export async function applyMaintenanceAction(params: {
  ctx: CommandContext;
  project: Project;
  environmentName: string;
  environmentSpec: EnvironmentSpec;
  action: PlanAction;
}): Promise<ActionResult | null> {
  if (!isMaintenanceAction(params.action)) return null;
  if (params.action.type === 'noop') {
    return { success: true, message: 'Maintenance action requires no changes.', data: { applied: 0, skipped: 1 } };
  }
  if (params.action.type !== 'update' || stringField(params.action, 'environmentName') !== params.environmentName) {
    return blocked('Maintenance action target changed', 'Re-plan the exact environment before changing maintenance.');
  }
  let environment = params.ctx.repos.environments.findByProjectAndName(
    params.project.id,
    params.environmentName
  );
  if (!environment) {
    return blocked('Maintenance environment is not tracked', 'Re-run hv_plan after the environment binding exists.');
  }
  const operation = params.action.metadata?.operation;
  const currentBinding = parseEnvironmentMaintenanceBinding(environment);
  const mode = maintenanceMode(params.environmentSpec, currentBinding);
  if (maintenanceModeChanged(params.environmentSpec, currentBinding)) {
    return blocked('Maintenance mode changed while the app is paused', 'Resume using the saved maintenance mode before selecting a different mode.');
  }
  if (params.environmentSpec.maintenance?.enabled !== true && (params.environmentSpec.domainTarget || currentBinding?.pendingEdge)) {
    return blocked('Traffic switching must be resolved before restoring the original app', 'Reconcile the pending route first, then remove the target selection before resuming the original app.');
  }

  if (operation === MAINTENANCE_OPERATIONS.edgeRoute) {
    const hostname = stringField(params.action, 'hostname');
    const destination = params.environmentSpec.domainTarget;
    if (mode !== 'application' || params.environmentSpec.maintenance?.enabled !== true
      || params.environmentSpec.maintenance.page !== 'off' || !hostname || hostname !== params.environmentSpec.domain
      || params.action.resource.provider !== 'cloudflare' || params.action.resource.name !== hostname
      || params.action.requiresConfirm !== true || params.action.billable !== true
      || destination?.environment !== stringField(params.action, 'targetEnvironment')
      || destination?.service !== stringField(params.action, 'targetService') || !currentBinding?.edge) {
      return blocked('Traffic destination changed', 'Keep the original app paused and re-plan the exact replacement destination.');
    }
    const result = await resolveCloudflareEdgeTransportThroughRegistry(hostname);
    const sourceAdapter = await hostingAdapter(params);
    if ('error' in result || !supportsEdgeTraffic(result.transport) || !sourceAdapter) {
      return blocked('Traffic switching is unavailable', 'error' in result && result.pluginMissing
        ? result.error
        : 'The source hosting connection and owned Cloudflare route must both be available.');
    }
    const edgeAdapter = result.transport;
    const fresh = await observeEnvironmentMaintenance({ project: params.project, environment,
      environmentSpec: params.environmentSpec, hostingAdapter: sourceAdapter });
    const target = fresh.routing?.target;
    if (fresh.edge.state !== 'active' || !fresh.edge.markerVerified
      || Object.values(fresh.workloads).some(workload => workload.state !== 'suspended')
      || fresh.routing?.state !== 'ready' || !target
      || target.origin !== stringField(params.action, 'origin')
      || target.targetFingerprint !== stringField(params.action, 'targetFingerprint')
      || maintenanceTransitionChanged(params.environmentSpec, currentBinding, target)) {
      return blocked('Traffic switch is not ready', 'The original workloads must remain paused and the exact replacement must still be healthy.');
    }
    let proposed: MaintenanceEdgeBinding;
    try {
      proposed = await edgeAdapter.prepareTrafficEdge(hostname, target, currentBinding.edge);
    } catch {
      return blocked('Traffic route could not be verified', 'The exact owned route must be verified before switching traffic.');
    }
    environment = saveBinding(params.ctx, environment, { ...currentBinding, mode, state: 'entering',
      pendingEdge: proposed, updatedAt: new Date().toISOString() });
    const receipt = await edgeAdapter.ensureTrafficEdge(hostname, target, proposed);
    if (!receipt.success) return blocked('Traffic switch was not verified', receipt.error ?? receipt.message);
    const verified = await settled(() => edgeAdapter.observeTrafficEdge(hostname, target, proposed));
    if (verified.state !== 'active' || !verified.markerVerified) {
      return blocked('Traffic switch is still being verified', 'The proposed route is saved. Re-plan to reconcile this same destination.');
    }
    saveBinding(params.ctx, environment, { ...currentBinding, mode, state: 'entering', edge: proposed,
      pendingEdge: undefined, updatedAt: new Date().toISOString() });
    return { success: true, message: 'Public traffic now reaches the replacement; the original app remains paused.', data: receipt.data };
  }

  if (
    operation === MAINTENANCE_OPERATIONS.edgeEnable
    || operation === MAINTENANCE_OPERATIONS.edgeDisable
  ) {
    const hostname = stringField(params.action, 'hostname');
    if (!hostname || hostname !== params.environmentSpec.domain) {
      return blocked('Maintenance edge target changed', 'The reviewed hostname no longer matches desired state.');
    }
    const result = await resolveCloudflareEdgeTransportThroughRegistry(hostname);
    if ('error' in result || !supportsEdgeMaintenance(result.transport)) {
      return blocked('Cloudflare maintenance edge is unavailable', 'error' in result && result.pluginMissing
        ? result.error
        : 'Connect Cloudflare with Workers Scripts and Workers Routes write access, then re-run hv_plan.');
    }
    const edgeAdapter = result.transport;
    if (operation === MAINTENANCE_OPERATIONS.edgeEnable) {
      const contentHash = edgeAdapter.maintenanceContentHash?.(hostname);
      if (!contentHash) return blocked('Maintenance edge content is unavailable', 'The connected Cloudflare adapter cannot produce the reviewed maintenance marker.');
      if (currentBinding?.pendingEdge && params.environmentSpec.maintenance?.page === 'off') {
        return blocked('A previous traffic switch still needs verification', 'Reconcile that exact destination before changing the maintenance page.');
      }
      // Keep an uncertain traffic update until a page overwrite is acknowledged.
      // The old page may still be visible while that traffic update propagates;
      // replacing its journal with the page would let a retry trust stale output.
      if (currentBinding?.edge && !currentBinding.pendingEdge?.origin) {
        const { origin: _origin, targetFingerprint: _targetFingerprint, ...prior } = currentBinding.edge;
        environment = saveBinding(params.ctx, environment, { ...currentBinding, mode, state: 'entering',
          pendingEdge: { ...prior, contentHash }, updatedAt: new Date().toISOString() });
      }
      const appName = params.project.name.replace(/[-_]+/g, ' ').replace(/\b\w/g, (char) => char.toUpperCase());
      const receipt = await edgeAdapter.ensureMaintenanceEdge(hostname, contentHash, currentBinding?.edge, { appName });
      if (!receipt.success) {
        return blocked('Maintenance edge was not enabled', receipt.error ?? receipt.message);
      }
      const edge = (receipt.data?.binding ?? null) as MaintenanceEdgeBinding | null;
      if (!edge?.routeId || !edge.scriptName || !edge.contentHash) {
        return blocked('Maintenance edge binding was not returned', 'Cloudflare mutation completed without a durable route/script identity.');
      }
      environment = saveBinding(params.ctx, environment, {
        ...currentBinding,
        state: 'entering',
        mode,
        edge,
        pendingEdge: undefined,
        updatedAt: new Date().toISOString(),
      });
      const verified = await settled(() => edgeAdapter.observeMaintenanceEdge(hostname, edge));
      if (verified.state !== 'active' || !verified.markerVerified) {
        return blocked(
          'Maintenance edge marker was not verified',
          'The durable Cloudflare route/script binding was saved for a safe retry, but public traffic did not yet return the reviewed 503 marker.'
        );
      }
      return { success: true, message: receipt.message, data: receipt.data };
    }
    if (!currentBinding?.edge) {
      return blocked('Maintenance edge binding is missing', 'Hypervibe will not remove an unbound Cloudflare Worker route.');
    }
    const exitAdapter = await hostingAdapter(params);
    if (!exitAdapter) {
      return blocked('Hosting provider maintenance is unavailable', 'Normal workload state cannot be verified before removing the maintenance edge.');
    }
    const exitObservation = await observeEnvironmentMaintenance({
      project: params.project,
      environment,
      environmentSpec: params.environmentSpec,
      hostingAdapter: exitAdapter,
    });
    if (
      !maintenanceWorkloadsRestored(exitObservation.workloads, currentBinding)
      || !['unfenced', 'not-applicable', ...(mode === 'application' ? ['unmanaged'] : [])].includes(exitObservation.database.state)
    ) {
      return blocked(
        'Maintenance edge removal preconditions changed',
        'Every workload must match its pre-maintenance state and PostgreSQL must be unfenced before the edge can be removed.'
      );
    }
    const receipt = await edgeAdapter.removeMaintenanceEdge(currentBinding.edge);
    if (!receipt.success) return blocked('Maintenance edge was not removed', receipt.error ?? receipt.message);
    const { edge: _removed, ...remaining } = currentBinding;
    saveBinding(params.ctx, environment, {
      ...remaining,
      state: 'exiting',
      updatedAt: new Date().toISOString(),
    });
    return { success: true, message: receipt.message, data: receipt.data };
  }

  const adapter = await hostingAdapter(params);
  if (!adapter) {
    return blocked('Hosting provider maintenance is unavailable', `No connected ${params.environmentSpec.hosting.provider} adapter is available.`);
  }

  if (
    operation === MAINTENANCE_OPERATIONS.workloadSuspend
    || operation === MAINTENANCE_OPERATIONS.workloadResume
  ) {
    if (!supportsWorkloadMaintenance(adapter)) {
      return blocked(
        'Hosting provider cannot prove workload suspension',
        `${params.environmentSpec.hosting.provider} does not implement reversible maintenance for every workload type.`
      );
    }
    const serviceName = stringField(params.action, 'serviceName');
    const serviceId = stringField(params.action, 'serviceId');
    const workloadKind = stringField(params.action, 'workloadKind') as MaintenanceWorkloadSnapshot['workloadKind'] | undefined;
    const serviceSpec = serviceName ? params.environmentSpec.services[serviceName] : undefined;
    if (!serviceName || !serviceId || !workloadKind || serviceSpec?.workloadKind !== workloadKind) {
      return blocked('Maintenance workload target changed', 'The reviewed service identity or workload kind no longer matches desired state.');
    }
    if (operation === MAINTENANCE_OPERATIONS.workloadSuspend) {
      const fresh = await observeEnvironmentMaintenance({
        project: params.project,
        environment,
        environmentSpec: params.environmentSpec,
        hostingAdapter: adapter,
      });
      if (fresh.edge.state !== 'active' || !fresh.edge.markerVerified) {
        return blocked(`Cannot suspend ${serviceName}`, 'The public maintenance marker is not currently provider-verified.');
      }
      const snapshots = { ...(currentBinding?.workloads ?? {}) };
      for (const [name, spec] of Object.entries(params.environmentSpec.services)) {
        const observed = fresh.workloads[name];
        if (
          !observed
          || observed.state === 'unknown'
          || !observed.serviceId
          || observed.workloadKind !== spec.workloadKind
        ) {
          return blocked(
            `Cannot suspend ${serviceName}`,
            `The provider could not prove the current state and identity of workload ${name}.`
          );
        }
        if (!snapshots[name]) {
          if (observed.state === 'suspended') {
            return blocked(
              `Cannot adopt suspended workload ${name}`,
              'The exact pre-maintenance restoration state is not bound locally.'
            );
          }
          snapshots[name] = {
            ...observed,
            workloadKind: spec.workloadKind,
            wasRunning: observed.wasRunning ?? observed.state === 'running',
          };
        }
      }
      const observed = fresh.workloads[serviceName];
      if (observed?.serviceId !== serviceId) {
        return blocked(
          `Cannot suspend ${serviceName}`,
          'The reviewed service identity no longer matches provider observation.'
        );
      }
      const rank = (kind: string): number => kind === 'cron' ? 0 : kind === 'worker' ? 1 : 2;
      const earlier = Object.entries(params.environmentSpec.services)
        .filter(([name, spec]) => name !== serviceName && rank(spec.workloadKind) < rank(workloadKind));
      if (earlier.some(([name]) => fresh.workloads[name]?.state !== 'suspended')) {
        return blocked(`Cannot suspend ${serviceName}`, 'An earlier workload suspension stage is no longer provider-verified.');
      }
      const snapshot = snapshots[serviceName]!;
      // The restore point predates maintenance. A later release on that service
      // may be stopped only by a plan reviewed for its own deployment identity.
      const deploymentId = stringField(params.action, 'deploymentId');
      const environmentId = stringField(params.action, 'providerEnvironmentId');
      if (deploymentId && (params.environmentSpec.hosting.provider !== 'railway' || !environmentId
        || observed.environmentId !== environmentId || snapshot.serviceId !== serviceId
        || (snapshot.environmentId && snapshot.environmentId !== environmentId)
        || (observed.state === 'running' && observed.deploymentId !== deploymentId))) {
        return blocked(`Cannot suspend ${serviceName}`, 'The reviewed deployment or environment changed. Preview the current workload again.');
      }
      environment = saveBinding(params.ctx, environment, {
        ...currentBinding,
        state: 'entering',
        mode,
        workloads: snapshots,
        updatedAt: new Date().toISOString(),
      });
      const receipt = await adapter.suspendMaintenanceWorkload(environment,
        deploymentId ? { ...snapshot, deploymentId, environmentId } : snapshot);
      return receipt.success
        ? { success: true, message: receipt.message, data: receipt.data }
        : blocked(`Failed to suspend ${serviceName}`, receipt.error ?? receipt.message);
    }
    const snapshot = currentBinding?.workloads?.[serviceName];
    if (!snapshot || snapshot.serviceId !== serviceId || snapshot.workloadKind !== workloadKind) {
      return blocked(`Cannot restore ${serviceName}`, 'The exact pre-maintenance workload snapshot is missing or changed.');
    }
    const fresh = await observeEnvironmentMaintenance({
      project: params.project,
      environment,
      environmentSpec: params.environmentSpec,
      hostingAdapter: adapter,
    });
    if (fresh.edge.state !== 'active' || !fresh.edge.markerVerified) {
      return blocked(`Cannot restore ${serviceName}`, 'The public maintenance marker must remain active until every workload is restored.');
    }
    const receipt = await adapter.resumeMaintenanceWorkload(environment, snapshot);
    if (!receipt.success) return blocked(`Failed to restore ${serviceName}`, receipt.error ?? receipt.message);
    saveBinding(params.ctx, environment, {
      ...currentBinding,
      state: 'exiting',
      workloads: currentBinding?.workloads,
      updatedAt: new Date().toISOString(),
    });
    return { success: true, message: receipt.message, data: receipt.data };
  }

  if (
    operation === MAINTENANCE_OPERATIONS.databaseFence
    || operation === MAINTENANCE_OPERATIONS.databaseUnfence
  ) {
    if (mode !== 'data') return blocked('Database changes are outside this application pause', 'Application maintenance leaves database access and data unchanged.');
    const enabling = operation === MAINTENANCE_OPERATIONS.databaseFence;
    const fresh = await observeEnvironmentMaintenance({
      project: params.project,
      environment,
      environmentSpec: params.environmentSpec,
      hostingAdapter: adapter,
    });
    if (
      fresh.edge.state !== 'active'
      || !fresh.edge.markerVerified
      || Object.values(fresh.workloads).some((workload) => workload.state !== 'suspended')
    ) {
      return blocked('Database fence preconditions changed', 'The edge and every workload must remain provider-verified before the database fence changes.');
    }
    const access = await acquireManagedDatabaseAccess(params.project, environment);
    if (!access.ok) {
      return blocked('Managed PostgreSQL access is unavailable', access.error);
    }
    let result;
    try {
      result = await access.lease.withConnection((connectionUrl) =>
        setPostgresWriteFence(connectionUrl, enabling)
      );
    } finally {
      await access.lease.release();
    }
    const expected = enabling ? 'fenced' : 'unfenced';
    if (result.state !== expected) {
      return blocked('PostgreSQL write fence was not verified', 'A fresh database session did not observe the reviewed fence state.');
    }
    saveBinding(params.ctx, environment, {
      ...currentBinding,
      state: enabling ? 'entering' : 'exiting',
      database: enabling ? { fenced: true } : { fenced: false },
      updatedAt: new Date().toISOString(),
    });
    return {
      success: true,
      message: enabling ? 'Enabled and verified PostgreSQL write fence' : 'Removed and verified PostgreSQL write fence',
      data: { applied: 1, skipped: 0, state: result.state },
    };
  }

  if (
    operation === MAINTENANCE_OPERATIONS.verifyEnter
    || operation === MAINTENANCE_OPERATIONS.verifyExit
  ) {
    const observation = await observeEnvironmentMaintenance({
      project: params.project,
      environment,
      environmentSpec: params.environmentSpec,
      hostingAdapter: adapter,
    });
    const entering = operation === MAINTENANCE_OPERATIONS.verifyEnter;
    if (observation.state !== (entering ? 'active' : 'inactive')) {
      return blocked(
        'Maintenance boundary verification is incomplete',
        `Observed state is ${observation.state} at stage ${observation.stage}; no transition marker was finalized.`
      );
    }
    if (entering) {
      const pending = currentBinding?.pendingEdge;
      if (pending && observation.edge.contentHash !== pending.contentHash) {
        return blocked('A previous traffic update is still unresolved', 'Re-plan and apply the maintenance page update before finalizing this pause.');
      }
      const completedEdge = pending && observation.edge.contentHash === pending.contentHash ? pending : currentBinding?.edge;
      saveBinding(params.ctx, environment, {
        ...currentBinding,
        state: 'active',
        edge: completedEdge,
        pendingEdge: undefined,
        updatedAt: new Date().toISOString(),
      });
    } else {
      saveBinding(params.ctx, environment, undefined);
    }
    return {
      success: true,
      message: entering
        ? mode === 'application'
          ? observation.page === 'off' ? 'Public traffic reaches the replacement; the original app remains paused.'
            : 'The app is paused and the maintenance page is active. Database and bucket access are unchanged.'
          : `Maintenance is active and provider-verified for ${params.environmentName}`
        : `Maintenance is inactive and normal operation is restored for ${params.environmentName}`,
      data: { applied: 1, skipped: 0, state: observation.state, stage: observation.stage },
    };
  }

  return blocked('Unknown maintenance operation', 'Re-run hv_plan with the current Hypervibe version.');
}
