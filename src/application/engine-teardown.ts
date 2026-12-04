import { engineSegmentOf, type EngineAuthentication, type EngineStateIdentity, type InfrastructureEngineBackend } from '../domain/ports/infrastructure-engine.port.js';
import type { OpenTofuEngine } from '../adapters/engine/opentofu/engine.js';
import type { PlanAction } from '../domain/plan/plan.types.js';
import type { CommandContext } from './context.js';
import type { Environment } from '../domain/entities/environment.entity.js';

type TeardownPlan = { actions: PlanAction[]; engine?: { planId: string; teardown?: boolean; teardownResourceIds?: string[] } };

export async function reviewedTeardownIds(ctx: CommandContext, document: TeardownPlan, engine: OpenTofuEngine,
  context: { state: EngineStateIdentity; auth: EngineAuthentication }, target: {
    backend: InfrastructureEngineBackend; provider: 'aws' | 'gcp'; account: string; region: string;
    types: readonly string[]; identify: (shown: unknown) => string[];
  }): Promise<Set<string> | { blocked: string }> {
  const ids = new Set(document.engine?.teardownResourceIds);
  if (!document.engine?.teardown) return ids;
  // Pre-upgrade attempts can already have erased these identities from both bindings and OpenTofu state.
  const { environmentId, projectId } = context.state;
  const legacy = ctx.repos.runs.unfinishedTeardowns(projectId, environmentId, target.provider, target.account, target.region)
    .map(run => run.plan as unknown as TeardownPlan);
  if (!document.engine.teardownResourceIds) legacy.push(document);
  for (const previous of legacy) {
    const planId = previous.engine?.planId;
    const segment = previous.actions.map(engineSegmentOf).find(item => item?.addresses.some(address => target.types.includes(address.split('.')[0]!)));
    if (!planId || !segment) continue;
    const retained = await engine.inspectReviewedPlan({ backend: target.backend, state: context.state, auth: context.auth, planId, segment, project: target.identify });
    if (!retained.ok) return { blocked: `Hypervibe needs the saved teardown plan ${planId} to verify which resources were removed. Retry from the computer holding that plan. ${retained.error}` };
    for (const id of retained.value) ids.add(id);
  }
  return ids;
}

export function boundTeardownIds(environment: Environment): string[] {
  const binding = environment.platformBindings.engine as { teardownResourceIds?: string[] } | undefined;
  return binding?.teardownResourceIds ?? [];
}

/** Survives an interrupted delete, until the final cleanup clears the environment's bindings. */
export function rememberTeardownIds(ctx: CommandContext, environmentId: string, ids: Set<string>) {
  if (!ids.size) return;
  const current = ctx.repos.environments.findById(environmentId)!;
  const binding = current.platformBindings.engine as Record<string, unknown> | undefined;
  ctx.repos.environments.updatePlatformBindings(current.id, { engine: { ...binding, teardownResourceIds: [...new Set([...boundTeardownIds(current), ...ids])] } });
}
