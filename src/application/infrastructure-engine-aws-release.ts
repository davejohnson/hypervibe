import { inspectAwsManualWorkload } from '../adapters/providers/aws/aws-manual-release-target.js';
import { existedBeforeRelease } from '../domain/services/rollback-workload-identity.js';
import { taskDefinitionIdentity } from '../adapters/providers/aws/aws-task-identity.js';
import type { EngineWorkloadBinding } from '../domain/ports/workload-diagnostics.port.js';
import type { EngineRollbackParams, PreparedRollback } from './engine-rollback.js';
import { statelessWebService, type StatelessRestoreInput } from './stateless-rollback.js';
import type { ActionResult } from '../domain/plan/converge.executor.js';
import { strictHealthCheck } from '../domain/services/release-health.js';
import {
  AWS_DOCKERFILE, awsReleaseCreationTime, currentAwsReleaseTask, awsWebServiceArn, awsRollbackImagesAvailable, awsReleaseDockerfile, buildImage, releaseTask, releaseWebService, webServiceExists, awsRequiredDockerfile, awsWorkloadImages, usesAwsWebCommand, inspectAwsBuildProject, type AwsBuildTarget, type AwsBuildResult,
} from '../adapters/providers/aws/aws-release.client.js';
import type { EngineReleaseParams } from './cloud-engines.js';
import type { ProjectRuntime } from '../domain/spec/project-runtime.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';
import { isQueueOnDemandWorker } from '../domain/spec/worker-mode.js';
import type { CommandContext } from './context.js';
import { appliedReleaseOwner, checkoutRequiresReleaseBindings, packageLocalCommit, runLocalCommitRelease, selectReleaseWorkloads } from './engine-release.js';
import { awsBinding, awsResourceName, resolveAwsEngineContext } from './infrastructure-engine-aws.js';
import { presentBuildTokenKey } from './engine-secrets.js';
import { parameterExists } from '../adapters/providers/aws/aws-engine.client.js';
import { releaseCommandFor, type EngineReleaseResult } from './infrastructure-engine.js';

/**
 * Releases a commit to an AWS engine environment: one CodeBuild job, then each
 * workload switches to its matching image. The first release only builds the image, because the
 * engine creates workloads from an existing image; the next infrastructure plan
 * creates them. Never creates infrastructure itself.
 */
/**
 * The recorded image must come from this environment's own registry. The first apply records the tag it created the
 * workloads from; each release after it records a digest. Both forms name the same registry.
 */
