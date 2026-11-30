import type { Environment } from '../domain/entities/environment.entity.js';
import type { EngineStateIdentity } from '../domain/ports/infrastructure-engine.port.js';
import { projectStateBindingSchema, type ProjectStateBinding } from '../domain/spec/project-engine-state.js';
import { canonicalJsonSha256 } from '../lib/canonical-json.js';

export type Partition = ProjectStateBinding['partitions'][number];
export const samePartition = (a: Partition, b: Partition) => a.partition === b.partition && a.environmentId === b.environmentId;
export const currentBinding = (environment: Environment) => environment.platformBindings.projectState === undefined
  ? undefined : projectStateBindingSchema.parse(environment.platformBindings.projectState);

export function projectOwnsSharedPartition(state: EngineStateIdentity, environments: Environment[]) {
  return state.partition === 'project-shared' && environments.some(environment => {
    const binding = currentBinding(environment);
    return binding?.project === state.projectId && binding.store.provider === state.provider &&
      binding.partitions.some(partition => samePartition(partition, state));
  });
}

/** A shared engine path has one writable home across all environments, including during transfer. */
export function sharedProjectPartitions(target: {environment: Environment; partitions: EngineStateIdentity[];
  accepts: (store: ProjectStateBinding['store']) => boolean}, environments: Environment[], repository: string) {
  const own = currentBinding(target.environment);
  const peers = environments.filter(environment => environment.id !== target.environment.id).flatMap(environment => {
    const binding = currentBinding(environment);
    return binding ? [binding] : [];
  });
  const stores = peers.filter(peer => peer.stage === 'active' && peer.project === target.environment.projectId && peer.repository === repository && target.accepts(peer.store));
  const existing = stores.find(store => store.partitions.some(p => p.lineage)) ?? stores[0];
  const destination = own ?? existing;
  const inherited: Partition[] = [];
  for (const state of target.partitions.filter(state => state.partition === 'project-shared')) {
    const claims = peers.filter(peer => peer.store.provider === state.provider && peer.partitions.some(p => samePartition(p, state)));
    const saved = own?.partitions.find(p => samePartition(p, state));
    if (claims.some(peer => !destination || peer.project !== state.projectId || peer.repository !== repository ||
      canonicalJsonSha256(peer.store) !== canonicalJsonSha256(destination.store))) {
      return { blocked: 'Another environment is connecting this shared infrastructure to a project store. Finish its transfer and use the same cloud target.' } as const;
    }
    const active = claims.filter(peer => peer.stage === 'active').flatMap(peer => peer.partitions.filter(p => samePartition(p, state)));
    if (claims.length && !active.length && !saved?.lineage) {
      return { blocked: 'Finish the earlier environment’s project state transfer before connecting the shared infrastructure here.' } as const;
    }
    if (!active.length && !saved?.lineage) continue;
    const lineages = new Set([...active, ...(saved ? [saved] : [])].flatMap(p => p.lineage ? [p.lineage] : []));
    if (lineages.size > 1) return { blocked: 'The environments record different cloud state histories for this shared infrastructure. Check their committed bindings.' } as const;
    const [lineage] = lineages;
    inherited.push({ environmentId: state.environmentId, partition: state.partition, ...(lineage && {lineage}) });
  }
  return { existing, inherited } as const;
}
