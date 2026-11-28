import type { Run } from '../domain/entities/run.entity.js';
import { storedAccess } from '../adapters/engine/opentofu/access-review.js';
import type { PlanAction } from '../domain/plan/plan.types.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';
import { secretServicesFor } from '../domain/services/secret-service-scope.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import { ConvergeExecutor } from '../domain/plan/converge.executor.js';
import type { CommandContext } from './context.js';
import type { Environment } from '../domain/entities/environment.entity.js';

function declaredAccess(spec: ProjectSpec, name: string) {
  const env = spec.environments[name];
  if (!env) return undefined;
  const secrets = Object.fromEntries(Object.entries(spec.secrets ?? {}).filter(([, item]) => item.environments.includes(name))
    .map(([key]) => [key, secretServicesFor(spec, name, key)]));
  return { endpoints: Object.entries(env.services).filter(([, service]) => service.workloadKind === 'web')
      .map(([service, config]) => ({ service, audience: config.public === false ? 'private' : 'public', applicationSignIn: 'unverified' })),
    storage: Object.entries(env.storage ?? {}).map(([bucket, config]) => ({ bucket, configuredConsumers: config.injectInto,
      effectiveReadWritePermissions: 'unverified' })), database: env.database ? { provider: env.database.provider,
      configuredAliases: Object.fromEntries(Object.entries(env.services).map(([service, config]) => [service, Object.keys(config.databaseEnvAliases ?? {})])),
      effectiveDatabaseGrants: 'unverified' } : undefined, secretReaders: secrets };
}

function accessFacts(actions: PlanAction[]) {
  return actions.flatMap(action => {
    return storedAccess(action.metadata?.access).map(fact => ({ resource: action.resource.name, ...fact }));
  });
}

export function ownerAccessReview(ctx: CommandContext, projectId: string, environment: Environment | null,
  spec: ProjectSpec, name: string, planned?: PlanAction[]) {
  const declared = declaredAccess(spec, name);
  const runs = environment?.projectId === projectId ? ctx.repos.runs.findByEnvironmentId(environment.id) : [];
  const executor = new ConvergeExecutor();
  function scopedPlan(id: unknown) {
    if (typeof id !== 'string') return;
    const loaded = executor.loadPlan(id);
    if (!('error' in loaded) && loaded.run.projectId === projectId && loaded.run.environmentId === environment?.id
      && loaded.document.environmentName === name && loaded.document.scope === 'infrastructure-engine') return loaded;
  }
  let latest: ReturnType<typeof scopedPlan>;
  let lastApplied: ReturnType<typeof scopedPlan>;
  let apply: Run | undefined;
  for (const run of runs) {
    if (!latest && run.type === 'plan') latest = scopedPlan(run.id);
    if (!apply && run.type === 'apply') {
      lastApplied = scopedPlan((run.plan as Record<string, unknown>).planRunId);
      if (lastApplied) apply = run;
    }
    if (latest && apply) break;
  }
  const beforeSpec = apply?.status === 'succeeded' && lastApplied
    ? new SpecStore().getRevision(projectId, lastApplied.document.specRevision) : undefined;
  const before = beforeSpec && declaredAccess(beforeSpec, name);
  const readers = declared?.secretReaders ?? {};
  const changes = before && [...new Set([...Object.keys(before.secretReaders), ...Object.keys(readers)])].flatMap(secret => {
    const previous = before.secretReaders[secret] ?? [];
    const current = readers[secret] ?? [];
    return previous.length === current.length && previous.every((v, i) => current[i] === v) ? [] : [{ name: secret, previous, current }];
  });
  return { declared: declared && { ...declared, secretReaders: Object.entries(readers).map(([name, services]) => ({ name, services })) }, secretReaderChangesSinceAppliedSpec: changes ?? null,
    plannedControls: planned && accessFacts(planned), lastCloudObservation: latest && { at: latest.run.createdAt.toISOString(),
      controls: accessFacts(latest.document.actions).map(({ resource, field, from }) => ({ resource, field, observed: from })) },
    latestApply: apply && { status: apply.status, at: apply.completedAt?.toISOString(),
      recordedControls: apply.status === 'succeeded' && lastApplied ? accessFacts(lastApplied.document.actions).map(({ resource, field, to }) => ({ resource, field, applied: to })) : undefined },
    evidence: 'Declared consumers describe intended wiring. Cloud observations come from the dated infrastructure plan. Provider-account grants, application sign-in and effective data permissions require separate evidence.' };
}
