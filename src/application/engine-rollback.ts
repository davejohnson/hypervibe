import { ConvergeExecutor, planRunDocumentSchema } from '../domain/plan/converge.executor.js';
import type { PlanAction } from '../domain/plan/plan.types.js';
import type { Project } from '../domain/entities/project.entity.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import type { EnvironmentSpec, ProjectSpec } from '../domain/spec/spec.schema.js';
import { SpecStore, type HistoricalSpecResult } from '../domain/spec/spec.store.js';
import { canonicalJsonSha256 } from '../lib/canonical-json.js';
import { cloudEngineFor } from './cloud-engines.js';
import type { CommandContext } from './context.js';
import type { EngineReleaseResult } from '../domain/ports/infrastructure-engine.port.js';
import { rollbackStatelessRelease, statelessReleaseSchema } from './stateless-rollback.js';
import { commandError, commandSuccess } from './results.js';

export interface RollbackWorkload { name: string; kind: 'web' | 'worker' | 'cron'; resource: string; image: string; resourceUid?: string; resourceCreatedAt?: string }
export interface EngineRollbackCandidate {
  commit: string;
  sourceRunId: string;
  /** Attempt start reported by GitHub, independent of the operator’s computer clock. */
  runStartedAt?: string;
  workloads: RollbackWorkload[];
  /** AWS builds a separate entrypoint-free image for some web workloads. */
  baseImage?: string;
  hasDockerfile?: boolean;
}
export interface EngineRollbackParams {
  project: Project; spec: ProjectSpec; environmentName: string; candidate: EngineRollbackCandidate;
}
export interface PreparedRollback {
  release(workload: RollbackWorkload): Promise<EngineReleaseResult>;
  /** Update the seed used to create new workloads only after the entire app switched. */
  completed?(): void;
}

export const immutableImage = /^[a-z0-9.-]+\/[a-z0-9./_-]+@sha256:[0-9a-f]{64}$/;
const dataNote = 'This restores application images using the current data and settings. Check that this commit can use the current schema. Hypervibe skips release commands; migrations built into application startup can still run.';

interface HistoricalEnvironmentView {
  hosting: { region?: string };
  services: Record<string, { startCommand?: string; workloadKind: RollbackWorkload['kind']; public?: boolean }>;
}

