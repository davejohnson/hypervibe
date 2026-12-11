import { googleForwardingMonthlyUsd } from '../domain/spec/google-routing.js';
import { awsDatabaseServerSettings, azureDatabaseServerSettings, dedicatedAuroraDefaults, requestedDatabasePlacement, sharedDatabaseServerDefaults } from '../domain/spec/database-defaults.js';
import type { EnvironmentSpec, ProjectSpec } from '../domain/spec/spec.schema.js';
import { azureProjectEnvironments, environmentDomains } from '../domain/services/infrastructure-engine-selection.js';
import { gcpDatabaseShape } from './gcp-database-shape.js';
import { isQueueOnDemandWorker } from '../domain/spec/worker-mode.js';

export interface CostLine { item: string; estimate: string; fixedMonthlyUsd?: number; sharedMonthlyUsd?: number }

const monthlySeconds = 730 * 3600;
/** Cloud Run Services Tier 1 list prices (us-central1, instance-based and idle warm-instance rates). */
const gcpServiceCpuPerSecondUsd = 0.000018;
const gcpServiceMemoryGiBPerSecondUsd = 0.000002;
const gcpServiceIdleCpuPerSecondUsd = 0.0000024;
const gcpServiceIdleMemoryGiBPerSecondUsd = 0.00000025;
/** Cloud Run Worker Pools Tier 1 list prices (us-central1): ~$31.17/mo for 1 vCPU, 512 MiB over 730 hours. */
const gcpWorkerPoolCpuPerSecondUsd = 0.000011244;
const gcpWorkerPoolMemoryGiBPerSecondUsd = 0.000001235;

function gcpWorkerPoolMonthlyUsd(service: Pick<EnvironmentSpec['services'][string], 'cpu' | 'memory'>) {
  const cpu = Number(service.cpu ?? '1');
  const memory = service.memory ?? '512Mi';
  const memoryGiB = memory.endsWith('Gi') ? parseInt(memory, 10) : parseInt(memory, 10) / 1024;
  const exactMonthly = (cpu * gcpWorkerPoolCpuPerSecondUsd + memoryGiB * gcpWorkerPoolMemoryGiBPerSecondUsd) * monthlySeconds;
  return { cpu, memory, exactMonthly, monthly: Math.round(exactMonthly) };
}

/** Plain-language warnings for workers configured to run continuously (GCP, AWS and Azure). */
export function continuousWorkerWarnings(environment: EnvironmentSpec): string[] {
  const provider = environment.hosting.provider;
  if (!['cloudrun', 'aws', 'azure'].includes(provider)) return [];
  const warnings: string[] = [];
  for (const [name, service] of Object.entries(environment.services)) {
    if (service.workloadKind !== 'worker' || service.workerPaused || service.onDemand || service.mode === 'on-demand') continue;
    let costNote: string;
    if (provider === 'cloudrun') {
      const { cpu, memory, monthly } = gcpWorkerPoolMonthlyUsd(service);
      costNote = `about $${monthly} per month (${cpu} vCPU, ${memory} in us-central1 before discounts and free-tier credits)`;
    } else if (provider === 'aws') {
      costNote = 'about $13 per month (0.25 vCPU, 0.5 GB and a public IPv4 address in us-east-1 before discounts)';
    } else {
      costNote = 'one Container Apps replica billed around the clock at active and idle rates after the monthly free grant';
    }
    const nonProd = environment.production === false
      ? provider === 'azure'
        ? ' This is a non-production environment; keep continuous mode only if it must run constantly, or switch to on-demand when idle.'
        : ' This is a non-production environment; keep continuous mode only if it must run constantly, or pause or switch it to on-demand when idle.'
      : '';
    const explicit = service.mode === undefined
      ? ' Set mode to "continuous" if always-on execution is intended, or use on-demand to avoid paying while idle.'
      : '';
    warnings.push(`Worker ${name} runs continuously: ${costNote}.${nonProd}${explicit}`);
  }
  return warnings;
}

