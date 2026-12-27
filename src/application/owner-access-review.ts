import { storedAccess } from '../domain/plan/access-review.js';
import type { PlanAction } from '../domain/plan/plan.types.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';
import { resolveEnvironmentWorkloadAccess } from '../domain/services/workload-access.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import { ConvergeExecutor } from '../domain/plan/converge.executor.js';
import type { CommandContext } from './context.js';
import type { Environment } from '../domain/entities/environment.entity.js';

function declaredAccess(spec: ProjectSpec, name: string) {
  const env = spec.environments[name];
  if (!env) return undefined;
  const access = resolveEnvironmentWorkloadAccess(spec, name);
  const secrets = Object.fromEntries(
    Object.entries(access.secretReaders).map(([key, readers]) => [key, [...readers]] as const)
  );
  return { endpoints: Object.entries(env.services).filter(([, service]) => service.workloadKind === 'web')
      .map(([service, config]) => ({ service, audience: config.public === false ? 'private' : 'public', applicationSignIn: 'unverified' })),
    storage: Object.entries(env.storage ?? {}).map(([bucket, config]) => ({ bucket, configuredConsumers: config.injectInto,
      effectiveReadWritePermissions: 'unverified' })), database: env.database ? { provider: env.database.provider,
      configuredAliases: Object.fromEntries(Object.entries(env.services).map(([service, config]) => [service, Object.keys(config.databaseEnvAliases ?? {})])),
      effectiveDatabaseGrants: 'unverified' } : undefined, secretReaders: secrets };
}

function secretReadersFromDocument(document: Record<string, unknown>, name: string): Record<string, string[]> | undefined {
  const environments = document.environments;
  if (!environments || typeof environments !== 'object' || Array.isArray(environments)) return undefined;
  const env = (environments as Record<string, unknown>)[name];
  if (!env || typeof env !== 'object' || Array.isArray(env)) return undefined;
  const services = (env as Record<string, unknown>).services;
  if (!services || typeof services !== 'object' || Array.isArray(services)) return undefined;
  const allServices = Object.keys(services).sort();
  const secrets = document.secrets;
  if (secrets === undefined) return {};
  if (!secrets || typeof secrets !== 'object' || Array.isArray(secrets)) return undefined;
  const readers: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(secrets as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const item = value as Record<string, unknown>;
    const targets = item.environments;
    if (targets === undefined) continue;
    if (!Array.isArray(targets) || !targets.every((entry): entry is string => typeof entry === 'string')) return undefined;
    if (!targets.includes(name)) continue;
    const named = item.services;
    if (named !== undefined && (!Array.isArray(named) || !named.every((entry): entry is string => typeof entry === 'string'))) return undefined;
    readers[key] = (named ? allServices.filter(service => named.includes(service)) : allServices).sort();
  }
  return readers;
}

function accessFacts(actions: PlanAction[]) {
  return actions.flatMap(action => {
    return storedAccess(action.metadata?.access).map(fact => ({ resource: action.resource.name, ...fact }));
  });
}

export function ownerAccessReview(ctx: CommandContext, projectId: string, environment: Environment | null,
  spec: ProjectSpec, name: string, planned?: PlanAction[]) {
  const declared = declaredAccess(spec, name);
  const history = environment?.projectId === projectId
    ? ctx.repos.runs.infrastructureAccessHistory(projectId, environment.id, name) : undefined;
  const executor = new ConvergeExecutor();
  function document(id: unknown) {
    if (typeof id !== 'string') return;
    const loaded = executor.loadPlan(id);
    if (!('error' in loaded)) return loaded;
  }
  const latest = document(history?.planId);
  const applied = document((history?.successful?.plan as { planRunId?: unknown } | undefined)?.planRunId);
  const prior = applied ? new SpecStore().getHistoricalRevision(projectId, applied.document.specRevision) : undefined;
  const beforeReaders = prior?.status === 'parsed'
    ? declaredAccess(prior.spec, name)?.secretReaders
    : prior?.status === 'legacy'
      ? secretReadersFromDocument(prior.document, name)
      : undefined;
  const readers = declared?.secretReaders ?? {};
  const changes = beforeReaders && [...new Set([...Object.keys(beforeReaders), ...Object.keys(readers)])].flatMap(secret => {
    const previous = beforeReaders[secret] ?? [];
    const current = readers[secret] ?? [];
    return previous.length === current.length && previous.every((v, i) => current[i] === v) ? [] : [{ name: secret, previous, current }];
  });
  return { declared: declared && { ...declared, secretReaders: Object.entries(readers).map(([name, services]) => ({ name, services })) }, secretReaderChangesSinceAppliedSpec: changes ?? null,
    plannedControls: planned && accessFacts(planned), lastCloudObservation: latest && { at: latest.run.createdAt.toISOString(),
      controls: accessFacts(latest.document.actions).map(({ resource, field, from }) => ({ resource, field, observed: from })) },
    latestApply: history?.latest && { status: history.latest.status, at: history.latest.completedAt?.toISOString() },
    lastSuccessfulApply: applied && { at: history?.successful?.completedAt?.toISOString(),
      recordedControls: accessFacts(applied.document.actions).map(({ resource, field, to }) => ({ resource, field, applied: to })) },
    evidence: 'Declared consumers describe intended wiring. Cloud observations come from the dated infrastructure plan. Provider-account grants, application sign-in and effective data permissions require separate evidence.' };
}

/** Only differences relevant to the approval, with cloud settings and declared readers kept distinct. */
export function accessChangesForApproval(review: ReturnType<typeof ownerAccessReview>) {
  const plannedControls = review.plannedControls?.filter(control => control.from !== control.to);
  const readers = review.secretReaderChangesSinceAppliedSpec;
  if (!plannedControls?.length && !readers?.length) return {};
  return { accessChanges: {
    ...(plannedControls?.length && { plannedControls }),
    ...(readers?.length && { secretReaderChangesSinceAppliedSpec: readers }),
  } };
}