function historicalEnvironment(prior: HistoricalSpecResult, environmentName: string): HistoricalEnvironmentView | undefined {
  if (prior.status === 'parsed') return prior.spec.environments[environmentName];
  if (prior.status !== 'legacy') return undefined;
  const environments = prior.document.environments;
  if (!environments || typeof environments !== 'object' || Array.isArray(environments)) return undefined;
  const env = (environments as Record<string, unknown>)[environmentName];
  if (!env || typeof env !== 'object' || Array.isArray(env)) return undefined;
  const envObj = env as Record<string, unknown>;
  const hosting = envObj.hosting;
  if (!hosting || typeof hosting !== 'object' || Array.isArray(hosting)) return undefined;
  const region = (hosting as Record<string, unknown>).region;
  if (region !== undefined && typeof region !== 'string') return undefined;
  const servicesRaw = envObj.services;
  if (!servicesRaw || typeof servicesRaw !== 'object' || Array.isArray(servicesRaw)) return undefined;
  const services: HistoricalEnvironmentView['services'] = {};
  for (const [serviceName, value] of Object.entries(servicesRaw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const svc = value as Record<string, unknown>;
    const kind = svc.workloadKind ?? 'web';
    if (kind !== 'web' && kind !== 'worker' && kind !== 'cron') return undefined;
    if (svc.startCommand !== undefined && typeof svc.startCommand !== 'string') return undefined;
    if (svc.public !== undefined && typeof svc.public !== 'boolean') return undefined;
    services[serviceName] = {
      workloadKind: kind,
      ...(svc.startCommand !== undefined ? { startCommand: svc.startCommand } : {}),
      ...(svc.public !== undefined ? { public: svc.public } : {}),
    };
  }
  return { hosting: { ...(region !== undefined ? { region } : {}) }, services };
}

function historicalResource(provider: string, action: PlanAction, kind: RollbackWorkload['kind'], image: string, historical?: HistoricalEnvironmentView) {
  if (typeof action.metadata?.rollbackResource === 'string') return action.metadata.rollbackResource;
  const resource = action.metadata?.resource;
  if (typeof resource !== 'string') return;
  if (provider === 'azure') return resource;
  if (provider === 'gcp' && historical && typeof action.metadata?.gcpProjectId === 'string') {
    return `projects/${action.metadata.gcpProjectId}/locations/${historical.hosting.region ?? 'us-central1'}/${action.metadata.workloadKind}/${resource}`;
  }
  if (provider === 'aws') {
    // Older local plans recorded the scoped resource name and the exact ECR image.
    const registry = /^(\d{12})\.dkr\.ecr\.([a-z0-9-]+)\.amazonaws\.com\/([a-z0-9-]+)@/.exec(image);
    if (registry) return `arn:aws:ecs:${registry[2]}:${registry[1]}:${kind === 'cron' ? 'task-definition/' : 'service/' + registry[3] + '/'}${resource}`;
  }
}

function localCandidate(ctx: CommandContext, project: Project, environment: Environment, current: EnvironmentSpec, provider: string, commit: string) {
  const runs = ctx.repos.runs.findSuccessfulReleases(project.id, [environment.id]);
  const names = Object.keys(current.services).sort();
  for (const run of runs) {
    const planId = 'planRunId' in run.plan && run.plan.planRunId;
    const plan = typeof planId === 'string' ? ctx.repos.runs.findById(planId) : undefined;
    if (plan?.projectId !== project.id || plan.environmentId !== environment.id || plan.type !== 'plan') continue;
    const parsed = planRunDocumentSchema.safeParse(plan.plan);
    if (!parsed.success) continue;
    const document = parsed.data;
    const engine = document.engine as { release?: boolean; sourceCommit?: string } | undefined;
    if (document.environmentName !== environment.name || document.scope !== 'infrastructure-engine' || engine?.release !== true) continue;
    const actions = document.actions.filter(a => a.id.startsWith('release:'));
    if (!actions.length || actions.some(a => a.resource.provider !== provider || a.metadata?.operation !== 'engineImageRelease')) continue;
    // Before sourceCommit was structured on Google Cloud, every released workload recorded it in the saved plan.
    if (engine.sourceCommit !== undefined ? engine.sourceCommit !== commit :
        provider !== 'gcp' || !actions.every(a => a.reason.endsWith(` (${commit}) and release it to ${a.resource.name}; only the running image changes.`))) continue;
    if (actions.length !== names.length || !names.every(name => actions.some(a => a.id === 'release:' + name))) continue;
    const historical = historicalEnvironment(new SpecStore().getHistoricalRevision(project.id, document.specRevision), environment.name);
    const workloads: RollbackWorkload[] = [];
    for (const action of actions) {
      const name = action.resource.name;
      const previous = historical?.services[name];
      const currentService = current.services[name];
      if (!previous || !currentService || previous.startCommand !== currentService.startCommand
        || previous.workloadKind !== currentService.workloadKind || previous.public !== currentService.public) break;
      const kind = previous.workloadKind ?? 'web';
      const receipts = run.receipts.filter(r => r.step === action.id && r.status === 'success');
      const image = receipts.length === 1 && receipts[0]!.result?.imageUri;
      if (typeof image !== 'string' || !immutableImage.test(image)) break;
      const resource = historicalResource(provider, action, kind, image, historical);
      if (!resource) break;
      const evidence = receipts[0]!.result;
      const uid = evidence?.resourceUid ?? action.metadata?.resourceUid;
      const stateless = statelessReleaseSchema.safeParse(evidence?.rollback);
      const original = stateless.success && stateless.data;
      const originalCreation = original && original.provider === provider && original.service === name && original.serviceId === resource
        && original.commit === commit && original.image === image && original.specRevision === document.specRevision ? original.createdAt : undefined;
      const createdAt = evidence?.resourceCreatedAt ?? action.metadata?.resourceCreatedAt ?? originalCreation;
      if (provider === 'gcp' ? typeof uid !== 'string' || !uid : typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt))) break;
      workloads.push({ name, kind, resource, image, ...(typeof uid === 'string' ? { resourceUid: uid } : {}),
        ...(typeof createdAt === 'string' ? { resourceCreatedAt: createdAt } : {}) });
    }
    if (workloads.length !== names.length) continue;
    const build = run.receipts.find(r => r.step === 'build:image' && r.status === 'success')?.result;
    return { commit, sourceRunId: run.id, workloads, ...(typeof build?.imageUri === 'string' && immutableImage.test(build.imageUri) ? { baseImage: build.imageUri } : {}),
      ...(typeof build?.hasDockerfile === 'boolean' ? { hasDockerfile: build.hasDockerfile } : {}) } satisfies EngineRollbackCandidate;
  }
}