export function recordedImageBelongs(imageUri: string | undefined, target: Pick<AwsBuildTarget, 'accountId' | 'region' | 'prefix'>): boolean {
  const registry = `${target.accountId}.dkr.ecr.${target.region}.amazonaws.com/${target.prefix}`;
  return imageUri !== undefined && (/^@sha256:[0-9a-f]{64}$/.test(imageUri.slice(registry.length)) || /^:[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/.test(imageUri.slice(registry.length)))
    && imageUri.startsWith(registry);
}

export async function releaseAwsEngineServices(ctx: CommandContext, params: EngineReleaseParams): Promise<{ results: EngineReleaseResult[]; applyRunId: string; source?: { kind: 'local-commit'; revision: string; commitSha: string; uncommittedChangesExcluded?: boolean } } | { blocked: string }> {
  const environmentSpec = params.spec.environments[params.environmentName]!;
  if (releaseCommandFor(environmentSpec)) return { blocked: 'Release commands are not available on AWS yet; run migrations when the app starts instead.' };
  if (!params.sourceDirectory) return { blocked: 'AWS releases build from this project\'s local git repository; run Hypervibe from the repository.' };
  const context = await resolveAwsEngineContext(ctx, params.project, params.environmentName, params.spec);
  if ('blocked' in context) return context;
  // Without a known image this would be taken for a first release, which builds and switches nothing.
  if (context.imageRecordUnknown) return { blocked: context.imageRecordUnknown };
  const workloads = selectReleaseWorkloads(environmentSpec, params.services);
  if ('blocked' in workloads) return workloads;
  const { selected, web } = workloads;
  const firstImage = !awsBinding(context.environment).imageUri;
  const all = selectReleaseWorkloads(environmentSpec, undefined);
  const startCommand = ('blocked' in all ? undefined : all.startCommand) ?? workloads.startCommand;
  const buildServices = firstImage ? Object.keys(environmentSpec.services) : selected;
  const webOverrides = buildServices.filter(name => usesAwsWebCommand(environmentSpec.services[name]!));
  const binding = context.environment.platformBindings;
  const engine = binding.engine as { kind?: string } | undefined;
  const needsBindings = checkoutRequiresReleaseBindings(params, context.state, context.buildState);
  const boundRelease = needsBindings || (engine?.kind === 'opentofu' && (!firstImage || Object.keys(binding.services ?? {}).length > 0));
  const target: AwsBuildTarget = { environmentId: context.environment.id, webCommands: webOverrides.length > 0,
    region: context.connection.region, accountId: context.connection.accountId, prefix: context.prefix, credentials: context.credentials };
  const inspect = (name: string, expectedOwner?: string) => inspectAwsManualWorkload({ target, environment: context.environment,
    spec: params.spec, name, resource: awsResourceName(context.prefix, name), expectedOwner });
  let buildProject: { webCommands: boolean } | undefined;
  if (boundRelease) {
    if (firstImage || binding.provider !== 'aws' || engine?.kind !== 'opentofu' || binding.projectId !== target.accountId || binding.environmentId !== target.region
      || !recordedImageBelongs(awsBinding(context.environment).imageUri, target)) {
      return { blocked: 'The recorded AWS service and image do not match this release target. Check the committed bindings and AWS connection.' };
    }
    const applied = appliedReleaseOwner(params.project, context.environment, context.prefix);
    if ('blocked' in applied) return applied;
    let owner = applied.owner;
    try {
      for (const name of selected) owner = (await inspect(name, owner)).owner;
    } catch { return { blocked: 'AWS could not confirm the applied workload identity or schedule. Check AWS access. To refresh older bindings, run hv_plan and hv_apply in the checkout holding the engine state, then commit the updated bindings.' }; }
    target.environmentId = owner!;
    const verified = await inspectAwsBuildProject(target);
    if ('error' in verified) return { blocked: verified.error };
    if (target.webCommands && !verified.webCommands) return { blocked: 'The installed AWS build project does not support the selected web start command.' };
    buildProject = verified;
  }
  const parameterPath = boundRelease ? `/hypervibe/${target.environmentId}/` : context.parameterPath;
  const token = await presentBuildTokenKey(params.spec, params.environmentName, key => parameterExists({ region: target.region, credentials: target.credentials }, parameterPath + key));
  if ('error' in token) return { blocked: token.error };
  if (token.key) target.packageTokenParameter = parameterPath + token.key;
  const source = await packageLocalCommit(params.sourceDirectory, {
    commitSha: params.reviewedCommit,
    format: 'zip', dockerfileName: AWS_DOCKERFILE, missingDockerfileMessage: awsRequiredDockerfile(buildServices.map(name => environmentSpec.services[name]!)),
    dockerfileFor: (repositoryDockerfile) => awsReleaseDockerfile({
      ...(repositoryDockerfile ? { repositoryDockerfile } : {}), ...(params.spec.runtime ? { runtime: params.spec.runtime as ProjectRuntime } : {}), ...(startCommand ? { startCommand } : {}),
    }),
  });
  if ('blocked' in source) return source;

  // Workloads exist only once an image does; until then this release only builds.
  if (!boundRelease && !firstImage && web) {
    const exists = await webServiceExists(target, awsResourceName(context.prefix, web), environmentSpec.services[web]!.public ?? true);
    if (exists === 'unknown') return { blocked: 'Hypervibe could not read the web service on AWS; try again.' };
    if (!exists) return { blocked: `Create the infrastructure first: ${web} does not exist yet. Run hv_plan scope="infrastructure" and hv_apply.` };
  }
  const enrolled = !firstImage && statelessWebService(environmentSpec);
  let webImageUri: string | undefined;
  let baseImage: string | undefined;
  return runLocalCommitRelease(params, source, selected, {
    cloudName: 'AWS', provider: 'aws', environmentId: context.environment.id, buildPhrase: 'in CodeBuild', firstImage, createdNoun: 'services',
    resourceOf: (name) => awsResourceName(context.prefix, name),
    rollbackResourceOf: name => {
      const bound = (context.environment.platformBindings.services as Record<string, EngineWorkloadBinding> | undefined)?.[name];
      return bound?.resourceType === 'ecs-task' ? taskDefinitionIdentity(bound.serviceId)?.familyArn : bound?.serviceId;
    },
    build: async (packaged) => {
      const built = await buildImage(target, packaged, {}, buildProject);
      if ('error' in built) return built;
      webImageUri = built.webImageUri;
      baseImage = built.imageUri;
      return awsWorkloadImages(built, webOverrides);
    },
    recordImage: (imageUri) => {
      const current = ctx.repos.environments.findById(context.environment.id) ?? context.environment;
      const previous = awsBinding(current);
      if (enrolled) {
        ctx.repos.environments.updatePlatformBindings(current.id, { aws: { ...previous, pendingReleaseImage: webImageUri ?? imageUri } });
        return;
      }
      ctx.repos.environments.updatePlatformBindings(current.id, { aws: { ...previous, imageUri, imageHasDockerfile: source.hasDockerfile,
        webImageUri: webImageUri ?? (params.services?.length ? previous.webImageUri : undefined) } });
    },
    releaseWorkload: async ({ name, kind, resource, image }) => {
      // A private web service is an ordinary ECS service; cron jobs and queue-triggered workers register task revisions.
      const queueWorker = isQueueOnDemandWorker(environmentSpec.services[name]!);
      const taskOnly = kind === 'cron' || queueWorker;
      let result: EngineReleaseResult;
      if (kind === 'web' && (environmentSpec.services[name]!.public ?? true)) {
        const readVerified = boundRelease ? async () => (await inspect(name, target.environmentId)).web : undefined;
        result = await releaseWebService(target, name, resource, image, environmentSpec.services[name]!.healthCheckPath ?? '/',
          strictHealthCheck(environmentSpec.services[name]!), undefined, environmentSpec.services[name]!.startCommand,
          enrolled === name ? { record: true } : undefined, undefined, readVerified);
      } else {
        let checked: Awaited<ReturnType<typeof inspect>> | undefined;
        if (boundRelease) {
          try { checked = await inspect(name, target.environmentId); }
          catch { return { service: name, status: 'unknown', message: 'AWS could not reverify this workload before switching the image.' }; }
        }
        const exact = checked?.exact;
        const task = exact && taskOnly
          ? { ...exact, ...(queueWorker ? { queueWorker: true } : {}), expectedCreatedAt: await awsReleaseCreationTime(target, 'ecs-task', resource, queueWorker).catch(() => undefined) }
          : exact;
        result = await releaseTask(target, name, resource, image, !taskOnly, task,
          kind === 'web' ? { startCommand: environmentSpec.services[name]!.startCommand } : undefined,
          kind === 'cron' && environmentSpec.services[name]!.cronPaused ? { cronPaused: true } : undefined);
      }
      if (boundRelease && taskOnly && result.status === 'released') {
        const confirmed = await inspect(name, target.environmentId).catch(() => undefined);
        if (!confirmed?.exact || confirmed.exact.taskDefinitionArn !== result.taskDefinitionArn) return {
          ...result, status: 'unknown', message: 'AWS registered the revision but could not confirm the bound schedule targets its cluster and latest revision.',
        };
      }
      if (enrolled === name && result.status === 'released') {
        if (!baseImage || !result.releaseIdentity || result.imageUri !== image || !result.health || result.health.status < 200 || result.health.status >= 300) {
          return { ...result, status: 'unknown', message: 'The new image, workload identity and public readiness response could not all be verified.' };
        }
        const current = ctx.repos.environments.findById(context.environment.id)!;
        const saved = ctx.repos.environments.updatePlatformBindings(current.id, { aws: { ...awsBinding(current), imageUri: baseImage, webImageUri,
          imageHasDockerfile: source.hasDockerfile, pendingReleaseImage: undefined } });
        if (!saved || awsBinding(saved).imageUri !== baseImage) return { ...result, status: 'unknown', message: 'The serving image was verified but the environment could not record it.' };
      }
      if (result.status === 'released' && result.taskDefinitionArn) {
        const current = ctx.repos.environments.findById(context.environment.id) ?? context.environment;
        const services = (current.platformBindings as { services?: Record<string, Record<string, unknown>> }).services ?? {};
        const binding = services[name];
        if (binding) ctx.repos.environments.updatePlatformBindings(current.id, { services: { ...services, [name]: { ...binding,
          taskDefinitionArn: result.taskDefinitionArn, ...(taskOnly ? { serviceId: result.taskDefinitionArn } : {}) } } });
      }
      return result;
    },
  });
}

/** Restore the observed immutable digest without a build, checkout or change to other workloads. */
export async function restoreAwsStatelessImage(ctx: CommandContext, input: StatelessRestoreInput): Promise<ActionResult> {
  const { project, environmentName, spec, target, expectedImage, pendingImage } = input;
  const context = await resolveAwsEngineContext(ctx, project, environmentName, spec);
  if ('blocked' in context) return { success: false, status: 'blocked', message: context.blocked };
  const service = spec.environments[environmentName]!.services[target.service]!;
  const aws = { region: context.connection.region, accountId: context.connection.accountId, prefix: context.prefix, credentials: context.credentials };
  const applied = context.environment.platformBindings.services as Record<string, { serviceId?: string; resourceType?: string }> | undefined;
  const exact = applied?.[target.service];
  const resource = awsResourceName(context.prefix, target.service);
  const current = awsBinding(context.environment);
  if (exact?.serviceId !== target.serviceId || exact.resourceType !== 'ecs-express' || awsWebServiceArn(aws, resource) !== target.serviceId
    || current.database || current.databaseLoginAt || current.pendingReleaseImage !== pendingImage
    || (service.startCommand ? current.webImageUri ?? current.imageUri : current.imageUri) !== expectedImage) {
    return { success: false, status: 'blocked', message: 'The current AWS service, image or data binding differs from the reviewed stateless release.' };
  }
  let available: boolean;
  try { available = await awsRollbackImagesAvailable(aws, [target.image, target.baseImage]); } catch { available = false; }
  if (!available) return { success: false, status: 'blocked', message: 'AWS could not verify the historical image digests in this environment’s registry.' };
  try {
    const restored = await releaseWebService(aws, target.service, target.serviceId, target.image, service.healthCheckPath!, true, undefined,
      service.startCommand, { serviceId: target.serviceId, createdAt: target.createdAt, url: target.url, expectedImage, pendingImage, configuration: target.configuration });
    if (restored.status !== 'released' || restored.imageUri !== target.image || restored.releaseIdentity?.createdAt !== target.createdAt
      || restored.releaseIdentity.configuration !== target.configuration || restored.releaseIdentity.serviceId !== target.serviceId || restored.url !== target.url
      || !restored.health || restored.health.status < 200 || restored.health.status >= 300) {
      return { success: false, ...(restored.status !== 'failed' ? { status: 'pending' as const } : {}),
        message: 'The previous image, startup configuration and public readiness response could not all be verified. Inspect the serving release before retrying.' };
    }
    const latest = ctx.repos.environments.findById(context.environment.id)!;
    const before = awsBinding(latest);
    const matches = !before.pendingReleaseImage && before.imageUri === target.baseImage && (before.webImageUri ?? before.imageUri) === target.image
      && before.imageHasDockerfile === target.hasDockerfile;
    const saved = matches ? latest : ctx.repos.environments.updatePlatformBindings(latest.id, { aws: { ...before, pendingReleaseImage: undefined, imageUri: target.baseImage,
      webImageUri: target.image === target.baseImage ? undefined : target.image, imageHasDockerfile: target.hasDockerfile } });
    if (!saved || awsBinding(saved).imageUri !== target.baseImage
      || (awsBinding(saved).webImageUri ?? awsBinding(saved).imageUri) !== target.image) {
      return { success: false, status: 'pending', message: 'The service responded on the original image, but the restored environment binding could not be verified.' };
    }
    return { success: true, message: 'Verified the restored immutable image, original startup command and public readiness response.',
      data: { imageUri: target.image, url: target.url, status: restored.health.status, alreadyServing: restored.alreadyServing === true } };
  } catch {
    return { success: false, status: 'pending', message: 'The provider outcome is unknown. Inspect the serving release before retrying.' };
  }
}

/**
 * Builds one reviewed commit of the local repository for an environment (used by
 * the infrastructure apply for the first image), returning the digest-pinned image.
 */
export async function buildAwsCommitImage(target: AwsBuildTarget, spec: ProjectSpec, environmentName: string, directory: string, commitSha: string)
  : Promise<AwsBuildResult & { hasDockerfile?: boolean }> {
  const workloads = selectReleaseWorkloads(spec.environments[environmentName]!, undefined);
  const startCommand = 'blocked' in workloads ? undefined : workloads.startCommand;
  const source = await packageLocalCommit(directory, {
    format: 'zip', dockerfileName: AWS_DOCKERFILE, commitSha, missingDockerfileMessage: awsRequiredDockerfile(Object.values(spec.environments[environmentName]!.services)),
    dockerfileFor: (repositoryDockerfile) => awsReleaseDockerfile({
      ...(repositoryDockerfile ? { repositoryDockerfile } : {}), ...(spec.runtime ? { runtime: spec.runtime as ProjectRuntime } : {}), ...(startCommand ? { startCommand } : {}),
    }),
  });
  if ('blocked' in source) return { error: source.blocked };
  const built = await buildImage({ ...target, webCommands: Object.values(spec.environments[environmentName]!.services).some(usesAwsWebCommand) }, source);
  return 'error' in built ? built : { ...built, hasDockerfile: source.hasDockerfile };
}

export async function prepareAwsRollback(ctx: CommandContext, params: EngineRollbackParams): Promise<PreparedRollback | { blocked: string }> {
  const { project, spec, environmentName, candidate } = params;
  const context = await resolveAwsEngineContext(ctx, project, environmentName, spec);
  if ('blocked' in context) return context;
  const target = { region: context.connection.region, accountId: context.connection.accountId, prefix: context.prefix, credentials: context.credentials };
  const services = spec.environments[environmentName]!.services;
  const bindings = context.environment.platformBindings.services as Record<string, EngineWorkloadBinding> | undefined;
  const scope = `arn:aws:ecs:${target.region}:${target.accountId}`;
  const clusterArn = `${scope}:cluster/${context.prefix}`;
  const verified = new Map<string, string>();
  const familyOf = (name: string) => `${scope}:task-definition/${awsResourceName(context.prefix, name)}`;
  for (const w of candidate.workloads) {
    const bound = bindings?.[w.name];
    const queueWorker = isQueueOnDemandWorker(services[w.name]!);
    const taskOnly = w.kind === 'cron' || queueWorker;
    const expected = taskOnly ? familyOf(w.name) : awsWebServiceArn(target, awsResourceName(context.prefix, w.name));
    const type = taskOnly ? 'ecs-task' : w.kind === 'web' && services[w.name]!.public !== false ? 'ecs-express' : 'ecs-service';
    if (!bound || w.resource !== expected || (taskOnly ? taskDefinitionIdentity(bound.serviceId)?.familyArn : bound.serviceId) !== expected
      || bound.resourceType !== type)
      return { blocked: `The original ECS binding for ${w.name} could not be verified from the selected release.` };
    const createdAt = await awsReleaseCreationTime(target, type, awsResourceName(context.prefix, w.name), queueWorker).catch(() => undefined);
    if (!createdAt || (w.resourceCreatedAt ? createdAt !== w.resourceCreatedAt : !existedBeforeRelease(createdAt, candidate.runStartedAt))) {
      return { blocked: `AWS could not verify the original ${w.name} workload and its target.` };
    }
    verified.set(w.name, createdAt);
  }
  const images = candidate.workloads.map(w => w.image);
  if (candidate.baseImage) images.push(candidate.baseImage);
  if (!await awsRollbackImagesAvailable(target, images).catch(() => false)) return { blocked: 'AWS could not verify the selected image digests in this environment’s registry.' };
  return {
    release: async w => {
      const bound = bindings![w.name]!;
      const queueWorker = isQueueOnDemandWorker(services[w.name]!);
      const taskOnly = w.kind === 'cron' || queueWorker;
      if (bound.resourceType === 'ecs-express') {
        const result = await releaseWebService(target, w.name, bound.serviceId, w.image, services[w.name]!.healthCheckPath ?? '/', strictHealthCheck(services[w.name]!), undefined, null, undefined, verified.get(w.name)!);
        if (result.status === 'released' && !result.health) return { ...result, status: 'unknown', message: 'AWS did not confirm the restored public endpoint.' };
        return result;
      }
      const definition = await currentAwsReleaseTask(target, clusterArn, awsResourceName(context.prefix, w.name),
        taskOnly ? undefined : w.resource);
      if (!definition || taskDefinitionIdentity(definition)?.familyArn !== familyOf(w.name))
        return { service: w.name, status: 'unknown', message: 'AWS did not confirm the exact current task family.' };
      const result = await releaseTask(target, w.name, w.resource, w.image, !taskOnly, { clusterArn, taskDefinitionArn: definition, expectedCreatedAt: verified.get(w.name)!,
        ...(queueWorker ? { queueWorker: true } : {}),
        ...(!taskOnly ? { serviceArn: w.resource } : {}) }, undefined,
        w.kind === 'cron' && services[w.name]!.cronPaused ? { cronPaused: true } : undefined);
      if (result.status === 'released' && result.taskDefinitionArn) {
        const latest = ctx.repos.environments.findById(context.environment.id)!;
        const current = latest.platformBindings.services as Record<string, EngineWorkloadBinding>;
        ctx.repos.environments.updatePlatformBindings(latest.id, { services: { ...current, [w.name]: { ...current[w.name],
          taskDefinitionArn: result.taskDefinitionArn, ...(taskOnly ? { serviceId: result.taskDefinitionArn } : {}) } } });
      }
      return result;
    },
    completed: () => {
      const base = candidate.baseImage ?? candidate.workloads.find(w => !usesAwsWebCommand(services[w.name]!))?.image;
      const web = candidate.workloads.find(w => usesAwsWebCommand(services[w.name]!))?.image;
      const latest = ctx.repos.environments.findById(context.environment.id)!;
      ctx.repos.environments.updatePlatformBindings(latest.id, { aws: { ...awsBinding(latest), ...(base ? { imageUri: base, imageHasDockerfile: candidate.hasDockerfile } : {}), webImageUri: web, pendingReleaseImage: undefined } });
    },
  };
}
