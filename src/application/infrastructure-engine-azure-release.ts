import { observeAzureManualIdentity, verifyAzureReleaseRegistry, verifyAzureReleaseTask } from '../adapters/providers/azure/azure-release-observation.js';
import { workloadBinding } from '../domain/ports/workload-diagnostics.port.js';
import { existedBeforeRelease } from '../domain/services/rollback-workload-identity.js';
import type { EngineRollbackParams, PreparedRollback } from './engine-rollback.js';
import { strictHealthCheck } from '../domain/services/release-health.js';
import {
  APPS_API, AZURE_DOCKERFILE, azureWorkloadCreatedAt, azureReleaseDockerfile, buildWithAcrTasks, releaseAzureApp, releaseAzureJob,
} from '../adapters/providers/azure/azure-release.client.js';
import type { EngineReleaseParams } from './cloud-engines.js';
import type { ProjectRuntime } from '../domain/spec/project-runtime.js';
import type { EnvironmentSpec, ProjectSpec } from '../domain/spec/spec.schema.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import { ARM, AZURE_SCOPES, azureError, azureRest, type RestResult } from '../adapters/providers/azure/azure-ops.client.js';
import type { CommandContext } from './context.js';
import { azureCiRegistry, type AzureBuildRegistry } from '../adapters/providers/azure/azure-ci-registry.js';
import { engineCiIntent } from '../domain/spec/engine-ci.js';
import { presentBuildTokenKey } from './engine-secrets.js';
import { azureBuildTaskName } from '../adapters/providers/azure/azure-build-task.js';
import { azureVaultScopeProblem, azureEnvironmentSecretStore, azureBinding, azureBindingToSave, azureImageWorkloads, resolveAzureEngineContext, type AzureEngineBinding, type AzureEngineContext } from './infrastructure-engine-azure.js';
import { appliedReleaseOwner, checkoutRequiresReleaseBindings, packageLocalCommit, runLocalCommitRelease, selectReleaseWorkloads, type LocalCommitSource } from './engine-release.js';
import { releaseCommandFor, type EngineReleaseResult } from './infrastructure-engine.js';

type Source = LocalCommitSource;

export function azureAppliedBuildRegistry(context: AzureEngineContext, spec: ProjectSpec, environmentId = context.environment.id): AzureBuildRegistry | { error: string } {
  const applied = azureBinding(context.environment).buildRegistry;
  if (!applied && !engineCiIntent(spec, context.environmentName)) return { id: context.shared.registryId, loginServer: context.shared.registryLoginServer };
  const expected = azureCiRegistry({ subscriptionId: context.connection.subscriptionId, resourceGroup: context.connection.resourceGroup, environmentId });
  if (!applied || applied.id.toLowerCase() !== expected.id.toLowerCase() || applied.loginServer !== expected.loginServer) return { error: 'The recorded image registry does not match this Azure environment. Check the committed bindings and Azure connection before deploying.' };
  return applied;
}

export async function azureBuildTaskFor(context: AzureEngineContext, spec: ProjectSpec, environmentId = context.environment.id): Promise<{ taskId?: string; registryId: string; loginServer: string } | { error: string }> {
  const vaultProblem = azureVaultScopeProblem(spec, context.environmentName);
  if (vaultProblem) return { error: vaultProblem };
  const registry = azureAppliedBuildRegistry(context, spec, environmentId);
  if ('error' in registry) return registry;
  const store = azureEnvironmentSecretStore(context);
  const token = await presentBuildTokenKey(spec, context.environmentName, (key) => store.observe(key));
  if ('error' in token) return token;
  const managedTask = Boolean(token.key || engineCiIntent(spec, context.environmentName) || azureBinding(context.environment).buildRegistry);
  return { registryId: registry.id, loginServer: registry.loginServer, ...(managedTask ? { taskId: `${registry.id}/tasks/${azureBuildTaskName(context.prefix)}` } : {}) };
}

/** The exact commit as a tar.gz (ACR Tasks' source format), with the Dockerfile Hypervibe builds. */
export function azureLocalSource(directory: string, dockerfileFor: (repositoryDockerfile?: string) => string, commitSha?: string): Promise<Source | { blocked: string }> {
  return packageLocalCommit(directory, { format: 'tar.gz', dockerfileName: AZURE_DOCKERFILE, dockerfileFor, ...(commitSha ? { commitSha } : {}) });
}

