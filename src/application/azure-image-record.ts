import type { Environment } from '../domain/entities/environment.entity.js';
import type { EnvironmentSpec } from '../domain/spec/spec.schema.js';
import { ARM, AZURE_SCOPES, azureRest } from '../adapters/providers/azure/azure-ops.client.js';
import { APPS_API, inspectAzureWorkloadImage } from '../adapters/providers/azure/azure-release.client.js';
import { strictHealthCheck } from '../domain/services/release-health.js';
import { azureBinding, azureImageWorkloads, type AzureEngineContext } from './infrastructure-engine-azure.js';

/**
 * True when this computer has no record of the environment's image. Whether workloads exist is then asked of Azure:
 * the saved service bindings cannot answer it, because an apply can create the workloads and fail before saving them
 * (observed live on 2026-12-01).
 */
export function lacksAzureImageRecord(environment: Environment): boolean {
  const azure = environment.platformBindings.azure as { kind?: string; image?: string; tornDownAt?: string } | undefined;
  return azure?.kind === 'opentofu' && !azure.image && !azure.tornDownAt;
}

/**
 * The image record of an environment whose workloads exist, read from Azure. A release keeps this record on the
 * computer that made it, so every other computer starts here. The record is rebuilt only when every existing
 * workload runs one image from the environment's own registry and each is verified on it, which is what the
 * record means after a complete release. Anything less is reported as unknown, never as "nothing is running".
 */
export async function readAzureImageRecord(context: AzureEngineContext, services: EnvironmentSpec['services']):
  Promise<{ image: string; imageEvidence: 'release' } | undefined | { unknown: string }> {
  const workloads = azureImageWorkloads(context, services);
  if (workloads.blocked) return { unknown: workloads.blocked };
  const running = new Map<string, string>();
  for (const workload of workloads.known.values()) {
    const observed = await azureRest(context.tokens, AZURE_SCOPES.arm, 'GET', `${ARM}${workload.id}?${APPS_API}`).catch(() => undefined);
    if (observed?.status === 404) continue;
    const containers = (observed?.body.properties as { template?: { containers?: Array<{ name?: string; image?: string }> } } | undefined)?.template?.containers;
    const image = observed?.status === 200 ? containers?.find(container => container.name === 'app')?.image : undefined;
    if (!image) return { unknown: `Azure could not confirm the running image of ${workload.name}. Check the Azure connection and try again.` };
    running.set(workload.id, image);
  }
  if (!running.size) return;
  const images = [...new Set(running.values())];
  const registry = azureBinding(context.environment).buildRegistry?.loginServer;
  if (images.length !== 1) return { unknown: 'The existing Azure workloads run different images, so this computer cannot tell which one new workloads should start from. Release every service from one commit with hv_deploy, then try again.' };
  const image = images[0]!;
  if (registry && !image.startsWith(registry + '/')) return { unknown: 'The existing Azure workloads run an image from outside this environment\'s registry.' };
  for (const workload of workloads.known.values()) {
    if (!running.has(workload.id)) continue;
    const service = services[workload.name];
    const state = await inspectAzureWorkloadImage(context.tokens, { id: workload.id, name: workload.name, image, web: workload.kind === 'web', originalHostname: workload.originalHostname,
      strictHealth: service ? strictHealthCheck(service) : true, healthCheckPath: service?.healthCheckPath }).catch(() => 'unknown' as const);
    if (state !== 'verified') return { unknown: `Azure did not confirm that ${workload.name} is healthy on its current image. Check it with hv_status, then try again.` };
  }
  return { image, imageEvidence: 'release' };
}

/**
 * Rebuilds the record on a computer that has none, and saves it locally. Returns the reason to stop when the
 * workloads exist but Azure could not say what they run.
 */
export async function ensureAzureImageRecord(update: (id: string, bindings: Record<string, unknown>) => Environment | null,
  context: AzureEngineContext, services: EnvironmentSpec['services']): Promise<string | undefined> {
  if (!lacksAzureImageRecord(context.environment)) return;
  const read = await readAzureImageRecord(context, services);
  if (!read) return;
  if ('unknown' in read) return read.unknown;
  context.environment = update(context.environment.id, { azure: { ...azureBinding(context.environment), ...read } }) ?? context.environment;
}
