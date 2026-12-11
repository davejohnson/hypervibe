import type { EnvironmentSpec } from '../spec/spec.schema.js';

/**
 * Verify that an environment's resolved primary region, storage buckets, and
 * database replicas stay within `hosting.allowedRegions`.
 */
export function residencyRegionProblems(environment: EnvironmentSpec, resolvedRegion?: string): string[] {
  const allowed = environment.hosting.allowedRegions;
  if (!allowed?.length) return [];
  const allowedSet = new Set(allowed);
  const problems: string[] = [];
  const effectiveRegion = environment.hosting.region ?? resolvedRegion;
  if (effectiveRegion && !allowedSet.has(effectiveRegion)) {
    problems.push(`Target region "${effectiveRegion}" is outside hosting.allowedRegions (${allowed.join(', ')}). Update hosting.region or hosting.allowedRegions before planning.`);
  }
  for (const [name, storage] of Object.entries(environment.storage ?? {})) {
    if (!allowedSet.has(storage.region)) {
      problems.push(`Storage ${name} region "${storage.region}" is outside hosting.allowedRegions (${allowed.join(', ')}).`);
    }
  }
  for (const [name, replica] of Object.entries(environment.database?.resilience?.replicas ?? {})) {
    const replicaRegion = replica.region ?? effectiveRegion;
    if (replicaRegion && !allowedSet.has(replicaRegion)) {
      problems.push(`Database replica ${name} region "${replicaRegion}" is outside hosting.allowedRegions (${allowed.join(', ')}).`);
    }
  }
  return problems;
}
