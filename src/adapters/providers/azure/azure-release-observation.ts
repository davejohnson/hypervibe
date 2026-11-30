import { ARM, AZURE_SCOPES, azureRest, type AzureTokenProvider } from './azure-ops.client.js';
import { APPS_API } from './azure-release.client.js';
import { workloadOwnerTag, type EngineWorkloadBinding } from '../../../domain/ports/workload-diagnostics.port.js';
import type { AzureBuildRegistry } from '../../../domain/spec/engine-ci-registry.js';

export async function observeAzureReleaseWorkload(tokens: AzureTokenProvider, bound: EngineWorkloadBinding) {
  const r = await azureRest(tokens, AZURE_SCOPES.arm, 'GET', `${ARM}${bound.serviceId}?${APPS_API}`);
  const p = r.body.properties as { environmentId?: string; managedEnvironmentId?: string; template?: { containers?: Array<{ name?: string }> } } | undefined;
  if (r.status !== 200 || String(r.body.id).toLowerCase() !== bound.serviceId.toLowerCase()
    || String(r.body.location).toLowerCase() !== bound.region.toLowerCase() || !bound.managedEnvironmentId
    || (p?.environmentId ?? p?.managedEnvironmentId)?.toLowerCase() !== bound.managedEnvironmentId.toLowerCase()
    || !Array.isArray(p?.template?.containers) || !p.template.containers.some(c => c.name === 'app')) throw new Error('Azure did not confirm the exact workload and its managed environment before release.');
  return r;
}

export async function verifyAzureReleaseRegistry(tokens: AzureTokenProvider, registry: AzureBuildRegistry, owner: { environmentId: string } | { shared: string }) {
  const r = await azureRest(tokens, AZURE_SCOPES.arm, 'GET', `${ARM}${registry.id}?api-version=2025-11-01`);
  const tags = r.body.tags as Record<string, unknown> | undefined;
  const p = r.body.properties as { loginServer?: string; provisioningState?: string; roleAssignmentMode?: string } | undefined;
  if (r.status !== 200 || String(r.body.id).toLowerCase() !== registry.id.toLowerCase() || p?.loginServer !== registry.loginServer
    || p.provisioningState !== 'Succeeded' || ('environmentId' in owner && (p.roleAssignmentMode !== 'LegacyRegistryPermissions' || tags?.['hv-environment'] !== owner.environmentId))
    || ('shared' in owner && tags?.['hv-shared'] !== owner.shared) || tags?.['managed-by'] !== 'hypervibe') throw new Error('Azure did not confirm the build registry identity, permissions mode and environment ownership.');
}

export async function verifyAzureReleaseTask(tokens: AzureTokenProvider, id: string, expectedOwner?: string) {
  const task = await azureRest(tokens, AZURE_SCOPES.arm, 'GET', `${ARM}${id}?api-version=2019-06-01-preview`);
  const tags = task.body.tags as Record<string, unknown> | undefined;
  if (task.status !== 200 || String(task.body.id).toLowerCase() !== id.toLowerCase() || (task.body.properties as { status?: string } | undefined)?.status !== 'Enabled'
    || expectedOwner && (tags?.['managed-by'] !== 'hypervibe' || tags?.['hv-environment'] !== expectedOwner)) throw new Error('Azure did not confirm the exact enabled environment build task.');
}

/** ARM paths are reusable. Bind a manual release to the creation time of the applied resource. */
export async function observeAzureManualIdentity(tokens: AzureTokenProvider, bound: EngineWorkloadBinding) {
  const observed = await observeAzureReleaseWorkload(tokens, bound);
  const createdAt = (observed.body.systemData as { createdAt?: unknown } | undefined)?.createdAt;
  const owner = workloadOwnerTag(observed.body.tags);
  if (!owner || bound.ownerEnvironmentId && owner !== bound.ownerEnvironmentId
    || typeof createdAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(createdAt)
    || !Number.isFinite(Date.parse(createdAt))) throw new Error('Azure did not confirm the workload owner and creation time.');
  return { observed, owner, createdAt };
}