/**
 * Workloads are restored one at a time, so a rollback that stops early leaves some on the
 * earlier release and some on the later one. Name every workload, including those never reached.
 */
export function partialRollback(workloads: Pick<RollbackWorkload, 'name' | 'image'>[], results: Pick<EngineReleaseResult, 'service' | 'status' | 'imageUri'>[]) {
  const outcome = (name: string) => results.find(result => result.service === name);
  const restored = workloads.filter(w => outcome(w.name)?.status === 'released' && outcome(w.name)?.imageUri === w.image).map(w => w.name);
  const notAttempted = workloads.filter(w => !outcome(w.name)).map(w => w.name);
  const unverified = workloads.map(w => w.name).filter(name => !restored.includes(name) && !notAttempted.includes(name));
  if (!restored.length && !notAttempted.length) return { workloads: { restored, unverified, notAttempted } };
  const parts = [
    restored.length ? `Restored to the earlier release: ${restored.join(', ')}.` : '',
    unverified.length ? `Outcome not verified: ${unverified.join(', ')}.` : '',
    notAttempted.length ? `Not attempted, still on the release they had before: ${notAttempted.join(', ')}.` : '',
    restored.length ? 'The app may now be running two releases at once.' : '',
    unverified.length ? `Check ${unverified.join(', ')} with hv_status, then preview this rollback again to finish it.` : 'Preview this rollback again to finish it.',
  ];
  return { workloads: { restored, unverified, notAttempted }, message: parts.filter(Boolean).join(' ') };
}

