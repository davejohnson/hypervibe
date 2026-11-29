import { observeAzureReleaseWorkload, verifyAzureReleaseRegistry, verifyAzureReleaseTask } from '../adapters/providers/azure/azure-release-observation.js';
import { workloadBinding, workloadOwnerTag } from '../domain/ports/workload-diagnostics.port.js';
import { strictHealthCheck } from '../domain/services/release-health.js';
import {
  APPS_API, AZURE_DOCKERFILE, azureReleaseDockerfile, buildWithAcrTasks, releaseAzureApp, releaseAzureJob,
} from '../adapters/providers/azure/azure-release.client.js';
import type { Project } from '../domain/entities/project.entity.js';
import type { ProjectRuntime } from '../domain/spec/project-runtime.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import { ARM, AZURE_SCOPES, azureError, azureRest } from '../adapters/providers/azure/azure-ops.client.js';
import type { CommandContext } from './context.js';
import { azureCiRegistry, type AzureBuildRegistry } from '../adapters/providers/azure/azure-ci-registry.js';
import { engineCiIntent } from '../domain/spec/engine-ci.js';
import { presentBuildTokenKey } from './engine-secrets.js';
import { azureBuildTaskName } from '../adapters/providers/azure/azure-build-task.js';
import { azureEnvironmentSecretStore, azureBinding, azureBindingToSave, azureImageWorkloads, resolveAzureEngineContext, type AzureEngineBinding, type AzureEngineContext } from './infrastructure-engine-azure.js';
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
export async function releaseAzureEngineServices(ctx: CommandContext, params: {
  project: Project; spec: ProjectSpec; environmentName: string; specRevision: number; services?: string[]; sourceDirectory?: string;
}): Promise<{ results: EngineReleaseResult[]; applyRunId: string; source?: { kind: 'local-commit'; revision: string; commitSha: string; uncommittedChangesExcluded?: boolean } } | { blocked: string }> {
  const environmentSpec = params.spec.environments[params.environmentName]!;
  if (releaseCommandFor(environmentSpec)) return { blocked: 'Release commands are not available on Azure yet; run migrations when the app starts instead.' };
  if (!params.sourceDirectory) return { blocked: 'Azure releases build from this project\'s local git repository; run Hypervibe from the repository.' };
  const context = await resolveAzureEngineContext(ctx, params.project, params.environmentName);
  if ('blocked' in context) return context;
  const workloads = selectReleaseWorkloads(environmentSpec, params.services);
  if ('blocked' in workloads) return workloads;
  const { selected, startCommand } = workloads;
  if (!selected.length) return { blocked: 'There are no Azure workloads to release in this environment.' };
  const source = await azureLocalSource(params.sourceDirectory, (repositoryDockerfile) => azureReleaseDockerfile({
    ...(repositoryDockerfile ? { repositoryDockerfile } : {}), ...(params.spec.runtime ? { runtime: params.spec.runtime as ProjectRuntime } : {}), ...(startCommand ? { startCommand } : {}),
  }));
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
  const needsBindings = checkoutRequiresReleaseBindings(params.sourceDirectory, context.state, context.buildState);
  const boundRelease = needsBindings || (engine?.kind === 'opentofu' && Boolean(Object.keys(bindings.services ?? {}).length || binding.imageEvidence === 'release'));
  let owner: string | undefined;
  const readBound = async (name: string) => {
    const bound = workloadBinding(context.environment, name);
    const parent = `/subscriptions/${context.connection.subscriptionId}/resourceGroups/${context.connection.resourceGroup}/providers/Microsoft.App/managedEnvironments/`.toLowerCase();
    const managed = bound.managedEnvironmentId?.toLowerCase();
    if (!managed?.startsWith(parent) || !/^hv-[a-z0-9-]+-apps$/.test(managed.slice(parent.length))
      || (environmentSpec.hosting.region && bound.region.toLowerCase() !== environmentSpec.hosting.region.toLowerCase())) throw new Error('Unexpected Azure workload placement.');
    const observed = await observeAzureReleaseWorkload(context.tokens, bound);
    const id = workloadOwnerTag(observed.body.tags);
    const properties = observed.body.properties as { configuration?: { ingress?: { fqdn?: string } } };
    const hostname = properties.configuration?.ingress?.fqdn;
    const verifiedHostname = binding.verifiedWebReleases?.[name]?.hostname;
    if ((verifiedHostname && verifiedHostname !== hostname) || !id || (bound.ownerEnvironmentId !== undefined && bound.ownerEnvironmentId !== id) || (owner && owner !== id)
      || (bound.url && bound.url !== 'https://' + hostname)
      || (!bound.ownerEnvironmentId && !owner && id !== context.environment.id && !binding.buildRegistry && !bound.url && !verifiedHostname)) throw new Error('Unexpected Azure workload ownership.');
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
    } catch { return { blocked: 'Azure could not confirm the bound workloads, their managed environment and ownership. Check the committed bindings and Azure access.' }; }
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
  const save = (patch: (previous: AzureEngineBinding) => Partial<AzureEngineBinding>) => {
    const current = ctx.repos.environments.findById(context.environment.id)!;
    const previous = azureBindingToSave(current);
    ctx.repos.environments.updatePlatformBindings(current.id, { azure: { ...previous, kind: 'opentofu', ...patch(previous) } });
  };
  if (!firstImage && binding.image && binding.imageEvidence !== 'release' && selected.some(name => (environmentSpec.services[name]!.workloadKind ?? 'web') === 'web'
    && binding.verifiedWebReleases?.[name]?.image !== binding.image)) {
    // Older installations saved a build before rollout. Fence that seed even when today's candidate is different.
    save(() => ({ imageEvidence: 'unverified' }));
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
      if (firstImage) save(() => ({ image, imageCommit: packaged.commitSha, imageEvidence: 'bootstrap' }));
    },
    releaseWorkload: async ({ name, kind, resource, image }) => {
      const target = { id: resource, name, image, ...(boundRelease ? { readCurrent: () => readBound(name) } : {}) };
      if (kind === 'cron') return releaseAzureJob(context.tokens, target);
      const result = await releaseAzureApp(context.tokens, { ...target, web: kind === 'web',
        healthCheckPath: environmentSpec.services[name]!.healthCheckPath, strictHealth: strictHealthCheck(environmentSpec.services[name]!),
        originalHostname: binding.verifiedWebReleases?.[name]?.hostname ?? targets.known.get(resource)?.originalHostname });
      const revision = result.observedServing;
      if (result.status === 'released' && revision) save(previous => ({
        verifiedWebReleases: { ...previous.verifiedWebReleases, [name]: { ...revision, commit: source.commitSha } },
      }));
      return result;
    },
  });
  // This image initializes *new* workloads. A partial release must not advance the whole environment.
  if (!firstImage && 'results' in released
    && released.results.length === selected.length && released.results.every(result => result.status === 'released' && result.imageUri === released.results[0]?.imageUri)) {
    const image = released.results[0]?.imageUri;
    if (image && await othersAbsent(selected)) save(() => ({ image, imageCommit: source.commitSha, imageEvidence: 'release' }));
  }
  return released;
}