/** Builds the commit the infrastructure plan recorded, for the apply that creates the workloads. */
export async function buildAzureImage(context: AzureEngineContext, source: { directory: string; commitSha: string }): ReturnType<typeof buildWithAcrTasks> {
  const spec = new SpecStore().get(context.project)?.spec;
  if (!spec) return { error: 'The reviewed project spec is unavailable.' };
  const task = await azureBuildTaskFor(context, spec);
  if ('error' in task) return task;
  const environmentSpec = spec.environments[context.environmentName];
  const web = Object.values(environmentSpec?.services ?? {}).find((service) => (service.workloadKind ?? 'web') === 'web');
  const packaged = await azureLocalSource(source.directory, (repositoryDockerfile) => azureReleaseDockerfile({
    ...(repositoryDockerfile ? { repositoryDockerfile } : {}), ...(spec?.runtime ? { runtime: spec.runtime as ProjectRuntime } : {}), ...(web?.startCommand ? { startCommand: web.startCommand } : {}),
  }), source.commitSha);
  if ('blocked' in packaged) return { error: packaged.blocked };
  return buildWithAcrTasks(context.tokens, { ...task, source: packaged });
}

/**
 * Releases a commit to an Azure engine environment: one ACR Tasks image, then
 * each workload switches to it. When the workloads do not exist yet this only
 * builds; the next infrastructure plan creates them from that image.
 */
