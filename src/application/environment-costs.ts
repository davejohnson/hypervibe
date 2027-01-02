import { googleForwardingMonthlyUsd, publicGoogleFrontend } from '../domain/spec/google-routing.js';
import { awsDatabaseServerSettings, azureDatabaseServerSettings, dedicatedAuroraDefaults, requestedDatabasePlacement, sharedDatabaseServerDefaults } from '../domain/spec/database-defaults.js';
import type { EnvironmentSpec, ProjectSpec, ServiceSpec } from '../domain/spec/spec.schema.js';
import { azureProjectEnvironments, environmentDomains } from '../domain/services/infrastructure-engine-selection.js';
import { azureWorkloadSize } from '../domain/services/scaling-availability.service.js';
import { gcpDatabaseShape, gcpSmallestDatabaseSize } from './gcp-database-shape.js';
import { isOnDemandWorker, isQueueOnDemandWorker } from '../domain/spec/worker-mode.js';
import { getPluginServiceExtension, recommendedPluginPackageForExtension } from '../plugin/registry.js';

export interface CostLine { item: string; estimate: string; fixedMonthlyUsd?: number; sharedMonthlyUsd?: number }

// Rounded monthly comparisons for small US deployments. Billing reports use the provider's actual charges.
const awsTaskMonthlyUsd = 15;
const azureRegistryMonthlyUsd = 5;
export const azureNetworkMonthlyUsd = 25;
const storageEstimate = 'A few dollars a month per 100 GB of standard storage. Requests, transfer and extra copies can add to that.';

function googleCompute(service: ServiceSpec, kind: 'worker' | 'web' | 'warm') {
  const cpu = Number(service.cpu ?? '1');
  const memory = service.memory ?? '512Mi';
  const gib = parseInt(memory, 10) / (memory.endsWith('Mi') ? 1024 : 1);
  const monthly = kind === 'worker' ? 30 * cpu + 3 * gib
    : kind === 'web' ? 45 * cpu + 5 * gib
    : 7 * (cpu + gib);
  const perInstance = monthly < 5 ? Math.max(1, Math.round(monthly)) : Math.round(monthly / 5) * 5;
  return { cpu, memory, perInstance };
}

function azureCompute(cpu: number, replicas: number) {
  // Each unit is 0.25 vCPU with 0.5 GiB. Idle and busy replicas have different rates.
  const units = cpu / 0.25;
  const idle = units * 5;
  const active = units * 20;
  return { fixedMonthlyUsd: idle,
    estimate: `about $${idle}–$${active} per month for ${replicas} replica${replicas === 1 ? '' : 's'} on Container Apps, from idle to active, before free grants` };
}

function continuousWorkerCost(provider: 'cloudrun' | 'aws' | 'azure', name: string, service: ServiceSpec): CostLine {
  const count = service.minInstances ?? 1;
  const item = `Worker ${name} (always on)`;
  const plural = count === 1 ? '' : 's';
  if (provider === 'azure') return { item, ...azureCompute(azureWorkloadSize(service).cpu * count, count) };
  if (provider === 'aws') {
    const fixedMonthlyUsd = awsTaskMonthlyUsd * count;
    return { item, fixedMonthlyUsd, estimate: `about $${fixedMonthlyUsd} per month for ${count} task${plural} (0.25 vCPU, 0.5 GB and public IPv4${count > 1 ? ' each' : ''})` };
  }
  const { cpu, memory, perInstance } = googleCompute(service, 'worker');
  const fixedMonthlyUsd = perInstance * count;
  return { item, fixedMonthlyUsd, estimate: `about $${fixedMonthlyUsd} per month for ${count} instance${plural} (${cpu} vCPU and ${memory}${count > 1 ? ' each' : ''})` };
}

export function continuousWorkerWarnings(environment: EnvironmentSpec): string[] {
  const provider = environment.hosting.provider;
  if (provider !== 'cloudrun' && provider !== 'aws' && provider !== 'azure') return [];
  const warnings: string[] = [];
  for (const [name, service] of Object.entries(environment.services)) {
    if (service.workloadKind !== 'worker' || service.workerPaused || isOnDemandWorker(service)) continue;
    const { estimate } = continuousWorkerCost(provider, name, service);
    const nonProd = environment.production === false
      ? ` In this non-production environment, ${provider === 'azure' ? 'consider on-demand mode' : 'consider pausing it or using on-demand mode'} when idle.`
      : '';
    const explicit = service.mode === undefined
      ? ' Set mode to "continuous" if it needs to run all the time.'
      : '';
    warnings.push(`Worker ${name} runs continuously at ${estimate} in this environment. Regional prices and discounts vary.${nonProd}${explicit}`);
  }
  return warnings;
}

