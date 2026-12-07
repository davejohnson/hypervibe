import { z } from 'zod';
import { canonicalJsonSha256 } from '../lib/canonical-json.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import { environmentDeploymentContractHash } from '../domain/services/deployment-contract.service.js';
import { ConvergeExecutor } from '../domain/plan/converge.executor.js';
import type { Project } from '../domain/entities/project.entity.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import type { EnvironmentSpec, ProjectSpec } from '../domain/spec/spec.schema.js';
import { publicOrigin } from './hosted/public-endpoints.js';
import { cloudEngineFor } from './cloud-engines.js';
import type { CommandContext } from './context.js';
import { commandError, commandSuccess } from './results.js';

const image = z.string().regex(/^[a-z0-9.-]+\/[a-z0-9./_-]+@sha256:[0-9a-f]{64}$/);
export const statelessReleaseSchema = z.object({ version: z.literal(1), commit: z.string().regex(/^[a-f0-9]{40}$/),
  provider: z.string(), service: z.string(), serviceId: z.string(), configuration: z.string().regex(/^[a-f0-9]{64}$/), createdAt: z.iso.datetime(),
  baseImage: image, image, url: z.string().refine(url => Boolean(publicOrigin(url))), hasDockerfile: z.boolean(), specRevision: z.number().int().positive() }).strict();
export type StatelessRelease = z.infer<typeof statelessReleaseSchema>;

export function statelessWebService(env: EnvironmentSpec): string | undefined {
  const services = Object.entries(env.services);
  if (env.deploy?.strategy !== 'manual' || !env.deploy.statelessRollback || services.length !== 1
    || env.domain || env.domains?.length || env.domainTarget || env.edgeDomain || env.database || env.cache || env.dataMigration || env.migrations && env.migrations.mode !== 'none'
    || Object.keys(env.queues ?? {}).length || Object.keys(env.storage ?? {}).length) return;
  const [name, service] = services[0]!;
  if (service.workloadKind === 'web' && service.public !== false && service.healthCheckPath && !service.volume && !service.releaseCommand) return name;
}

export interface StatelessRestoreInput {
  project: Project; environmentName: string; spec: ProjectSpec; target: StatelessRelease; expectedImage: string; pendingImage?: string;
}

/** A verified manual release keeps its original scoped apply receipt. A spec revision alone cannot select an image. */
export async function rollbackStatelessRelease(ctx: CommandContext, project: Project, environment: Environment, runId: string, preview: boolean) {
  const store = new SpecStore();
  const settings = store.getForInspection(project);
  const name = environment.name;
  const env = settings?.spec.environments[name];
  if (!settings || !env || env.deploy?.strategy !== 'manual') return;
  const engine = cloudEngineFor(settings.spec, name);
  if (!engine?.statelessRestore) return;
  const logical = statelessWebService(env);
  if (!logical) return commandError('UNSUPPORTED', 'Rollback needs a known data-compatible release. This environment has persistent data, unknown schema compatibility or no verified stateless web release. The serving release was left in place.');
  const run = ctx.repos.runs.findById(runId);
  if (run?.type !== 'apply' || run.projectId !== project.id || run.environmentId !== environment.id || run.status !== 'succeeded') {
    return commandError('VALIDATION', 'The selected run is not a successful release in this environment.');
  }
  const released = run.receipts.filter(r => r.step === 'release:' + logical && r.status === 'success');
  const evidence = statelessReleaseSchema.safeParse(released.length === 1 ? released[0]!.result?.rollback : null);
  if (!evidence.success) return commandError('VALIDATION', 'This run lacks the original immutable image and verified workload identity needed for rollback.');
  const target = evidence.data;
  const prior = store.getHistoricalRevision(project.id, target.specRevision);
  const historical = prior.status === 'parsed' ? prior.spec : null;
  const workload = (environment.platformBindings.services as Record<string, { serviceId?: string; url?: string }> | undefined)?.[logical];
  if (!historical || target.provider !== engine.id || target.service !== logical || workload?.serviceId !== target.serviceId
    || environmentDeploymentContractHash(historical, name) !== environmentDeploymentContractHash(settings.spec, name)) {
    return commandError('VALIDATION', 'The original workload or release configuration differs from the current target. The serving release was left in place.');
  }
  const expectedImage = engine.statelessRestore.currentImage(environment, env, logical);
  if (!image.safeParse(expectedImage).success || !expectedImage) return commandError('VALIDATION', 'The currently bound immutable release image is unknown.');
  const pendingImage = engine.statelessRestore.pendingImage?.(environment);
  if (pendingImage !== undefined && !image.safeParse(pendingImage).success) return commandError('VALIDATION', 'The pending release image is unknown.');
  const summary = { environment: name, service: logical, sourceRunId: runId, rollbackToSha: target.commit,
    imageUri: target.image, url: target.url, expectedImage, ...(pendingImage ? { pendingImage } : {}), dataCompatibility: 'declared-stateless' };
  if (preview) return commandSuccess({ ...summary, mode: 'preview', status: 'evidence-compatible', restoreVerified: false,
    unchecked: ['Current provider identity, registry availability and public readiness'], mutationCounts: { providerWrites: 0, ciDispatches: 0 } });
  const action = { id: 'restore:' + logical, type: 'update', verified: true, resource: { kind: 'service', name: logical, provider: engine.id },
    reason: 'Restore the previously healthy immutable image on the same stateless service.', metadata: { operation: 'statelessImageRollback', ...summary } };
  const plan = ctx.repos.runs.create({ projectId: project.id, environmentId: environment.id, type: 'plan', plan: {
    kind: 'hv_plan', environmentName: name, specRevision: settings.revision, observedFingerprint: null, actions: [action], warnings: [],
  } });
  ctx.repos.runs.updateStatus(plan.id, 'succeeded');
  const execute = await new ConvergeExecutor().execute({ planRunId: plan.id, currentSpecRevision: settings.revision, freshObservedFingerprint: null,
    handler: async candidate => {
      const current = ctx.repos.environments.findById(environment.id);
      const fresh = store.getForInspection(project);
      if (!current || fresh?.revision !== settings.revision || canonicalJsonSha256(candidate) !== canonicalJsonSha256(action)
        || engine.statelessRestore!.currentImage(current, env, logical) !== expectedImage || engine.statelessRestore!.pendingImage?.(current) !== pendingImage) {
        return { success: false, status: 'blocked', message: 'Release settings changed before rollback.' };
      }
      return engine.statelessRestore!.restore(ctx, { project, spec: settings.spec, environmentName: name, target, expectedImage, pendingImage });
    },
  });
  const ids = { planId: plan.id, applyRunId: execute.applyRunId };
  if (!execute.success) return commandError('PROVIDER_ERROR', execute.error ?? execute.receipts.find(receipt => receipt.status !== 'succeeded')?.message
    ?? 'The rollback could not be verified.', { details: ids });
  const alreadyServing = execute.receipts.find(receipt => receipt.actionId === action.id)?.data?.alreadyServing === true;
  return commandSuccess({ ...summary, ...ids, status: 'succeeded', restoreVerified: true, alreadyServing });
}