export async function releaseAzureEngineServices(ctx: CommandContext, params: EngineReleaseParams): Promise<{ results: EngineReleaseResult[]; applyRunId: string; source?: { kind: 'local-commit'; revision: string; commitSha: string; uncommittedChangesExcluded?: boolean } } | { blocked: string }> {
  const environmentSpec = params.spec.environments[params.environmentName]!;
  if (releaseCommandFor(environmentSpec)) return { blocked: 'Release commands are not available on Azure yet; run migrations when the app starts instead.' };
  if (!params.sourceDirectory) return { blocked: 'Azure releases build from this project\'s local git repository; run Hypervibe from the repository.' };
  const context = await resolveAzureEngineContext(ctx, params.project, params.environmentName);
  if ('blocked' in context) return context;
  // Without a known image this would be taken for a first release, which builds and switches nothing.
  const { ensureAzureImageRecord } = await import('./azure-image-record.js');
  const imageUnknown = await ensureAzureImageRecord((id, bindings) => ctx.repos.environments.updatePlatformBindings(id, bindings), context, environmentSpec.services);
  if (imageUnknown) return { blocked: imageUnknown };
  const workloads = selectReleaseWorkloads(environmentSpec, params.services);
  if ('blocked' in workloads) return workloads;
  const { selected, startCommand } = workloads;
  if (!selected.length) return { blocked: 'There are no Azure workloads to release in this environment.' };
  const source = await azureLocalSource(params.sourceDirectory, (repositoryDockerfile) => azureReleaseDockerfile({
    ...(repositoryDockerfile ? { repositoryDockerfile } : {}), ...(params.spec.runtime ? { runtime: params.spec.runtime as ProjectRuntime } : {}), ...(startCommand ? { startCommand } : {}),
  }), params.reviewedCommit);
  if ('blocked' in source) return source;
  const targets = azureImageWorkloads(context, environmentSpec.services);
  if (targets.blocked) return { blocked: targets.blocked };
  const idOf = (name: string) => targets.desired[name]!.id;
  const binding = azureBinding(context.environment);
  const probe = (id: string) => azureRest(context.tokens, AZURE_SCOPES.arm, 'GET', `${ARM}${id}?${APPS_API}`);
  const othersAbsent = async (included: string[]) => {
    const includedIds = new Set(included.map(idOf));
    for (const id of targets.known.keys()) {
      if (includedIds.has(id)) continue;
      const observed = await probe(id).catch(() => undefined);
      if (observed?.status !== 404) return false;
    }
    return true;
  };
  if (selected.some(name => targets.known.get(idOf(name))?.kind !== targets.desired[name]!.kind)) {
    return { blocked: 'A selected Azure workload has changed kind. Apply its infrastructure plan before deploying.' };
  }
  const bindings = context.environment.platformBindings;
  const engine = bindings.engine as { kind?: string } | undefined;
  const needsBindings = checkoutRequiresReleaseBindings(params, context.state, context.buildState);
  const boundRelease = needsBindings || (engine?.kind === 'opentofu' && Boolean(Object.keys(bindings.services ?? {}).length || binding.imageEvidence === 'release'));
  let owner: string | undefined;
  const readBound = async (name: string) => {
    const bound = workloadBinding(context.environment, name);
    if (bound.managedEnvironmentId?.toLowerCase() !== context.shared.appsEnvironmentId.toLowerCase()
      || (environmentSpec.hosting.region && bound.region.toLowerCase() !== environmentSpec.hosting.region.toLowerCase())) throw new Error('Unexpected Azure workload placement.');
    const { observed, owner: id, createdAt } = await observeAzureManualIdentity(context.tokens, bound);
    if (createdAt !== bound.resourceCreatedAt) throw new Error('Azure workload creation time differs from the applied binding.');
    const properties = observed.body.properties as { configuration?: { ingress?: { fqdn?: string } } };
    const hostname = properties.configuration?.ingress?.fqdn;
    const verifiedHostname = binding.verifiedWebReleases?.[name]?.hostname;
    if ((verifiedHostname && verifiedHostname !== hostname) || (owner && owner !== id)
      || (bound.url && bound.url !== 'https://' + hostname)) throw new Error('Unexpected Azure workload ownership.');
    owner = id;
    return observed;
  };
  let firstRead: Awaited<ReturnType<typeof probe>> | undefined;
  if (boundRelease) {
    if (bindings.provider !== 'azure' || engine?.kind !== 'opentofu' || bindings.projectId !== context.connection.subscriptionId || bindings.environmentId !== context.connection.resourceGroup)
      return { blocked: 'The Azure connection does not match the subscription and resource group in the committed bindings.' };
    const applied = appliedReleaseOwner(params.project, context.environment, context.prefix);
    if ('blocked' in applied) return applied;
    owner = applied.owner;
    try {
      for (const name of selected) {
        const observed = await readBound(name);
        firstRead ??= observed;
      }
    } catch { return { blocked: 'Azure could not confirm the applied workload identity and managed environment. Check Azure access. To refresh older bindings, run hv_plan and hv_apply in the checkout holding the engine state, then commit the updated bindings.' }; }
  }
  const task = await azureBuildTaskFor(context, params.spec, owner ?? context.environment.id);
  if ('error' in task) return { blocked: task.error };
  if (boundRelease) {
    try {
      await verifyAzureReleaseRegistry(context.tokens, { id: task.registryId, loginServer: task.loginServer }, binding.buildRegistry ? { environmentId: owner! } : { shared: context.shared.label });
      if (task.taskId) await verifyAzureReleaseTask(context.tokens, task.taskId, owner);
    } catch { return { blocked: 'Azure could not verify the applied registry or its enabled build task. Check the committed bindings and Azure access.' }; }
  }
  const first = firstRead ?? await probe(idOf(selected[0]!));
  if (first.status !== 200 && first.status !== 404) return { blocked: `Hypervibe could not read ${selected[0]} on Azure (${azureError(first)}); try again.` };
  const firstImage = first.status === 404;
  if (firstImage) {
    // An absent selected service does not make an existing environment a first-image build.
    if (binding.imageEvidence === 'release' || binding.imageEvidence === 'bootstrap') return { blocked: `${selected[0]} does not exist. Run hv_plan scope="infrastructure" and hv_apply to create the workload from the saved image.` };
    if (binding.imageEvidence === 'unverified' && binding.imageCommit === source.commitSha) return { blocked: 'The saved image failed verification. Select a corrected commit before building a new first image.' };
    if (!await othersAbsent([selected[0]!])) return { blocked: 'Azure did not confirm that all workloads are absent. Run hv_deploy selecting the existing services before creating the missing workloads.' };
  }
  const images = azureReleaseState(ctx, context, boundRelease ? readBound : undefined);
  if (!firstImage && binding.image && binding.imageEvidence !== 'release' && selected.some(name => (environmentSpec.services[name]!.workloadKind ?? 'web') === 'web'
    && binding.verifiedWebReleases?.[name]?.image !== binding.image)) {
    // Older installations saved a build before rollout. Fence that seed even when today's candidate is different.
    images.save(() => ({ imageEvidence: 'unverified' }));
  }
  const released = await runLocalCommitRelease(params, source, selected, {
    cloudName: 'Azure', provider: 'azure', environmentId: context.environment.id, buildPhrase: 'with ACR Tasks', firstImage, createdNoun: 'workloads',
    resourceOf: idOf,
    build: (packaged) => {
      // The commit the apply already built: release that image instead of building again.
      const existing = azureBinding(ctx.repos.environments.findById(context.environment.id) ?? context.environment);
      if (!firstImage && existing.image && existing.imageCommit === packaged.commitSha) return Promise.resolve({ image: existing.image });
      return buildWithAcrTasks(context.tokens, { ...task, source: packaged });
    },
    recordImage: (image, packaged) => {
      if (firstImage) images.save(() => ({ image, imageCommit: packaged.commitSha, imageEvidence: 'bootstrap' }));
    },
    releaseWorkload: w => images.release(w, environmentSpec.services[w.name]!, source.commitSha,
      binding.verifiedWebReleases?.[w.name]?.hostname ?? targets.known.get(w.resource)?.originalHostname),
  });
  // This image initializes *new* workloads. A partial release must not advance the whole environment.
  if (!firstImage && 'results' in released
    && released.results.length === selected.length && released.results.every(result => result.status === 'released' && result.imageUri === released.results[0]?.imageUri)) {
    const image = released.results[0]?.imageUri;
    if (image && await othersAbsent(selected)) images.save(() => ({ image, imageCommit: source.commitSha, imageEvidence: 'release' }));
  }
  return released;
}

