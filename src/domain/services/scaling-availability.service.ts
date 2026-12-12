import type { PlanAction } from '../plan/plan.types.js';
import type { EnvironmentSpec, ProjectSpec } from '../spec/spec.schema.js';

export const googleHostingRegion = (env: EnvironmentSpec) => env.hosting.region ?? 'us-central1';

/** Only suggest a nearby region when the destination has no declared placement. */
export function setupRegion(provider: 'aws' | 'azure', spec?: ProjectSpec): string | { blocked: string } {
  const hosts = Object.values(spec?.environments ?? {}).map(env => env.hosting);
  const local = hosts.filter(host => host.provider === provider);
  const requested = [...new Set(local.flatMap(host => host.region ?? []))];
  // Azure shares a network. AWS environments with explicit regions do not depend on the account default.
  if (provider === 'azure' && requested.length > 1) return { blocked: 'Azure environments share one network and need one region.' };
  const limits = local.filter(host => provider === 'azure' || !host.region).flatMap(host => host.allowedRegions ? [host.allowedRegions] : []);
  const allowed = limits[0]?.filter(region => limits.every(list => list.includes(region)));
  const matches = requested.filter(region => !allowed || allowed.includes(region));
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    if (local.some(host => !host.region)) return { blocked: 'Set hosting.region for each AWS environment when the project uses multiple regions.' };
    // All workloads have their own region. Keep the usual sign-in default when declared, otherwise use a stable declared region.
    return matches.includes('us-east-1') ? 'us-east-1' : matches.sort()[0]!;
  }
  if ((provider === 'azure' && requested.length > 0) || allowed?.length === 0) {
    return { blocked: 'Choose a common setup region permitted by hosting.allowedRegions.' };
  }
  if (allowed?.length === 1) return allowed[0]!;

  const nearby: [RegExp, string, string][] = [
    [/^(europe-west2|eu-west-2|uksouth)/, 'eu-west-1', 'uksouth'],
    [/^(europe-west|eu-west-|westeurope)/, 'eu-west-1', 'westeurope'],
    [/^(europe-north|eu-north|europe-central|eu-central|northeurope|swedencentral)/, 'eu-central-1', 'northeurope'],
    [/^(asia-northeast1|ap-northeast-1|japaneast)/, 'ap-northeast-1', 'japaneast'],
    [/^(asia-southeast|ap-southeast-1|southeastasia)/, 'ap-southeast-1', 'southeastasia'],
    [/^(australia|ap-southeast-2)/, 'ap-southeast-2', 'australiaeast'],
    [/^(us-west|westus)/, 'us-west-2', 'westus2'],
    [/^(northamerica-northeast|ca-central|canadacentral)/, 'ca-central-1', 'canadacentral'],
  ];
  const hint = nearby.find(([pattern]) => hosts.some(host => pattern.test(host.region ?? '')));
  const region = provider === 'aws' ? hint?.[1] ?? 'us-east-1' : hint?.[2] ?? 'westus2';
  return !allowed || allowed.includes(region) ? region : { blocked: 'Set hosting.region to one of the allowed regions before setup.' };
}

export function allowedRegionIssues(env: EnvironmentSpec, region = env.hosting.region) {
  const allowed = env.hosting.allowedRegions;
  const issues: { path: string[]; message: string }[] = [];
  if (!allowed) return issues;
  if (!['cloudrun', 'aws', 'azure'].includes(env.hosting.provider)) {
    issues.push({ path: ['hosting', 'allowedRegions'], message: 'hosting.allowedRegions requires Google Cloud, AWS or Azure hosting.' });
  }
  const check = (value: string | undefined, path: string[], label: string) => {
    if (value && !allowed.includes(value)) issues.push({ path: [...path, 'region'],
      message: `${label} "${value}" is outside hosting.allowedRegions (${allowed.join(', ')}).` });
  };
  check(region, ['hosting'], 'hosting.region');
  for (const [name, bucket] of Object.entries(env.storage ?? {})) check(bucket.region, ['storage', name], `Storage ${name} region`);
  for (const [name, replica] of Object.entries(env.database?.resilience?.replicas ?? {})) {
    check(replica.region, ['database', 'resilience', 'replicas', name], `Database replica ${name} region`);
  }
  return issues;
}

export function reviewRegions(env: EnvironmentSpec, region: string) {
  const blocked = allowedRegionIssues(env, region).map(issue => issue.message);
  // Older engines ignored these fields. Only a verified plan retaining that resource can downgrade a mismatch to a warning.
  const retained = new Map<string, string>();
  if (env.hosting.provider === 'cloudrun' && env.cache?.region && env.cache.region !== region) {
    retained.set('cache:redis', `Cache requests ${env.cache.region}, but Memorystore uses ${region}. Match cache.region to hosting.region.`);
  }
  if (env.hosting.provider !== 'cloudrun') {
    for (const [name, bucket] of Object.entries(env.storage ?? {})) {
      if (bucket.region === region) continue;
      const message = `Storage ${name} requests ${bucket.region}, but this environment uses ${region}. Match storage.region to hosting.region.`;
      if (env.hosting.provider === 'azure' && !env.hosting.allowedRegions) retained.set('storage:' + name, message);
      else blocked.push(message);
    }
  }
  return { blocked, warnings: [...retained.values()], retainedBy: (actions: PlanAction[]) => [...retained.keys()].every(id =>
    actions.some(action => action.id === id && action.verified && (action.type === 'noop' || action.type === 'update'))) };
}