export function awsCostReview(environment: EnvironmentSpec, _name?: string, spec?: ProjectSpec) {
  const lines: CostLine[] = [];
  const workloads = Object.values(environment.services);
  const webWorkloads = workloads.filter((service) => (service.workloadKind ?? 'web') === 'web');
  const web = webWorkloads.length;
  const webMinTasks = webWorkloads.reduce((sum, service) => sum + (service.minInstances ?? 1), 0);
  if (web) {
    const extraTasks = webMinTasks > web ? ` (min ${webMinTasks} tasks total)` : '';
    const fixedMonthlyUsd = webMinTasks * awsTaskMonthlyUsd;
    lines.push({ item: `${web} web service(s) on Fargate, always running${extraTasks}`,
      estimate: `about $${fixedMonthlyUsd} a month for the tasks and public addresses`, fixedMonthlyUsd });
  }
  for (const { domain } of environmentDomains(environment)) lines.push({ item: `Custom HTTPS for ${domain}`,
    estimate: 'CloudFront charges depend on viewer requests and data delivered. Your DNS provider’s existing zone and query pricing also applies.' });
  const publicWeb = workloads.some(service => (service.workloadKind ?? 'web') === 'web' && service.public !== false);
  if (publicWeb) lines.push({ item: 'Shared public load balancer', estimate: 'about $25 a month for the shared load balancer. The environment’s share is unknown.', sharedMonthlyUsd: 25 });
  const dedicatedAwsDb = requestedDatabasePlacement(environment.database) === 'dedicated';
  const auroraSettings = environment.database
    ? {
        ...sharedDatabaseServerDefaults.aws,
        ...(dedicatedAwsDb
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
            estimate: '$0 fixed compute while idle. Checks usually cost very little. When Aurora auto-pauses, checks skip quiet periods to avoid waking it. If a private producer’s direct wake fails, work waits for web traffic or another wake. Active tasks are billed separately.',
          }
        : {
            item: `Worker ${name} (on demand via Step Functions wake + Fargate task; unconditional 5-minute fallback = ~8,760 launches/month)`,
            fixedMonthlyUsd: 3,
            estimate: 'about $3 per month for idle checks. The 1-minute minimum per launch adds up to about 146 task-hours per month. Active work costs extra.',
          }
    );
    else if (service.onDemand) lines.push({ item: `Worker ${name} (on demand)`, estimate: '$0 for worker compute at zero tasks, usually a few cents per active hour' });
    else lines.push(continuousWorkerCost('aws', name, service));
  }
  const activeCron = workloads.filter((service) => service.workloadKind === 'cron' && !service.cronPaused).length;
  if (activeCron) lines.push({ item: `${activeCron} scheduled job(s) on Fargate`, estimate: 'Compute is billed when a scheduled job runs, even with zero incoming requests.' });
  for (const [name, service] of Object.entries(environment.services)) {
    if (service.workloadKind === 'cron' && service.cronPaused) {
      lines.push({ item: `Scheduled job ${name} (paused)`, estimate: '$0 for scheduled compute while paused' });
    }
  }
  if (auroraSettings) {
    const { minCapacity, maxCapacity, pauseAfterSeconds } = auroraSettings;
    const regionalHa = dedicatedAwsDb && environment.database?.resilience?.availability === 'regional';
    const monthlyUsdPerCapacityUnit = 90;
    const monthly = monthlyUsdPerCapacityUnit * minCapacity * (regionalHa ? 2 : 1);
    const compute = minCapacity === 0 ? '$0 compute while paused' : `about $${monthly} per month even when idle`;
    lines.push({ item: `Aurora Serverless Postgres${regionalHa ? ' (regional multi-AZ HA)' : ''}, ${minCapacity}–${maxCapacity} capacity units${minCapacity === 0 ? `, pauses after ${pauseAfterSeconds} seconds idle` : ''}`,
      estimate: `${compute}${regionalHa ? ' for the writer and standby' : ''}${dedicatedAwsDb ? '' : ' on the shared server'}. Additional compute, storage and I/O cost extra.`,
      ...(dedicatedAwsDb ? { fixedMonthlyUsd: monthly } : { sharedMonthlyUsd: monthly }) });
  }
  const buckets = Object.keys(environment.storage ?? {}).length;
  if (buckets) lines.push({ item: `${buckets} S3 bucket(s)`, estimate: storageEstimate });
  lines.push({ item: 'Image registry, builds, settings, logs', estimate: 'A few settings usually cost very little. Builds, images and log storage depend on usage.' });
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
  const item = `Private Postgres (${skuName}, ${storageMb / 1024} GiB${regionalHa ? ', ZoneRedundant HA' : ''}) ${dedicated ? 'dedicated to this environment' : 'shared by the project'}`;
  if (!standard) return { item, estimate: regionalHa
    ? `ZoneRedundant HA roughly doubles compute billing in the Azure region for ${skuName}, ${storageMb / 1024} GiB and its private endpoint.`
    : `Monthly price depends on the Azure region for ${skuName}, ${storageMb / 1024} GiB and its private endpoint.` };
  const monthly = 25;
  return { item, estimate: `about $${monthly} per month for ${dedicated ? 'this environment' : 'the project'}, including its private endpoint`,
    ...(dedicated ? { fixedMonthlyUsd: monthly } : { sharedMonthlyUsd: monthly }) };
}