export async function prepareAzureRollback(ctx: CommandContext, params: EngineRollbackParams): Promise<PreparedRollback | { blocked: string }> {
  const { project, spec, environmentName, candidate } = params;
  const context = await resolveAzureEngineContext(ctx, project, environmentName);
  if ('blocked' in context) return context;
  const services = spec.environments[environmentName]!.services;
  const targets = azureImageWorkloads(context, services);
  if (targets.blocked) return { blocked: targets.blocked };
  const binding = azureBinding(context.environment);
  const verified = new Map<string, string>();
  for (const w of candidate.workloads) {
    if (targets.desired[w.name]?.id.toLowerCase() !== w.resource.toLowerCase() || targets.desired[w.name]?.kind !== w.kind)
      return { blocked: `The original Azure workload identity for ${w.name} could not be verified from the selected release.` };
    const observed = await azureRest(context.tokens, AZURE_SCOPES.arm, 'GET', `${ARM}${w.resource}?${APPS_API}`);
    const createdAt = azureWorkloadCreatedAt(observed.body);
    if (observed.status !== 200 || String(observed.body.id).toLowerCase() !== w.resource.toLowerCase() || !createdAt
      || (w.resourceCreatedAt ? createdAt !== w.resourceCreatedAt : !existedBeforeRelease(createdAt, candidate.runStartedAt))) {
      return { blocked: `Azure did not confirm the creation time of the released ${w.name} workload.` };
    }
    verified.set(w.name, createdAt);
  }
  const images = azureReleaseState(ctx, context);
  return {
    release: w => images.release(w, services[w.name]!, candidate.commit,
      binding.verifiedWebReleases?.[w.name]?.hostname ?? targets.known.get(w.resource)?.originalHostname, verified.get(w.name)!),
    completed: () => {
      const image = candidate.workloads[0]!.image;
      if (targets.known.size === candidate.workloads.length && candidate.workloads.every(w => w.image === image))
        images.save(() => ({ image, imageCommit: candidate.commit, imageEvidence: 'release' }));
    },
  };
}

/** Record a serving revision only after Azure confirms its public route and image. */
function azureReleaseState(ctx: CommandContext, context: AzureEngineContext, readBound?: (name: string) => Promise<RestResult>) {
  const save = (patch: (previous: AzureEngineBinding) => Partial<AzureEngineBinding>) => {
    const current = ctx.repos.environments.findById(context.environment.id)!;
    const previous = azureBindingToSave(current);
    ctx.repos.environments.updatePlatformBindings(current.id, { azure: { ...previous, kind: 'opentofu', ...patch(previous) } });
  };
  const release = async (workload: { name: string; resource: string; image: string; kind: string }, service: EnvironmentSpec['services'][string],
    commit: string, originalHostname?: string, expectedCreatedAt?: string) => {
    const { name, resource, kind, image } = workload;
    const target = { id: resource, name, image, expectedCreatedAt, ...(readBound ? { readCurrent: () => readBound(name) } : {}) };
    if (kind === 'cron') return releaseAzureJob(context.tokens, target);
    const result = await releaseAzureApp(context.tokens, { ...target, web: kind === 'web', healthCheckPath: service.healthCheckPath,
      strictHealth: strictHealthCheck(service), originalHostname });
    const revision = result.observedServing;
    if (result.status === 'released' && revision) save(previous => ({
      verifiedWebReleases: { ...previous.verifiedWebReleases, [name]: { ...revision, commit } },
    }));
    return result;
  };
  return { save, release };
}
