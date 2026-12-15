import type { PlanAction } from '../plan/plan.types.js';
import type { EnvironmentSpec, ProjectSpec, ServiceSpec } from '../spec/spec.schema.js';

/** Azure Consumption allocates CPU and memory in pairs, including when the spec sets only one. */
export function azureWorkloadSize(service: Pick<ServiceSpec, 'cpu' | 'memory'>) {
  const memory = service.memory ? parseInt(service.memory, 10) / (service.memory.endsWith('Mi') ? 1024 : 1) : undefined;
  const cpu = service.cpu ? Number(service.cpu) : memory === undefined ? 0.25 : memory / 2;
  return { cpu, memory: memory ?? cpu * 2 };
}

export const googleHostingRegion = (env: EnvironmentSpec) => env.hosting.region ?? 'us-central1';

// A rough geographic hint, never a residency rule. Only initial spec writes use the local clock.
const areas = [
  [/^(America\/(Vancouver|Los_Angeles|Denver|Edmonton)|us-west|westus)/, 'us-west1', 'us-west-2', 'westus2'],
  [/^(America\/(Toronto|Montreal|Halifax)|northamerica-northeast|ca-central|canadacentral)/, 'northamerica-northeast1', 'ca-central-1', 'canadacentral'],
  [/^America\/(New_York|Detroit)/, 'us-east4', 'us-east-1', 'eastus'],
  [/^America\/(Chicago|Winnipeg)/, 'us-central1', 'us-east-2', 'centralus'],
  [/^America\/Sao_Paulo/, 'southamerica-east1', 'sa-east-1', 'brazilsouth'],
  [/^(Europe\/London|europe-west2|eu-west-2|uksouth)/, 'europe-west2', 'eu-west-2', 'uksouth'],
  [/^Europe\/(Berlin|Zurich|Vienna|Warsaw|Prague)/, 'europe-west3', 'eu-central-1', 'germanywestcentral'],
  [/^Europe\/(Stockholm|Helsinki|Oslo|Copenhagen)/, 'europe-north1', 'eu-north-1', 'swedencentral'],
  [/^(Europe\/|europe-west|eu-west-|westeurope)/, 'europe-west1', 'eu-west-1', 'westeurope'],
  [/^(europe-north|eu-north|europe-central|eu-central|northeurope|swedencentral)/, 'europe-north1', 'eu-central-1', 'northeurope'],
  [/^(Asia\/Tokyo|asia-northeast1|ap-northeast-1|japaneast)/, 'asia-northeast1', 'ap-northeast-1', 'japaneast'],
  [/^Asia\/Seoul/, 'asia-northeast3', 'ap-northeast-2', 'koreacentral'],
  [/^Asia\/(Calcutta|Kolkata)/, 'asia-south1', 'ap-south-1', 'centralindia'],
  [/^(Asia\/(Singapore|Bangkok|Jakarta|Kuala_Lumpur)|asia-southeast|ap-southeast-1|southeastasia)/, 'asia-southeast1', 'ap-southeast-1', 'southeastasia'],
  [/^(Australia\/|Pacific\/Auckland|australia|ap-southeast-2)/, 'australia-southeast1', 'ap-southeast-2', 'australiaeast'],
] as const;

type Cloud = 'cloudrun' | 'aws' | 'azure';
function nearbyRegion(provider: Cloud, hints: (string | undefined)[]) {
  const [, cloudrun, aws, azure] = areas.find(([match]) => hints.some(hint => hint && match.test(hint))) ?? [];
  return { cloudrun, aws, azure }[provider];
}

/** Record placement once. A clone, CI runner or a teammate travelling later must not move the app. */
export function recordNewRegions(spec: ProjectSpec, previous: ProjectSpec | undefined, installed: Set<string>) {
  const fresh = Object.entries(spec.environments).filter(([name]) => !previous?.environments[name] && !installed.has(name));
  const initial = !previous && !installed.size;
  const zone = initial && !process.env.CI && !process.env.SSH_CONNECTION && !process.env.CODESPACES
    ? Intl.DateTimeFormat().resolvedOptions().timeZone : undefined;
  for (const provider of ['cloudrun', 'aws', 'azure'] as const) {
    const additions = fresh.filter(([, env]) => env.hosting.provider === provider && !env.hosting.region);
    if (!additions.length) continue;
    for (const [, { hosting, storage, cache }] of additions) {
      if (hosting.allowedRegions?.length === 1) hosting.region = hosting.allowedRegions[0];
      if (!initial || hosting.region) continue;
      const places = provider === 'cloudrun' ? [cache?.region] : Object.values(storage ?? {}).map(bucket => bucket.region);
      const service = new Set(places).size === 1 && places[0];
      if (service && (!hosting.allowedRegions || hosting.allowedRegions.includes(service))) hosting.region = service;
    }
    const region = defaultRegion(provider, spec, nearbyRegion(provider, [zone]));
    if (typeof region !== 'string') continue;
    for (const [, { hosting }] of additions) hosting.region ??= region;
  }
}

export function setupRegion(provider: 'aws' | 'azure', spec?: ProjectSpec) {
  const hints = Object.values(spec?.environments ?? {}).map(env => env.hosting.region);
  const fallback = nearbyRegion(provider, hints) ?? (provider === 'aws' ? 'us-east-1' : 'westus2');
  return defaultRegion(provider, spec, fallback) ?? fallback;
}

function defaultRegion(provider: Cloud, spec?: ProjectSpec, fallback?: string) {
  const envs = spec?.environments ?? {};
  const local = Object.keys(envs).sort().map(name => envs[name]!.hosting).filter(host => host.provider === provider);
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
  // Prefer the nearby choice when permitted. Otherwise follow the declared list, never an outside default.
  return allowed && (!fallback || !allowed.includes(fallback)) ? allowed[0]! : fallback;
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
  check(region, ['hosting'], env.hosting.region ? 'hosting.region' : 'Default region');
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