/** Approximate list prices for an AWS environment (us-east-1). Never a quote. */
export function awsCostReview(environment: EnvironmentSpec, _name?: string, spec?: ProjectSpec) {
  const lines: CostLine[] = [];
  const workloads = Object.values(environment.services);
  const webWorkloads = workloads.filter((service) => (service.workloadKind ?? 'web') === 'web');
  const web = webWorkloads.length;
  const webMinTasks = webWorkloads.reduce((sum, service) => sum + (service.minInstances ?? 1), 0);
  if (web) {
    const extraTasks = webMinTasks > web ? ` (min ${webMinTasks} tasks total)` : '';
    lines.push({ item: `${web} web service(s) on Fargate, always running${extraTasks}`, estimate: 'about $15 a month each for the task and its public address', fixedMonthlyUsd: webMinTasks * 15 });
  }
  for (const { domain } of environmentDomains(environment)) lines.push({ item: `Custom HTTPS for ${domain}`,
    estimate: 'CloudFront charges depend on viewer requests and data delivered. Your DNS provider’s existing zone and query pricing also applies.' });
  const publicWeb = workloads.some(service => (service.workloadKind ?? 'web') === 'web' && service.public !== false);
  if (publicWeb) lines.push({ item: 'Shared public load balancer', estimate: 'about $25 a month for the shared load balancer. The environment’s share is unknown.', sharedMonthlyUsd: 25 });
  const auroraSettings = environment.database
    ? {
        ...sharedDatabaseServerDefaults.aws,
        ...(environment.database.placement === 'dedicated'
          ? { ...dedicatedAuroraDefaults, ...awsDatabaseServerSettings(environment) }
          : spec?.databaseServers?.aws),
      }
    : undefined;
  const fallbackGatedByWebTraffic = Boolean(auroraSettings && auroraSettings.minCapacity === 0 && publicWeb);
  for (const [name, service] of Object.entries(environment.services)) {
    if (service.workloadKind !== 'worker') continue;
    if (service.workerPaused) lines.push({ item: `Worker ${name} (paused)`, estimate: '$0 for worker compute after all its tasks stop' });
    else if (isQueueOnDemandWorker(service)) lines.push(
      fallbackGatedByWebTraffic
        ? {
            item: `Worker ${name} (on demand via Step Functions wake + Fargate task; 5-minute fallback = ~8,760 checks/month)`,
            fixedMonthlyUsd: 0,
            estimate: '$0 fixed compute while idle (about 1–2 cents per hour of active Fargate draining; Step Functions Express and EventBridge Scheduler fallback checks stay within pennies/free tier, and when Aurora auto-pauses with a public web service the fallback skips quiet periods with no recent web traffic so it does not wake the database—if a private producer’s direct wake fails during quiet hours, queued work waits until web traffic or another wake arrives).',
          }
        : {
            item: `Worker ${name} (on demand via Step Functions wake + Fargate task; unconditional 5-minute fallback = ~8,760 launches/month)`,
            fixedMonthlyUsd: 3,
            estimate: 'about $3 per month for recurring 5-minute fallback launches while idle (~8,760 starts × AWS Fargate’s 1-minute billing minimum = ~146 task-hours/month at 0.25 vCPU, 0.5 GB and a public IPv4 address in us-east-1), plus about 1–2 cents per hour of active Fargate draining.',
          }
    );
    else if (service.onDemand) lines.push({ item: `Worker ${name} (on demand)`, estimate: '$0 for worker compute while idle, about 1–2 cents per hour while working' });
    else {
      const count = service.minInstances ?? 1;
      lines.push({
        item: count > 1 ? `Worker ${name} (always on, min ${count} tasks)` : `Worker ${name} (always on)`,
        estimate: count > 1 ? `about $${count * 13} per month for ${count} tasks (0.25 vCPU, 0.5 GB and public IPv4 each)` : 'about $13 per month for a quarter vCPU, 0.5 GB of memory and a public IPv4 address',
        fixedMonthlyUsd: count * 13,
      });
    }
  }
  const cron = workloads.filter((service) => service.workloadKind === 'cron').length;
  if (cron) lines.push({ item: `${cron} scheduled job(s) on Fargate`, estimate: 'Compute is billed when a scheduled job runs, even with zero incoming requests.' });
  if (auroraSettings) {
    const { minCapacity, maxCapacity, pauseAfterSeconds } = auroraSettings;
    const dedicatedAwsDb = requestedDatabasePlacement(environment.database) === 'dedicated';
    const regionalHa = dedicatedAwsDb && environment.database?.resilience?.availability === 'regional';
    lines.push({ item: `Aurora Serverless Postgres${regionalHa ? ' (regional multi-AZ HA)' : ''}, ${minCapacity}–${maxCapacity} capacity units${minCapacity === 0 ? `, pauses after ${pauseAfterSeconds} seconds idle` : ''}`,
      estimate: minCapacity === 0
        ? (regionalHa ? '$0 compute while paused. Active compute bills both writer and multi-AZ standby reader instances; storage and I/O are billed separately.' : '$0 compute while paused. Active compute, storage and I/O are billed separately.')
        : (regionalHa ? `Compute is billed for at least ${minCapacity} capacity units on both writer and multi-AZ standby reader instances even when idle (~2× single-instance compute). Storage and I/O are billed separately.` : `Compute is billed for at least ${minCapacity} capacity units even when idle. Storage and I/O are billed separately.`) });
    const replicaNames = dedicatedAwsDb
      ? Object.keys(environment.database?.resilience?.replicas ?? {}).sort()
      : [];
    for (const replicaName of replicaNames) {
      lines.push({
        item: `Aurora Serverless Postgres read replica ${replicaName}`,
        estimate: `Billed at the cluster's ${minCapacity}–${maxCapacity} ACU serverless rate while active.`,
      });
    }
  }
  const buckets = Object.keys(environment.storage ?? {}).length;
  if (buckets) lines.push({ item: `${buckets} S3 bucket(s)`, estimate: 'about $0.023 per GB stored per month' });
  lines.push({ item: 'Image registry, builds, settings, logs', estimate: 'Costs depend on retained data, builds and operations.' });
  return costReview(environment, 'us-east-1', lines, {
    currency: 'USD', prerequisite: 'AWS billing must have the hv-environment cost allocation tag active. An inactive tag cannot trigger a warning.',
    continuing: [
      ...(environment.database ? ['A retained Aurora final snapshot can keep billing after teardown.'] : []),
      ...(publicWeb ? ['A shared public load balancer can keep billing while other services use it.'] : []),
    ],
  });
}

