import { setTimeout as delay } from 'node:timers/promises';
import type { EngineConfiguration, EngineStateIdentity } from '../../../domain/ports/infrastructure-engine.port.js';
import { artifactRegistryRepositoryName, buildArtifactRegistryConfiguration } from './tofu/gcp-project.backend.js';

/**
 * A release pushes its image to the repository in the environment's own region.
 * Project setup creates one repository, in the region chosen at setup; an
 * environment in any other region needs its own before it can be released.
 * Images outlive any one environment, so the repository never lives in an
 * environment's state: each region has one project-shared state.
 */
export function imageRepositoryState(projectId: string, region: string, environmentProjectId?: string): EngineStateIdentity {
  const environmentId = environmentProjectId ? `image_repository_${environmentProjectId}_${region}` : `image-repository-${region}`;
  return { provider: 'gcp', projectId, environmentId, partition: 'project-shared' };
}

export function imageRepositoryConfiguration(gcpProjectId: string, region: string): EngineConfiguration {
  return buildArtifactRegistryConfiguration({ projectId: gcpProjectId, region });
}

export type ImageRepositoryObservation = { state: 'present' } | { state: 'absent' } | { state: 'unknown'; reason: string };

/** Only a provider-confirmed 404 is absence; any other failure blocks instead of creating. */
export async function observeImageRepository(token: string, gcpProjectId: string, region: string,
  request: typeof fetch = fetch, waitForNewAccess = false): Promise<ImageRepositoryObservation> {
  const name = artifactRegistryRepositoryName(gcpProjectId, region);
  let response: Response;
  try {
    const read = () => request(`https://artifactregistry.googleapis.com/v1/${name}`, {
      headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000),
    });
    response = await read();
    const waits = waitForNewAccess ? [3_000, 8_000, 15_000] : [];
    while (response.status === 403) {
      // A disabled service needs setup. Waiting for an IAM grant cannot enable it.
      if (/\bSERVICE_DISABLED\b|\bAPI (?:has not been used|is (?:not enabled|disabled)|not enabled)\b/i.test(await response.text())) {
        return { state: 'unknown', reason: `The Artifact Registry API is disabled in ${gcpProjectId}. Review Google Cloud setup for this project, then retry the plan.` };
      }
      const wait = waits.shift();
      if (!wait) break;
      await delay(wait);
      response = await read();
    }
  } catch {
    return { state: 'unknown', reason: `Google could not be reached to check the image repository in ${region}. Nothing was planned; try again.` };
  }
  if (response.status === 404) return { state: 'absent' };
  // Seen live on 2026-12-01: for a minute or two after project setup Google answers 403 while the new access takes effect.
  if (!response.ok) return { state: 'unknown', reason: `Google did not confirm whether the image repository in ${region} exists (HTTP ${response.status}). Nothing was planned.`
    + (response.status === 403 ? ' If this Google project was set up in the last few minutes, its new access may still be taking effect: try again in a minute or two.' : '') };
  const body = await response.json().catch(() => undefined) as { name?: string; format?: string } | undefined;
  if (!body) return { state: 'unknown', reason: `Google did not return the image repository details for ${region}. Nothing was planned. Please try again.` };
  if (body.name !== name || body.format !== 'DOCKER') {
    return { state: 'unknown', reason: `The image repository in ${region} exists but is not a Docker repository Hypervibe can release to.` };
  }
  return { state: 'present' };
}