export function azureCostReview(environment: EnvironmentSpec, _name?: string, spec?: ProjectSpec) {
  const lines: CostLine[] = [];
  const workloads = Object.values(environment.services);
  const web = workloads.filter((service) => (service.workloadKind ?? 'web') === 'web').length;
  for (const { domain } of environmentDomains(environment)) lines.push({ item: `Custom domain ${domain}`, estimate: 'Azure provides the Container Apps managed certificate at no additional charge. Your DNS provider’s usual rates apply.' });
  const warmWebs = workloads.filter(service => (service.workloadKind ?? 'web') === 'web' && (service.alwaysOn || (service.minInstances ?? 0) > 0));
  const warm = warmWebs.length;
  if (warm) {
    const replicas = warmWebs.reduce((sum, service) => sum + (service.minInstances ?? 1), 0);
    const cpu = warmWebs.reduce((sum, service) => sum + azureWorkloadSize(service).cpu * (service.minInstances ?? 1), 0);
    lines.push({ item: `${warm} always-on Container App(s) (min ${replicas} replicas total)`, ...azureCompute(cpu, replicas) });
  }
  if (web > warm) lines.push({ item: `${web - warm} Container App(s) that scale to zero`, estimate: '$0 for compute at zero replicas' });
  for (const [name, service] of Object.entries(environment.services)) {
    if (service.workloadKind !== 'worker') continue;
    if (isQueueOnDemandWorker(service)) {
      lines.push({
        item: `Worker ${name} (on demand via internal HTTP wake; 5-minute fallback = ~8,760 checks/month)`,
        fixedMonthlyUsd: 0,
        estimate: '$0 fixed compute at zero replicas. Checks and active work can incur charges after the free grant. HTTP wake requests are capped at 240 seconds.',
      });
    } else if (service.onDemand) lines.push({ item: `Worker ${name} (on demand)`, estimate: '$0 for compute at zero replicas. Active costs depend on CPU, memory and time spent working.' });
    else lines.push(continuousWorkerCost('azure', name, service));
  }
  const cron = workloads.filter((service) => service.workloadKind === 'cron').length;
  if (cron) lines.push({ item: `${cron} scheduled job(s)`, estimate: 'Compute is billed when a scheduled job runs, even with zero incoming requests.' });
  lines.push({ item: 'Private network for the apps (load balancer and two public addresses), shared by all of the project\'s environments', estimate: `about $${azureNetworkMonthlyUsd} per month for the project`, sharedMonthlyUsd: azureNetworkMonthlyUsd });
  const dedicatedAzureDb = requestedDatabasePlacement(environment.database) === 'dedicated';
  if (dedicatedAzureDb) lines.push(azureDatabaseCost(azureDatabaseServerSettings(environment), true, environment.database?.resilience?.availability === 'regional'));
  if ((environment.database && !dedicatedAzureDb) || (spec && azureProjectEnvironments(spec).some(name => {
    const db = spec.environments[name]!.database; return db && requestedDatabasePlacement(db) !== 'dedicated';
  }))) {
    lines.push(azureDatabaseCost(spec?.databaseServers?.azure));
  }
  lines.push({ item: 'Container Registry (Basic), shared by the project', estimate: `about $${azureRegistryMonthlyUsd} per month for the project`, sharedMonthlyUsd: azureRegistryMonthlyUsd });
  if (environment.deploy?.strategy === 'branch') lines.push({ item: 'Dedicated Container Registry (Basic) for this CI environment', estimate: `about $${azureRegistryMonthlyUsd} per month for its Basic registry`, fixedMonthlyUsd: azureRegistryMonthlyUsd });
  const buckets = Object.keys(environment.storage ?? {}).length;
  if (buckets) lines.push({ item: `${buckets} Blob storage container(s)`, estimate: storageEstimate });
  lines.push({ item: 'Key Vault, logs, image builds', estimate: 'A few secrets with occasional access usually cost very little. Logs and builds depend on usage.' });
  return costReview(environment, 'eastus2', lines, {
    continuing: ['A shared private network, addresses and container registry can keep billing while another environment uses them.'],
  });
}

