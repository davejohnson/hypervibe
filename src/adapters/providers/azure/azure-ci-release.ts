import { azureCiRegistry } from './azure-ci-registry.js';
import type { EngineCiReleaseTarget, GitHubOidcContext } from '../../../domain/ports/engine-ci.port.js';
import type { EngineCiBinding } from '../../../domain/spec/engine-ci-binding.js';
import type { ProjectSpec } from '../../../domain/spec/spec.schema.js';
import { AzureCiTokens } from './azure-ci-auth.js';
import { observeAzureReleaseWorkload, verifyAzureReleaseRegistry, verifyAzureReleaseTask } from './azure-release-observation.js';
import { AZURE_SCOPES } from './azure-ops.client.js';
import { AZURE_DOCKERFILE, azureReleaseDockerfile, buildWithAcrTasks, releaseAzureApp, releaseAzureJob } from './azure-release.client.js';

export async function createAzureCiReleaseTarget(binding: EngineCiBinding, context: GitHubOidcContext, spec: ProjectSpec): Promise<EngineCiReleaseTarget> {
  const a = binding.azure!; const deadline = context.deadlineMs ?? Date.now() + 35 * 60_000;
  if (!a.buildTaskId) throw new Error('Azure CI requires the applied environment build task.');
  const tokens = new AzureCiTokens(binding, context); await tokens.get(AZURE_SCOPES.arm);
  const inspect = async (name: string) => {
    if (Date.now() + 30_000 >= deadline) throw new Error('The release observation deadline has elapsed.');
    return observeAzureReleaseWorkload(tokens, binding.services[name]!);
  };
  return { cloudName: 'Azure', buildPhrase: 'with ACR Tasks', format: 'tar.gz', dockerfileName: AZURE_DOCKERFILE,
    dockerfileFor: azureReleaseDockerfile, redact: tokens.redact,
    preflight: async () => {
      const expected = azureCiRegistry({ subscriptionId: a.subscriptionId, resourceGroup: a.resourceGroup, environmentId: binding.environmentId });
      if (a.registryId.toLowerCase() !== expected.id.toLowerCase() || a.registryLoginServer !== expected.loginServer) throw new Error('CI can build only in its applied environment registry.');
      await verifyAzureReleaseRegistry(tokens, expected, { environmentId: binding.environmentId.toLowerCase() });
      await verifyAzureReleaseTask(tokens, a.buildTaskId!);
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
