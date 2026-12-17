import { z } from 'zod';
import type { WorkloadKind } from '../adapters/providers/gcp/gcp-cloud-run.client.js';
import { engineKey, RELEASE_JOB_KEY, gcpEngineBackend } from '../adapters/providers/gcp/tofu/gcp-engine.backend.js';
import type { OpenTofuEngine } from '../adapters/engine/opentofu/engine.js';
import type { EngineContext } from './infrastructure-engine.js';

/** Retain an explicit unknown after an inconclusive read so it cannot be recovered as an untouched legacy binding. */
export interface GcpReleaseIdentity { resourceUid?: string; environmentLabel?: string; releaseIdentityUnknown?: true }
export const unknownReleaseIdentity: GcpReleaseIdentity = { releaseIdentityUnknown: true };
const types: Record<WorkloadKind, string> = { services: 'service', jobs: 'job', workerPools: 'worker_pool' };
export function releaseAddress(kind: WorkloadKind, name: string, releaseJob = false): string {
  return 'google_cloud_run_v2_' + types[kind] + '.' + (releaseJob ? RELEASE_JOB_KEY : engineKey(name));
}

/** Only a confirmed creation or deletion of the workload changes its binding. Grouped actions may also change IAM. */
export function releaseWorkloadChanges(shownPlan: unknown) {
  const { resource_changes } = z.object({ resource_changes: z.array(z.object({ address: z.string(), mode: z.string(),
    change: z.object({ actions: z.array(z.string()), importing: z.unknown().optional() }) })) }).parse(shownPlan);
  const seen = new Set<string>(), changes = new Map<string, 'created' | 'deleted'>();
  for (const { address, mode, change } of resource_changes) {
    if (mode !== 'managed' || !/^google_cloud_run_v2_(service|job|worker_pool)\./.test(address)) continue;
    if (seen.has(address)) { changes.delete(address); continue; }
    seen.add(address);
    if (change.importing != null) continue;
    const actions = change.actions;
    if (actions.length === 1 && actions[0] === 'delete') changes.set(address, 'deleted');
    if ((actions.length === 1 && actions[0] === 'create')
      || (actions.length === 2 && actions.includes('create') && actions.includes('delete'))) changes.set(address, 'created');
  }
  return changes;
}

const rowSchema = z.object({
  address: z.string(), type: z.string(), mode: z.literal('managed'), tainted: z.literal(false).optional(),
  values: z.object({ id: z.string(), uid: z.string().min(1), labels: z.record(z.string(), z.string()).optional() }),
});
/** Only project the provider's native identities from the local environment's private state. */
export async function retainedReleaseIdentities(engine: Pick<OpenTofuEngine, 'inspectState'>, context: Pick<EngineContext, 'state' | 'auth' | 'gcpProjectId'>) {
  const result = await engine.inspectState({ backend: gcpEngineBackend, state: context.state, auth: context.auth,
    configuration: gcpEngineBackend.buildAuthenticationProbe({ projectId: context.gcpProjectId }), project: state => {
      const rows = z.object({ values: z.object({ root_module: z.object({ resources: z.array(z.unknown()) }) }) }).parse(state);
      const identities = new Map<string, { id: string; identity: GcpReleaseIdentity }>();
      for (const raw of rows.values.root_module.resources) {
        const item = rowSchema.safeParse(raw);
        if (!item.success) continue;
        const { address, type, values } = item.data;
        if (!address.startsWith(type + '.') || !/^google_cloud_run_v2_(service|worker_pool|job)$/.test(type)) continue;
        if (identities.has(address)) throw new Error('Duplicate workload address in private state.');
        const environmentLabel = values.labels?.['hv-environment'];
        identities.set(address, { id: values.id, identity: { resourceUid: values.uid, ...(environmentLabel !== undefined ? { environmentLabel } : {}) } });
      }
      return identities;
    } });
  return result.ok && result.present ? result.value : undefined;
}