export function gcpCostReview(environment: EnvironmentSpec, _name?: string) {
  const lines: CostLine[] = [];
  const frontend = publicGoogleFrontend(environment);
  if (frontend) lines.push({ item: `Dedicated Google HTTPS frontend for ${frontend.hostname}`,
    estimate: `Budget $${googleForwardingMonthlyUsd} for 730 hours of forwarding, plus requests, processing and transfer. Keeping a reserved IP after a partial setup can incur charges.`,
    fixedMonthlyUsd: googleForwardingMonthlyUsd });
  if (frontend?.cloudArmorPreview) lines.push({ item: 'Cloud Armor preview and request logs',
    estimate: 'Policy, rule, request and log volume charges are additional to the forwarding estimate.' });
  const customComputeServices = new Set<string>();
  const extensionCostLines: CostLine[] = [];
  for (const [name, service] of Object.entries(environment.services)) {
    for (const [extName, rawConfig] of Object.entries(service.extensions ?? {})) {
      const registered = getPluginServiceExtension(extName);
      if (!registered) {
        customComputeServices.add(name);
        extensionCostLines.push({
          item: `Service ${name} (extension "${extName}" not installed)`,
          estimate: `Cost estimate unavailable until plugin ${recommendedPluginPackageForExtension(extName)} is installed.`,
        });
        continue;
      }
      if (!registered.extension.estimateMonthlyCost) continue;
      const parsed = registered.extension.configSchema.safeParse(rawConfig);
      if (!parsed.success) continue;
      const contributed = registered.extension.estimateMonthlyCost({
        environmentName: _name,
        environmentSpec: environment,
        serviceName: name,
        serviceSpec: service,
        config: parsed.data,
      });
      if (contributed.replacesDefaultCompute) customComputeServices.add(name);
      extensionCostLines.push(...contributed.lines);
    }
  }
  const web = Object.entries(environment.services).filter(([name, service]) => !customComputeServices.has(name) && (service.workloadKind ?? 'web') === 'web' && !service.alwaysOn && (service.minInstances ?? 0) === 0).length;
  if (web) lines.push({ item: `${web} Cloud Run web service(s) that scale to zero`, estimate: '$0 for compute at zero instances' });
  lines.push(...extensionCostLines);
  if (frontend?.redirectHttp) lines.push({ item: 'HTTP-to-HTTPS redirect on the same Google IP',
    estimate: 'Adds one global forwarding rule. Extra rules beyond the included allowance can increase the monthly cost.' });
  const activeJobs = Object.values(environment.services).filter(service => service.workloadKind === 'cron' && !service.cronPaused).length;
  if (activeJobs) lines.push({ item: `${activeJobs} scheduled job(s)`, estimate: 'Compute is billed during scheduled runs even with zero web traffic.' });
  for (const [name, service] of Object.entries(environment.services)) {
    if (service.workloadKind === 'cron' && service.cronPaused) {
      lines.push({ item: `Scheduled job ${name} (paused)`, estimate: '$0 for scheduled compute while paused' });
    }
  }
  for (const [name, service] of Object.entries(environment.services)) {
    if (customComputeServices.has(name)) continue;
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
          estimate: '$0 fixed compute floor at zero instances. Brief checks still run every 5 minutes. A missed wake waits for the next check. Active compute, tasks and scheduling can add charges.',
        });
        continue;
      }
      if (service.onDemand) {
        lines.push({ item: `Worker ${name} (on demand, ${service.cpu ?? '1'} vCPU, ${service.memory ?? '512Mi'}, checks every minute)`,
          fixedMonthlyUsd: 2, estimate: 'about $2 per month for checks, plus compute while working' });
      } else lines.push(continuousWorkerCost('cloudrun', name, service));
      continue;
    }
    const { cpu, memory, perInstance } = googleCompute(service, service.alwaysOn ? 'web' : 'warm');
    const fixedMonthlyUsd = perInstance * warmWebCount;
    const mode = service.alwaysOn ? 'always on' : 'warm, CPU throttled when idle';
    lines.push({
      item: `Web service ${name} (${mode}, min ${warmWebCount} instance${warmWebCount === 1 ? '' : 's'}, ${cpu} vCPU, ${memory})`,
      estimate: `about $${fixedMonthlyUsd} per month${service.alwaysOn ? '' : ' while idle, plus active request time'}`,
      fixedMonthlyUsd,
    });
  }
  if (environment.database?.hostEnvironment) lines.push({ item: `Postgres database on ${environment.database.hostEnvironment}’s existing Cloud SQL instance`,
    estimate: 'The existing instance covers compute. Additional data and backups can increase storage charges.' });
  else if (environment.database?.placement === 'app') {
    const { tier, monthlyUsd } = gcpSmallestDatabaseSize();
    lines.push({ item: `Its own Postgres database on the app's one shared Cloud SQL server (${tier}, 10 GB, daily backups)`,
      estimate: `about $${monthlyUsd} per month for the server, plus storage and backups, charged once for the whole app`, sharedMonthlyUsd: monthlyUsd });
  } else if (environment.database) {
    const shape = gcpDatabaseShape(environment.database);
    const regionalHa = environment.database.resilience?.availability === 'regional';
    lines.push({
      item: 'Cloud SQL Postgres (' + shape.tier + (regionalHa ? ', regional HA' : '') + ')',
      estimate: `about $${shape.monthlyUsd} per month for compute${regionalHa ? ' (primary + standby)' : ''}, plus storage and backups`,
      fixedMonthlyUsd: shape.monthlyUsd,
    });
  }
  if (environment.cache) lines.push({ item: `Memorystore Redis (${environment.cache.tier ?? 'BASIC'}, ${environment.cache.size ?? '1gb'})`, estimate: 'Provisioned memory is billed while idle. The total depends on the region, capacity and service tier.' });
  const queues = Object.keys(environment.queues ?? {}).length;
  if (queues) lines.push({ item: `${queues} Pub/Sub queue(s)`, estimate: 'Usually inexpensive at low volumes. Costs grow with message volume and delivery.' });
  const buckets = Object.keys(environment.storage ?? {}).length;
  if (buckets) lines.push({ item: `${buckets} Cloud Storage bucket(s)`, estimate: storageEstimate });
  lines.push({ item: 'Secret Manager, Artifact Registry, Cloud Build', estimate: 'A few secrets usually cost pennies per month. Stored versions and images can cost money even without traffic. Builds depend on usage.' });
  for (const { domain } of environmentDomains(environment)) lines.push({ item: `Custom domain ${domain}`, estimate: '$0 for the Google-managed certificate. DNS uses your existing zone.' });
  return costReview(environment, 'us-central1', lines);
}

function costReview(environment: EnvironmentSpec, region: string, items: CostLine[],
  options: { continuing?: string[]; currency?: string; prerequisite?: string } = {}) {
  const assumptions = `Zero incoming requests over 730 hours. Monthly USD ballparks for ${region} use rounded examples. Actual prices vary. Fixed costs are per environment. Count shared costs once per project. Subtotals cover idle costs before credits, discounts and taxes. Storage, scheduled work and usage can add charges. Negligible sub-dollar plumbing charges (such as secret versions, KMS keys, state buckets, or a few cents for builds) do not warrant separate cost approval.`;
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
