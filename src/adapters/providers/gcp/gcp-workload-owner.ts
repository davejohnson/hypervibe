import { gcpWorkloadLabel } from './tofu/gcp-engine.backend.js';

type SavedOwner = { resourceUid?: string; environmentLabel?: string; releaseIdentityUnknown?: boolean };
type ObservedOwner = { uid?: string; name?: string; labels?: Record<string, string> };

export function retainedGoogleWorkloadOwner(binding: SavedOwner, value: ObservedOwner, fullName: string, logicalService: string): boolean {
  return Boolean(binding.resourceUid && !binding.releaseIdentityUnknown && binding.resourceUid === value.uid && value.name === fullName
    && (value.labels?.['hv-environment'] === undefined || value.labels['hv-environment'] === binding.environmentLabel)
    && value.labels?.['managed-by'] === 'hypervibe'
    && value.labels?.['hv-service'] === gcpWorkloadLabel(logicalService));
}

/** Older unpinned deployments can report readiness, but a saved UID can never be silently replaced. */
export function workerPoolEvidence(binding: SavedOwner, pool: ObservedOwner & {
    generation?: string; observedGeneration?: string; reconciling?: boolean; deleteTime?: string;
    terminalCondition?: { state?: string };
  }, fullName: string, service: string) {
  if (binding.releaseIdentityUnknown || pool.deleteTime || (pool.name !== undefined && pool.name !== fullName)
    || (binding.resourceUid && !retainedGoogleWorkloadOwner(binding, pool, fullName, service))) {
    return { status: 'unknown', current: false };
  }
  if (pool.reconciling || pool.generation !== pool.observedGeneration || (binding.resourceUid && !pool.generation)) {
    return { status: 'deploying', current: false };
  }
  const state = pool.terminalCondition?.state;
  const status = state === 'CONDITION_SUCCEEDED' ? 'deployed' : state === 'CONDITION_FAILED' ? 'failed' : 'unknown';
  return { status, current: true };
}
