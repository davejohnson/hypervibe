import { gcpWorkloadLabel } from '../adapters/providers/gcp/tofu/gcp-engine.backend.js';
import type { PlanAction } from '../domain/plan/plan.types.js';
import type { CommandContext } from './context.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import type { EngineWorkloadBinding } from '../domain/ports/workload-diagnostics.port.js';
import { engineSegmentOf, type EngineAuthentication, type EngineStateIdentity, type InfrastructureEngineBackend } from '../domain/ports/infrastructure-engine.port.js';
import type { OpenTofuEngine } from '../adapters/engine/opentofu/engine.js';

export function retainedGoogleCallbackOwner(binding: { resourceUid?: string; environmentLabel?: string; releaseIdentityUnknown?: boolean },
  value: { uid?: string; name?: string; labels?: Record<string, string> }, fullName: string, logicalService: string): boolean {
  return Boolean(binding.resourceUid && !binding.releaseIdentityUnknown && binding.resourceUid === value.uid && value.name === fullName
    && (value.labels?.['hv-environment'] === undefined || value.labels['hv-environment'] === binding.environmentLabel)
    && value.labels?.['managed-by'] === 'hypervibe'
    && value.labels?.['hv-service'] === gcpWorkloadLabel(logicalService));
}

/** Project private retained state into non-secret diagnostic identities, even after a partial apply. */
export async function recordEngineWorkloadBindings(ctx: CommandContext, engine: Pick<OpenTofuEngine, 'inspectState'>, params: {
  environment: Environment; backend: InfrastructureEngineBackend; auth: EngineAuthentication; state: EngineStateIdentity;
  provider: string; projectId: string; environmentId: string;
  /** Present only after the full approved apply succeeds. A partial apply must keep recovery identities. */
  desiredServices?: string[];
  appliedActions?: PlanAction[];
  /** Native creation timestamps are available from the provider, outside the engine state projection. */
  readCreation?: (name: string, binding: EngineWorkloadBinding) => Promise<{ address: string; createdAt: string } | undefined>;
  project: (state: unknown) => Record<string, EngineWorkloadBinding>;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const inspected = await engine.inspectState({ backend: params.backend, auth: params.auth, state: params.state,
    configuration: { files: {}, resources: {} }, project: params.project });
  if (!inspected.ok) return { ok: false, error: 'Engine workload identities could not be read from retained state. Preserve state and run hv_plan and hv_apply again to repair diagnostic bindings.' };
  if (!inspected.present) return { ok: true }; // Local state absence is not provider absence.
  const creations = new Map<string, { address: string; createdAt: string }>();
  if (params.desiredServices && params.readCreation) {
    for (const [name, workload] of Object.entries(inspected.value)) {
      try {
        const identity = await params.readCreation(name, workload);
        if (identity) creations.set(name, identity);
      } catch {
        return { ok: false, error: `Hypervibe could not read the applied creation identity for ${name}. Check provider access, then review hv_plan and run hv_apply from the checkout holding its engine state.` };
      }
    }
  }
  const current = ctx.repos.environments.findById(params.environment.id) ?? params.environment;
  const bindings = current.platformBindings as Record<string, unknown>;
  const previous = { ...(bindings.services as Record<string, unknown> ?? {}) };
  for (const [name, workload] of Object.entries(inspected.value)) {
    const prior = previous[name] as Partial<EngineWorkloadBinding> | undefined;
    const priorCreation = prior?.serviceId === workload.serviceId ? prior.resourceCreatedAt : undefined;
    const identity = creations.get(name);
    if (!identity) {
      // A partial apply can update diagnostics but cannot authorize a new release identity.
      if (priorCreation) workload.resourceCreatedAt = priorCreation;
      continue;
    }
    if (priorCreation && priorCreation !== identity.createdAt) {
      const action = params.appliedActions?.find(action => action.id === `service:${name}`);
      const segment = action && engineSegmentOf(action);
      const operation = segment?.operations?.[identity.address]
        ?? (segment?.addresses.length === 1 && segment.addresses[0] === identity.address ? action?.type : undefined);
      if (operation !== 'create' && operation !== 'replace') return { ok: false, error: `The creation identity of ${name} changed outside the reviewed workload creation or replacement. Check the original workload and its engine state before deploying.` };
    }
    workload.resourceCreatedAt = identity.createdAt;
  }
  if (params.desiredServices && (bindings.engine as { kind?: string } | undefined)?.kind === 'opentofu'
    && bindings.provider === params.provider && bindings.projectId === params.projectId && bindings.environmentId === params.environmentId) {
    const desired = new Set(params.desiredServices);
    for (const [name, value] of Object.entries(previous)) {
      if (desired.has(name) || !value || typeof value !== 'object') continue;
      const binding = value as Partial<EngineWorkloadBinding>;
      if (typeof binding.serviceId !== 'string') continue;
      const aws = params.provider === 'aws' && ['ecs-express', 'ecs-task', 'ecs-service'].includes(binding.resourceType ?? '')
        && binding.serviceId.startsWith(`arn:aws:ecs:${params.environmentId}:${params.projectId}:`);
      const azure = params.provider === 'azure' && ['container-app', 'container-job'].includes(binding.resourceType ?? '')
        && binding.serviceId.toLowerCase().startsWith(`/subscriptions/${params.projectId}/resourceGroups/${params.environmentId}/providers/Microsoft.App/`.toLowerCase());
      if (aws || azure) delete previous[name];
    }
  }
  ctx.repos.environments.updatePlatformBindings(current.id, { provider: params.provider, projectId: params.projectId, environmentId: params.environmentId,
    engine: { ...(bindings.engine as Record<string, unknown> ?? {}), kind: 'opentofu' },
    // Preserve recovery identities when a failed/partial state read lacks a workload.
    services: { ...previous, ...inspected.value } });
  return { ok: true };
}