export function azureDatabaseCost(settings?: NonNullable<ProjectSpec['databaseServers']>['azure'], dedicated = false, regionalHa = false): CostLine {
  const { skuName, storageMb } = { ...sharedDatabaseServerDefaults.azure, ...settings };
  const standard = !regionalHa && skuName === sharedDatabaseServerDefaults.azure.skuName && storageMb === sharedDatabaseServerDefaults.azure.storageMb;
  return { item: `Private Postgres (${skuName}, ${storageMb / 1024} GiB${regionalHa ? ', ZoneRedundant HA' : ''}) ${dedicated ? 'dedicated to this environment' : 'shared by the project'}`,
    ...(standard ? { estimate: `about $24 per month for ${dedicated ? 'this environment' : 'the project'}, including its private endpoint`, ...(dedicated ? { fixedMonthlyUsd: 24 } : { sharedMonthlyUsd: 24 }) }
      : { estimate: regionalHa
        ? `ZoneRedundant HA roughly doubles compute billing in the Azure region for ${skuName}, ${storageMb / 1024} GiB and its private endpoint.`
        : `Monthly price depends on the Azure region for ${skuName}, ${storageMb / 1024} GiB and its private endpoint.` }) };
}

/** Approximate list prices for an Azure environment (East US 2). Never a quote. */
export function azureCostReview(environment: EnvironmentSpec, _name?: string, spec?: ProjectSpec) {
  const lines: CostLine[] = [];
  const workloads = Object.values(environment.services);
  const web = workloads.filter((service) => (service.workloadKind ?? 'web') === 'web').length;
  for (const { domain } of environmentDomains(environment)) lines.push({ item: `Custom domain ${domain}`, estimate: 'Azure provides the Container Apps managed certificate at no additional charge. Your DNS provider’s usual rates apply.' });
  const warmWebs = workloads.filter(service => (service.workloadKind ?? 'web') === 'web' && (service.alwaysOn || (service.minInstances ?? 0) > 0));
  const warm = warmWebs.length;
  const totalWarmReplicas = warmWebs.reduce((sum, service) => sum + Math.max(service.minInstances ?? 0, service.alwaysOn ? 1 : 0), 0);
  if (warm) lines.push({
    item: totalWarmReplicas > warm ? `${warm} always-on Container App(s) (min ${totalWarmReplicas} replicas total)` : `${warm} always-on Container App(s)`,
    estimate: totalWarmReplicas > warm ? `At least ${totalWarmReplicas} replicas are billed including idle periods.` : 'At least one replica is billed including idle periods.',
  });
  if (web > warm) lines.push({ item: `${web - warm} Container App(s) that scale to zero`, estimate: '$0 for compute at zero replicas' });
  for (const [name, service] of Object.entries(environment.services)) {
    if (service.workloadKind !== 'worker') continue;
    if (isQueueOnDemandWorker(service)) {
      lines.push({
        item: `Worker ${name} (on demand via internal HTTP wake; 5-minute fallback = ~8,760 checks/month)`,
        fixedMonthlyUsd: 0,
        estimate: '$0 fixed compute at zero replicas (fallback checks and draining use Container Apps Consumption active rates after the monthly free grant; HTTP wake requests are capped at 240 seconds).',
      });
    } else if (service.onDemand) lines.push({ item: `Worker ${name} (on demand)`, estimate: service.cpu || service.memory ? 'Worker compute scales to zero. Active compute is billed at the configured CPU and memory rates.' : '$0 for worker compute at zero replicas, about 3 cents per hour while working (0.25 vCPU)' });
    else {
      const count = service.minInstances ?? 1;
      lines.push({
        item: count > 1 ? `Worker ${name} (always on, min ${count} replicas)` : `Worker ${name} (always on)`,
        estimate: count > 1 ? `${count} replicas running around the clock, subject to Container Apps active and idle rates and the monthly free grant` : 'one replica running around the clock, subject to Container Apps active and idle rates and the monthly free grant',
      });
    }
  }
  const cron = workloads.filter((service) => service.workloadKind === 'cron').length;
  if (cron) lines.push({ item: `${cron} scheduled job(s)`, estimate: 'Compute is billed when a scheduled job runs, even with zero incoming requests.' });
  lines.push({ item: 'Private network for the apps (load balancer and two public addresses), shared by all of the project\'s environments', estimate: 'about $26 per month for the project', sharedMonthlyUsd: 26 });
  const dedicatedAzureDb = requestedDatabasePlacement(environment.database) === 'dedicated';
  if (dedicatedAzureDb) lines.push(azureDatabaseCost(azureDatabaseServerSettings(environment), true, environment.database?.resilience?.availability === 'regional'));
  if ((environment.database && !dedicatedAzureDb) || (spec && azureProjectEnvironments(spec).some(name => {
    const db = spec.environments[name]!.database; return db && requestedDatabasePlacement(db) !== 'dedicated';
  }))) {
    lines.push(azureDatabaseCost(spec?.databaseServers?.azure));
  }
  lines.push({ item: 'Container Registry (Basic), shared by the project', estimate: 'about $5 per month for the project', sharedMonthlyUsd: 5 });
  if (environment.deploy?.strategy === 'branch') lines.push({ item: 'Dedicated Container Registry (Basic) for this CI environment', estimate: 'about $5 per month for its Basic registry', fixedMonthlyUsd: 5 });
  const buckets = Object.keys(environment.storage ?? {}).length;
  if (buckets) lines.push({ item: `${buckets} Blob storage container(s)`, estimate: 'about $0.02 per GB stored per month' });
  lines.push({ item: 'Key Vault, logs, image builds', estimate: 'Costs depend on retained data, builds and operations.' });
  return costReview(environment, 'eastus2', lines, {
    continuing: ['A shared private network, addresses and container registry can keep billing while another environment uses them.'],
  });
}