/** Restores only the digests of an earlier successful release. Application data remains in its current stores. */
export async function rollbackEngineRelease(ctx: CommandContext, project: Project, environment: Environment, sha: string, preview: boolean) {
  const store = new SpecStore();
  const settings = store.getForInspection(project);
  const name = environment.name;
  const env = settings?.spec.environments[name];
  const engine = settings && cloudEngineFor(settings.spec, name);
  if (!engine || !env || !settings) return;
  const commit = sha.toLowerCase();
  let candidate = localCandidate(ctx, project, environment, env, engine.id, commit);
  const pushReleases = env.deploy?.strategy === 'branch' && Boolean(environment.platformBindings.engineCi || (environment.platformBindings.engine as { ci?: unknown } | undefined)?.ci);
  if (candidate && pushReleases) {
    const { ciReleaseInFlight } = await import('./engine-ci-rollback.js');
    const running = await ciReleaseInFlight(settings.spec, name);
    if (running) return commandError('VALIDATION', running.blocked);
  }
  if (!candidate && pushReleases) {
    const { ciRollbackCandidate } = await import('./engine-ci-rollback.js');
    const source = await ciRollbackCandidate(settings.spec, name, commit);
    if ('blocked' in source) return commandError('VALIDATION', source.blocked);
    candidate = source;
  }
  if (!candidate) return env.deploy?.strategy === 'branch' ? undefined :
    commandError('NOT_FOUND', 'No successful complete app release with matching workloads and immutable images was found for this commit in this environment.');
  if (env.deploy?.strategy === 'manual' && env.deploy.statelessRollback && engine.statelessRestore)
    return rollbackStatelessRelease(ctx, project, environment, candidate.sourceRunId, preview);
  const summary = { environment: name, sourceRunId: candidate.sourceRunId, rollbackToSha: commit, workloads: candidate.workloads, note: dataNote };
  if (preview) return commandSuccess({ ...summary, mode: 'preview', status: 'evidence-compatible', restoreVerified: false,
    unchecked: ['Current cloud targets, image availability and workload readiness'], mutationCounts: { providerWrites: 0, ciDispatches: 0 } });

  let prepared: PreparedRollback | undefined;
  const actions: PlanAction[] = candidate.workloads.map((workload, index) => ({
    id: 'restore:' + workload.name, type: 'update', verified: true, resource: { kind: 'service', name: workload.name, provider: engine.id },
    reason: `Restore ${workload.name} to the image released at ${commit}.`,
    metadata: { operation: 'restoreAppImage', commit, sourceRunId: candidate.sourceRunId, ...workload },
    ...(index ? { dependsOn: ['restore:' + candidate.workloads[index - 1]!.name] } : {}),
  }));
  const plan = ctx.repos.runs.create({ projectId: project.id, environmentId: environment.id, type: 'plan', plan: {
    kind: 'hv_plan', environmentName: name, specRevision: settings.revision, observedFingerprint: null, actions, warnings: [],
  } });
  ctx.repos.runs.updateStatus(plan.id, 'succeeded');
  const results: EngineReleaseResult[] = [];
  const execution = await new ConvergeExecutor().execute({ planRunId: plan.id, currentSpecRevision: settings.revision,
    handler: async action => {
      const index = actions.findIndex(expected => expected.id === action.id && canonicalJsonSha256(expected) === canonicalJsonSha256(action));
      if (index < 0 || store.getForInspection(project)?.revision !== settings.revision)
        return { success: false, status: 'blocked', message: 'Release settings changed. Preview the rollback again.' };
      if (!prepared) {
        const checked = await engine.prepareRollback(ctx, { project, spec: settings.spec, environmentName: name, candidate });
        if ('blocked' in checked) return { success: false, status: 'blocked', message: checked.blocked };
        prepared = checked;
      }
      const workload = candidate.workloads[index]!;
      const result = await prepared.release(workload).catch((): EngineReleaseResult => ({
        service: workload.name, status: 'unknown', message: `The provider outcome for ${workload.name} could not be verified. Inspect the workload before retrying.`,
      }));
      results.push(result);
      const success = result.status === 'released' && result.imageUri === workload.image;
      if (success && index === actions.length - 1) prepared.completed?.();
      return { success, message: result.message, ...(result.status === 'unknown' ? { status: 'pending' as const } : {}),
        data: { imageUri: result.imageUri, ...(result.health ? { health: result.health } : {}) } };
    },
  });
  const data = { ...summary, planId: plan.id, applyRunId: execution.applyRunId, results };
  if (!execution.success) {
    const partial = partialRollback(candidate.workloads, results);
    const reason = execution.error ?? execution.receipts.find(r => r.status !== 'succeeded')?.message ?? 'Rollback could not be verified.';
    return commandError('PROVIDER_ERROR', [reason, partial.message].filter(Boolean).join(' '), { details: { ...data, ...partial.workloads } });
  }
  return commandSuccess({ ...data, status: 'succeeded', restoreVerified: true });
}
