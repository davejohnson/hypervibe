import { gcpWorkloadLabel } from './tofu/gcp-engine.backend.js';

export function retainedGoogleWorkloadOwner(binding: { resourceUid?: string; environmentLabel?: string; releaseIdentityUnknown?: boolean },
  value: { uid?: string; name?: string; labels?: Record<string, string> }, fullName: string, logicalService: string): boolean {
  return Boolean(binding.resourceUid && !binding.releaseIdentityUnknown && binding.resourceUid === value.uid && value.name === fullName
    && (value.labels?.['hv-environment'] === undefined || value.labels['hv-environment'] === binding.environmentLabel)
    && value.labels?.['managed-by'] === 'hypervibe'
    && value.labels?.['hv-service'] === gcpWorkloadLabel(logicalService));
}