/** Approximate list prices for the resources this path creates (us-central1). Never a quote. */
export function gcpCostReview(environment: EnvironmentSpec, _name?: string) {
  const lines: CostLine[] = [];
  if (environment.googleHttpsLoadBalancer) lines.push({ item: `Dedicated Google HTTPS frontend for ${environment.googleHttpsLoadBalancer.hostname}`,
    estimate: `Budget $${googleForwardingMonthlyUsd} for 730 hours of forwarding, plus requests, processing and transfer. Keeping a reserved IP after a partial setup can incur charges.`,
    fixedMonthlyUsd: googleForwardingMonthlyUsd });
  const web = Object.values(environment.services).filter(service => (service.workloadKind ?? 'web') === 'web' && !service.alwaysOn && (service.minInstances ?? 0) === 0).length;
  if (web) lines.push({ item: `${web} Cloud Run web service(s) that scale to zero`, estimate: '$0 for compute at zero instances' });
  if (environment.googleHttpsLoadBalancer?.redirectHttp) lines.push({ item: 'HTTP-to-HTTPS redirect on the same Google IP',
    estimate: 'Adds one global forwarding rule. Google includes the first five rules in the base fee and charges $0.01 per hour for each further rule.' });
  const jobs = Object.values(environment.services).filter(service => service.workloadKind === 'cron').length;
  if (jobs) lines.push({ item: `${jobs} scheduled job(s)`, estimate: 'Compute is billed during scheduled runs even with zero web traffic.' });
  for (const [name, service] of Object.entries(environment.services)) {
    const warmWebCount = (service.workloadKind ?? 'web') === 'web' ? Math.max(service.minInstances ?? 0, service.alwaysOn ? 1 : 0) : 0;
    if (service.workloadKind !== 'worker' && warmWebCount === 0) continue;
    if (service.workerPaused) {
      lines.push({ item: `Worker ${name} (paused)`, estimate: '$0 for worker compute while paused' });
      continue;
    }
    if (service.workloadKind === 'worker') {
      if (isQueueOnDemandWorker(service)) {
        const cpu = Number(service.cpu ?? '1');
        const memory = service.memory ?? '512Mi';
        lines.push({
          item: `Worker ${name} (on demand via Cloud Tasks, ${cpu} vCPU, ${memory}; 5-minute fallback = ~8,760 checks/month)`,
          fixedMonthlyUsd: 0,
          estimate: '$0 fixed compute floor at zero instances (Cloud Tasks free up to 1M operations/month; Cloud Scheduler includes 3 free jobs then ~$0.10/month). Brief fallback checks still run every 5 minutes and missed wakes wait until the next check; active compute is billed per second while draining.',
        });
        continue;
      }
      const { cpu, memory, exactMonthly, monthly } = gcpWorkerPoolMonthlyUsd(service);
      if (service.onDemand) {
        // Workflows: ~43,200 checks a month at ~4 steps, $0.01 per 1,000 steps after 5,000 free.
        lines.push({ item: `Worker ${name} (on demand, ${cpu} vCPU, ${memory}; checks for work every minute)`, fixedMonthlyUsd: 2, estimate: `about $2 per month for the checks, plus about $${(exactMonthly / 730).toFixed(2)} per hour while working` });
        continue;
      }
      const count = service.minInstances ?? 1;
      const totalMonthly = monthly * count;
      lines.push({
        item: count > 1 ? `Worker ${name} (always on, min ${count} instances, ${cpu} vCPU, ${memory})` : `Worker ${name} (always on, ${cpu} vCPU, ${memory})`,
        estimate: `about $${totalMonthly} per month`,
        fixedMonthlyUsd: totalMonthly,
      });
      continue;
    }
    const cpu = Number(service.cpu ?? '1');
    const memory = service.memory ?? '512Mi';
    const memoryGiB = memory.endsWith('Gi') ? parseInt(memory, 10) : parseInt(memory, 10) / 1024;
    if (service.alwaysOn) {
      const perInstanceMonthly = Math.round((cpu * gcpServiceCpuPerSecondUsd + memoryGiB * gcpServiceMemoryGiBPerSecondUsd) * monthlySeconds);
      const totalMonthly = perInstanceMonthly * warmWebCount;
      lines.push({
        item: warmWebCount > 1 ? `Web service ${name} (always on, min ${warmWebCount} instances, ${cpu} vCPU, ${memory})` : `Web service ${name} (always on, ${cpu} vCPU, ${memory})`,
        estimate: `about $${totalMonthly} per month`,
        fixedMonthlyUsd: totalMonthly,
      });
    } else {
      const perInstanceIdleMonthly = Math.round((cpu * gcpServiceIdleCpuPerSecondUsd + memoryGiB * gcpServiceIdleMemoryGiBPerSecondUsd) * monthlySeconds);
      const totalIdleMonthly = perInstanceIdleMonthly * warmWebCount;
      lines.push({
        item: `Web service ${name} (warm min ${warmWebCount} instance${warmWebCount === 1 ? '' : 's'}, CPU throttled when idle, ${cpu} vCPU, ${memory})`,
        estimate: `about $${totalIdleMonthly} per month at idle warm rates (active request time billed on top; set alwaysOn: true for full unthrottled CPU)`,
        fixedMonthlyUsd: totalIdleMonthly,
      });
    }
  }
  if (environment.database?.hostEnvironment) lines.push({ item: `Postgres database on ${environment.database.hostEnvironment}’s existing Cloud SQL instance`,
    estimate: 'The existing instance covers compute. Additional data and backups can increase storage charges.' });
  else if (environment.database?.placement === 'app') lines.push({ item: 'Its own Postgres database on the app\'s one shared Cloud SQL server (db-f1-micro, 10 GB, daily backups)', estimate: 'about $10 per month for the server, plus storage and backups, charged once for the whole app', sharedMonthlyUsd: 10 });
  else if (environment.database) {
    const shape = gcpDatabaseShape(environment.database);
    const regionalHa = environment.database.resilience?.availability === 'regional';
    const computeUsd = regionalHa ? shape.monthlyUsd * 2 : shape.monthlyUsd;
    lines.push({
      item: 'Cloud SQL Postgres (' + shape.tier + (regionalHa ? ', regional HA' : '') + ')',
      estimate: `about $${computeUsd} per month for compute${regionalHa ? ' (primary + standby)' : ''}, plus storage and backups`,
      fixedMonthlyUsd: computeUsd,
    });
    const knownTierMonthly: Record<string, number> = { 'db-f1-micro': 10, 'db-custom-1-3840': 50, 'db-custom-2-7680': 100, 'db-custom-4-15360': 200 };
    for (const [replicaName, replica] of Object.entries(environment.database.resilience?.replicas ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
      const tier = replica.tier ?? shape.tier;
      const replicaUsd = replica.tier ? knownTierMonthly[replica.tier] : shape.monthlyUsd;
      const regionNote = replica.region ? ` in ${replica.region}` : '';
      lines.push({
        item: `Cloud SQL Postgres read replica ${replicaName} (${tier}${regionNote})`,
        estimate: replicaUsd !== undefined
          ? `about $${replicaUsd} per month for compute, plus storage and cross-region replication egress`
          : `Monthly price depends on the Cloud SQL tier (${tier}) and region, plus storage and replication egress.`,
        ...(replicaUsd !== undefined ? { fixedMonthlyUsd: replicaUsd } : {}),
      });
    }
  }
  if (environment.cache) lines.push({ item: `Memorystore Redis (${environment.cache.tier ?? 'BASIC'}, ${environment.cache.size ?? '1gb'})`, estimate: 'Provisioned memory is billed while idle. The total depends on the region, capacity and service tier.' });
  const queues = Object.keys(environment.queues ?? {}).length;
  if (queues) lines.push({ item: `${queues} Pub/Sub queue(s)`, estimate: 'free up to 10 GB of messages per month, then about $40 per TB' });
  const buckets = Object.keys(environment.storage ?? {}).length;
  if (buckets) lines.push({ item: `${buckets} Cloud Storage bucket(s)`, estimate: 'about $0.02 per GB stored per month, plus small per-request charges' });
  lines.push({ item: 'Secret Manager, Artifact Registry, Cloud Build', estimate: 'Stored images and active secret versions may incur charges at zero traffic.' });
  for (const { domain } of environmentDomains(environment)) lines.push({ item: `Custom domain ${domain}`, estimate: '$0 for the Google-managed certificate. DNS uses your existing zone.' });
  return costReview(environment, 'us-central1', lines);
}

function costReview(environment: EnvironmentSpec, region: string, items: CostLine[],
  options: { continuing?: string[]; currency?: string; prerequisite?: string } = {}) {
  const assumptions = `Zero incoming requests, a 730-hour month and reference list prices in ${region}. The subtotal covers the priced fixed items before discounts and taxes. Storage, scheduled work and other usage can add charges. Shared costs are charged once and the environment’s share is unknown.`;
  const referenceRegion = !environment.hosting.region || environment.hosting.region === region;
  const fixed = items.reduce((sum, line) => sum + (line.fixedMonthlyUsd ?? 0), 0);
  const shared = items.reduce((sum, line) => sum + (line.sharedMonthlyUsd ?? 0), 0);
  const continuing = [
    ...(environment.database ? ['Database storage and retained backups can keep billing while compute is paused. A shared database server can keep billing after one environment is removed.'] : []),
    ...(environment.cache ? ['Provisioned cache memory keeps billing until the cache is removed.'] : []),
    ...(Object.keys(environment.storage ?? {}).length ? ['Stored files, older versions and backup archives can keep billing until they expire or are explicitly removed.'] : []),
    ...(options.continuing ?? []),
    'Retained images, logs and backup copies may continue to incur storage charges. Review the exact teardown plan for retained resources.',
  ];
  return { assumptions, referenceRegion: region, region: environment.hosting.region ?? 'connection default', total: 'unknown',
    ...(referenceRegion ? { modeledFixedCostsUsd: fixed, modeledSharedCostsUsd: shared } : { regionalPrices: 'unknown' }), items, continuing,
    warning: environment.spendWarning ? { ...environment.spendWarning, currency: options.currency ?? 'billing account currency',
      effect: 'Emails on actual or forecasted spend. It never stops resources or enforces a limit.',
      coverage: 'Only charges attributed to the environment tag. Shared and untagged charges are excluded.',
      ...(options.prerequisite ? { prerequisite: options.prerequisite } : {}) } : undefined };
}
export type EnvironmentCostReview = ReturnType<typeof costReview>;

export const estimateAwsMonthlyCost = (environment: EnvironmentSpec) => awsCostReview(environment).items;
export const estimateAzureMonthlyCost = (environment: EnvironmentSpec) => azureCostReview(environment).items;
export const estimateMonthlyCost = (environment: EnvironmentSpec, name?: string) => gcpCostReview(environment, name).items;
