import { z } from 'zod';
import {
  CLOUD_RUN_RUNTIME_QUEUE_ROLES,
  CLOUD_RUN_RUNTIME_VERTEX_AI_ROLES,
  GCS_PREPARE_ADDONS,
  QUEUE_PREPARE_ADDON,
  VERTEX_AI_PREPARE_ADDON,
  WORKER_QUEUE_PREPARE_ADDON,
} from '../../../domain/services/cloud-prepare.js';
import { fetchWithRetry } from '../../../utils/fetch-retry.js';

/** The original operator's local preparation record is optional for project state.
 * Resolve the project number and verify the requested add-on against Google's
 * service and IAM observations before a second installation can plan it. */
export async function readGoogleProjectManagementAccess(input: {
  project: string; deployment: string; runtime?: string; token: string; storage: boolean; queues: boolean; workerQueue?: boolean; vertexAi?: boolean;
}, fetcher: typeof fetch = fetchWithRetry) {
  const unavailable = {
    storage: false,
    queues: false,
    ...(input.workerQueue !== undefined ? { workerQueue: false } : {}),
    ...(input.vertexAi !== undefined ? { vertexAi: false } : {}),
  };
  try {
    const headers = { Authorization: 'Bearer ' + input.token, 'Content-Type': 'application/json' };
    const get = async (url: string, body?: object): Promise<unknown> => {
      const response = await fetcher(url, { headers, ...(body && { method: 'POST', body: JSON.stringify(body) }) });
      return response.ok ? response.json() : undefined;
    };
    const base = 'https://cloudresourcemanager.googleapis.com/v3/projects/';
    const project = z.object({ name: z.string().regex(/^projects\/[1-9]\d*$/), projectId: z.literal(input.project), state: z.literal('ACTIVE') })
      .parse(await get(base + encodeURIComponent(input.project)));
    const policy = z.object({ bindings: z.array(z.object({ role: z.string(), members: z.array(z.string()), condition: z.unknown().optional() })) })
      .parse(await get(base + project.name.slice('projects/'.length) + ':getIamPolicy', { options: { requestedPolicyVersion: 3 } }));
    const has = (email: string | undefined, role: string) => !!email && policy.bindings.some(b => !b.condition && b.role === role && b.members.includes('serviceAccount:' + email));
    const enabled = async (api: string) => {
      const name = project.name + '/services/' + api;
      return z.object({ name: z.literal(name), state: z.literal('ENABLED') }).safeParse(await get('https://serviceusage.googleapis.com/v1/' + name)).success;
    };
    const [storage, queues, workerQueue, vertexAi] = await Promise.all([
      input.storage && GCS_PREPARE_ADDONS.lifecycle.requiredRoles.every(r => has(input.deployment, r)) && enabled('storage.googleapis.com'),
      input.queues && QUEUE_PREPARE_ADDON.requiredRoles.every(r => has(input.deployment, r)) &&
        CLOUD_RUN_RUNTIME_QUEUE_ROLES.every(r => has(input.runtime, r)) && enabled('pubsub.googleapis.com'),
      Boolean(input.workerQueue) && WORKER_QUEUE_PREPARE_ADDON.requiredRoles.every(r => has(input.deployment, r)) && enabled('cloudtasks.googleapis.com'),
      Boolean(input.vertexAi)
        && CLOUD_RUN_RUNTIME_VERTEX_AI_ROLES.every(r => has(input.runtime ?? input.deployment, r))
        && VERTEX_AI_PREPARE_ADDON.requiredApis.every((api) => api === 'aiplatform.googleapis.com')
        && enabled('aiplatform.googleapis.com'),
    ]);
    return {
      storage,
      queues,
      ...(input.workerQueue !== undefined ? { workerQueue } : {}),
      ...(input.vertexAi !== undefined ? { vertexAi } : {}),
    };
  } catch { return unavailable; }
}
