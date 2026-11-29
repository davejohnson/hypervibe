import { azureCiRegistry } from './azure-ci-registry.js';
import type { EngineCiReleaseTarget, GitHubOidcContext } from '../../../domain/ports/engine-ci.port.js';
import type { EngineCiBinding } from '../../../domain/spec/engine-ci-binding.js';
import type { ProjectSpec } from '../../../domain/spec/spec.schema.js';
import { AzureCiTokens } from './azure-ci-auth.js';
import { ARM, AZURE_SCOPES, azureRest } from './azure-ops.client.js';
import { APPS_API, AZURE_DOCKERFILE, azureReleaseDockerfile, buildWithAcrTasks, releaseAzureApp, releaseAzureJob } from './azure-release.client.js';

export async function createAzureCiReleaseTarget(binding: EngineCiBinding, context: GitHubOidcContext, spec: ProjectSpec): Promise<EngineCiReleaseTarget> {
  const a = binding.azure!; const deadline = context.deadlineMs ?? Date.now() + 35 * 60_000;
  if (!a.buildTaskId) throw new Error('Azure CI requires the applied environment build task.');
  const tokens = new AzureCiTokens(binding, context); await tokens.get(AZURE_SCOPES.arm);
  const inspect = async (name: string) => {
    if (Date.now() + 30_000 >= deadline) throw new Error('The release observation deadline has elapsed.');
    const w = binding.services[name]!;
    const r = await azureRest(tokens, AZURE_SCOPES.arm, 'GET', `${ARM}${w.serviceId}?${APPS_API}`);
    const p = r.body.properties as { environmentId?: string; managedEnvironmentId?: string; template?: Record<string, unknown> } | undefined;
    if (r.status !== 200 || typeof r.body.id !== 'string' || r.body.id.toLowerCase() !== w.serviceId.toLowerCase()
      || String(r.body.location).toLowerCase() !== w.region.toLowerCase() || !w.managedEnvironmentId
      || (p?.environmentId ?? p?.managedEnvironmentId)?.toLowerCase() !== w.managedEnvironmentId.toLowerCase()
      || !Array.isArray(p?.template?.containers) || !(p.template.containers as Array<{ name?: string }>).some((c) => c.name === 'app')) throw new Error('Azure did not confirm the exact workload and its managed environment before release.');
    return r;
  };
  return { cloudName: 'Azure', buildPhrase: 'with ACR Tasks', format: 'tar.gz', dockerfileName: AZURE_DOCKERFILE,
    dockerfileFor: azureReleaseDockerfile, redact: tokens.redact,
    preflight: async () => {
      const expected = azureCiRegistry({ subscriptionId: a.subscriptionId, resourceGroup: a.resourceGroup, environmentId: binding.environmentId });
      if (a.registryId.toLowerCase() !== expected.id.toLowerCase() || a.registryLoginServer !== expected.loginServer) throw new Error('CI can build only in its applied environment registry.');
      // This version reports the permission mode that ACR Tasks data-plane access depends on.
      const observed = await azureRest(tokens, AZURE_SCOPES.arm, 'GET', `${ARM}${a.registryId}?api-version=2025-11-01`);
      const tags = observed.body.tags as Record<string, unknown> | undefined;
      const properties = observed.body.properties as { loginServer?: string; provisioningState?: string; roleAssignmentMode?: string } | undefined;
      if (observed.status !== 200 || String(observed.body.id).toLowerCase() !== a.registryId.toLowerCase() || properties?.loginServer !== a.registryLoginServer
        || properties.provisioningState !== 'Succeeded' || properties.roleAssignmentMode !== 'LegacyRegistryPermissions'
        || tags?.['managed-by'] !== 'hypervibe' || tags?.['hv-environment'] !== binding.environmentId.toLowerCase()) throw new Error('Azure did not confirm the dedicated build registry identity, supported permissions mode and environment ownership.');
      const task = await azureRest(tokens, AZURE_SCOPES.arm, 'GET', `${ARM}${a.buildTaskId}?api-version=2019-06-01-preview`);
      if (task.status !== 200 || String(task.body.id).toLowerCase() !== a.buildTaskId!.toLowerCase() || (task.body.properties as { status?: string } | undefined)?.status !== 'Enabled') throw new Error('Azure did not confirm the exact enabled environment build task.');
      for (const name of Object.keys(binding.services).sort()) await inspect(name);
    },
    build: (source) => buildWithAcrTasks(tokens, { registryId: a.registryId, loginServer: a.registryLoginServer, taskId: a.buildTaskId, source, deadlineMs: deadline }),
    releaseWorkload: async ({ name, image }) => {
      const workload = binding.services[name]!;
      const waitMs = Math.max(1, deadline - Date.now());
      const params = { id: workload.serviceId, name, image, waitMs, readCurrent: () => inspect(name) };
      if (workload.workloadKind === 'cron') return releaseAzureJob(tokens, params);
      return releaseAzureApp(tokens, { ...params, web: workload.workloadKind === 'web', fetchTimeoutMs: Math.min(3 * 60_000, waitMs),
        healthCheckPath: spec.environments[binding.environmentName]!.services[name]!.healthCheckPath, strictHealth: true });
    },
  };
}
