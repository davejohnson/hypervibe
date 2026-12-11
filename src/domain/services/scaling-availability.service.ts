import type { EnvironmentSpec, ServiceSpec } from '../spec/spec.schema.js';
import { requestedDatabasePlacement } from '../spec/database-defaults.js';
import { isQueueOnDemandWorker } from '../spec/worker-mode.js';

export interface ServiceScalingSummary {
  name: string;
  workloadKind: 'web' | 'worker' | 'cron';
  mode: 'scale-to-zero' | 'warm' | 'always-on' | 'on-demand' | 'continuous' | 'paused' | 'scheduled';
  minInstances: number;
  maxInstances?: number;
  concurrency?: number | string;
  autoscaling: string;
  source: 'spec' | 'default';
}

export interface DatabaseAvailabilitySummary {
  placement: 'dedicated' | 'app' | 'hostEnvironment';
  availability: 'zonal' | 'regional';
  source: 'spec' | 'default';
  failover: string;
  replicas: Array<{
    name: string;
    region: string;
    crossRegion: boolean;
    tier?: string;
  }>;
}

export interface ScalingAndAvailabilitySummary {
  provider: 'cloudrun' | 'aws' | 'azure';
  region: string;
  allowedRegions?: string[];
  compute: {
    topology: 'single-region-multi-zone';
    mode: 'single-region' | 'multi-region-active-passive' | 'multi-region-active-active';
    standbyRegions?: string[];
    rpoMinutes?: number;
    rtoMinutes?: number;
    services: ServiceScalingSummary[];
  };
  database?: DatabaseAvailabilitySummary;
  productionRecommendations: string[];
}

/**
 * Verify that an environment's resolved primary region, storage buckets,
 * database replicas, and standby regions all stay within `hosting.allowedRegions`.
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
  for (const standby of environment.availability?.standbyRegions ?? []) {
    if (!allowedSet.has(standby)) {
      problems.push(`Standby region "${standby}" is outside hosting.allowedRegions (${allowed.join(', ')}).`);
    }
  }
  return problems;
}

function summarizeServiceScaling(
  provider: 'cloudrun' | 'aws' | 'azure',
  name: string,
  service: ServiceSpec,
): ServiceScalingSummary {
  const kind = service.workloadKind ?? 'web';
  const explicit = service.minInstances !== undefined || service.maxInstances !== undefined || service.concurrency !== undefined || service.alwaysOn !== undefined;
  const source: 'spec' | 'default' = explicit ? 'spec' : 'default';

  if (kind === 'cron') {
    return {
      name,
      workloadKind: 'cron',
      mode: 'scheduled',
      minInstances: 0,
      maxInstances: 1,
      autoscaling: `Scheduled execution (${service.cronSchedule ?? 'cron'})`,
      source: 'default',
    };
  }

  if (kind === 'worker') {
    if (service.workerPaused) {
      return {
        name,
        workloadKind: 'worker',
        mode: 'paused',
        minInstances: 0,
        maxInstances: 0,
        autoscaling: 'Paused at 0 instances',
        source: 'spec',
      };
    }
    if (isQueueOnDemandWorker(service) || service.onDemand) {
      const maxInstances = service.maxInstances ?? 1;
      const autoscaling = provider === 'cloudrun'
        ? isQueueOnDemandWorker(service)
          ? `Cloud Tasks wake + 5-min fallback, 0–${maxInstances} instance(s) (concurrency 1)`
          : 'SQL pending-work workflow poll (every 1 min), 0–1 instance'
        : provider === 'aws'
          ? isQueueOnDemandWorker(service)
            ? 'Step Functions wake + 5-min fallback Fargate task, 0–1 task'
            : 'Step Functions SQL poll (every 1 min), 0–1 Fargate task'
          : isQueueOnDemandWorker(service)
            ? `Internal HTTP wake + 5-min fallback, 0–${maxInstances} replica(s) (concurrency 1)`
            : `KEDA PostgreSQL scaler (every 1 min), 0–${maxInstances} replica(s)`;
      return {
        name,
        workloadKind: 'worker',
        mode: 'on-demand',
        minInstances: 0,
        maxInstances,
        ...(isQueueOnDemandWorker(service) ? { concurrency: 1 } : {}),
        autoscaling,
        source,
      };
    }
    const minInstances = service.minInstances ?? 1;
    const maxInstances = provider === 'azure' ? (service.maxInstances ?? Math.max(1, minInstances)) : minInstances;
    const autoscaling = provider === 'cloudrun'
      ? `Fixed Cloud Run worker pool (${minInstances} instance${minInstances === 1 ? '' : 's'}, manual scaling)`
      : provider === 'aws'
        ? `Fixed ECS Fargate service (${minInstances} task${minInstances === 1 ? '' : 's'})`
        : `Azure Container App (${minInstances}–${maxInstances} replica${maxInstances === 1 ? '' : 's'})`;
    return {
      name,
      workloadKind: 'worker',
      mode: 'continuous',
      minInstances,
      maxInstances,
      autoscaling,
      source,
    };
  }

  // Web service
  if (provider === 'cloudrun') {
    const minInstances = service.minInstances ?? (service.alwaysOn ? 1 : 0);
    const maxInstances = service.maxInstances ?? 100;
    const concurrency = service.concurrency ?? 80;
    const mode = service.alwaysOn ? 'always-on' : minInstances > 0 ? 'warm' : 'scale-to-zero';
    return {
      name,
      workloadKind: 'web',
      mode,
      minInstances,
      maxInstances,
      concurrency,
      autoscaling: `Cloud Run request-based autoscaling (${minInstances}–${maxInstances} instances, up to ${concurrency} concurrent requests/instance${mode === 'warm' ? '; CPU throttled between requests unless alwaysOn: true' : ''})`,
      source,
    };
  }

  if (provider === 'aws') {
    const minInstances = service.minInstances ?? 1;
    const isPublic = service.public !== false;
    const maxInstances = isPublic ? (service.maxInstances ?? Math.max(3, minInstances)) : minInstances;
    return {
      name,
      workloadKind: 'web',
      mode: 'always-on',
      minInstances,
      maxInstances,
      concurrency: 'CPU-based (60% target; per-instance request concurrency not used by ECS Express)',
      autoscaling: isPublic
        ? `ECS Express Fargate autoscaling (${minInstances}–${maxInstances} tasks, target 60% average CPU across 2 AZs)`
        : `Private ECS Fargate service (${minInstances} fixed task${minInstances === 1 ? '' : 's'})`,
      source,
    };
  }

  // Azure Container Apps
  const minInstances = service.minInstances ?? (service.alwaysOn ? 1 : 0);
  const maxInstances = service.maxInstances ?? Math.max(2, minInstances);
  const concurrency = service.concurrency ?? 10;
  return {
    name,
    workloadKind: 'web',
    mode: minInstances > 0 ? 'always-on' : 'scale-to-zero',
    minInstances,
    maxInstances,
    concurrency,
    autoscaling: `Azure Container Apps HTTP scaling (${minInstances}–${maxInstances} replicas, ${concurrency} concurrent requests/replica${service.concurrency === undefined ? ' Azure default' : ''})`,
    source,
  };
}

/**
 * Clear, provider-aware summary of effective scaling bounds, defaults, database
 * failover posture, and residency allowlists for `hv_plan` and `hv_status`.
 */
export function summarizeScalingAndAvailability(
  environment: EnvironmentSpec,
  resolvedRegion?: string,
): ScalingAndAvailabilitySummary | undefined {
  const provider = environment.hosting.provider;
  if (provider !== 'cloudrun' && provider !== 'aws' && provider !== 'azure') return undefined;

  const serviceEntries = Object.entries(environment.services).sort(([a], [b]) => a.localeCompare(b));
  if (!serviceEntries.length && !environment.database && !environment.hosting.allowedRegions && !environment.availability) {
    return undefined;
  }

  const effectiveRegion = environment.hosting.region ?? resolvedRegion ?? 'connection default';
  const services = serviceEntries.map(([name, service]) => summarizeServiceScaling(provider, name, service));

  let database: DatabaseAvailabilitySummary | undefined;
  if (environment.database) {
    const requestedPlacement = requestedDatabasePlacement(environment.database);
    const placement: DatabaseAvailabilitySummary['placement'] = environment.database.hostEnvironment
      ? 'hostEnvironment'
      : requestedPlacement === 'app'
        ? 'app'
        : requestedPlacement === 'dedicated' || provider === 'cloudrun'
          ? 'dedicated'
          : 'app';
    const explicitAvailability = environment.database.resilience?.availability;
    const availability: 'zonal' | 'regional' = explicitAvailability ?? 'zonal';
    const failover = availability === 'regional'
      ? provider === 'cloudrun'
        ? 'Regional Cloud SQL HA: synchronous standby in a second zone within the region with automatic failover.'
        : provider === 'aws'
          ? 'Multi-AZ Aurora cluster: writer + standby reader instance in separate Availability Zones with automatic failover.'
          : 'Zone-redundant Azure PostgreSQL Flexible Server: synchronous standby in a second Availability Zone with automatic failover.'
      : placement === 'app' || placement === 'hostEnvironment'
        ? 'Single-zone shared database server (no automatic zone failover; switch to dedicated placement for regional HA).'
        : provider === 'cloudrun' && environment.database.automatedBackups && !explicitAvailability
          ? 'Existing native Cloud SQL availability_type is preserved while automatedBackups is on (set database.resilience.availability explicitly to "zonal" or "regional" to manage it).'
          : 'Single-zone database instance (no automatic zone failover; set database.resilience.availability="regional" for multi-zone standby).';
    const replicas = Object.entries(environment.database.resilience?.replicas ?? {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, replica]) => {
        const region = replica.region ?? effectiveRegion;
        return {
          name,
          region,
          crossRegion: Boolean(effectiveRegion !== 'connection default' && region !== effectiveRegion),
          ...(replica.tier ? { tier: replica.tier } : {}),
        };
      });
    database = {
      placement,
      availability,
      source: explicitAvailability ? 'spec' : 'default',
      failover,
      replicas,
    };
  }

  const productionRecommendations: string[] = [];
  if (environment.production === true) {
    if (database && database.availability !== 'regional') {
      productionRecommendations.push(
        database.placement === 'dedicated'
          ? 'Production database is zonal (single zone). Set database.resilience.availability="regional" for automatic multi-zone failover (adds standby compute cost).'
          : 'Production database is on a shared single-zone server. Move to dedicated placement with database.resilience.availability="regional" for automatic multi-zone failover.',
      );
    }
    const coldWeb = services.filter((s) => s.workloadKind === 'web' && s.minInstances === 0);
    if (coldWeb.length) {
      productionRecommendations.push(
        `Production web service${coldWeb.length === 1 ? '' : 's'} (${coldWeb.map((s) => s.name).join(', ')}) scale to zero when idle. Set minInstances >= 1 (or alwaysOn: true) if cold-start latency is unacceptable for users.`,
      );
    }
  }

  return {
    provider,
    region: effectiveRegion,
    ...(environment.hosting.allowedRegions ? { allowedRegions: environment.hosting.allowedRegions } : {}),
    compute: {
      topology: 'single-region-multi-zone',
      mode: environment.availability?.mode ?? 'single-region',
      ...(environment.availability?.standbyRegions?.length ? { standbyRegions: environment.availability.standbyRegions } : {}),
      ...(environment.availability?.rpoMinutes !== undefined ? { rpoMinutes: environment.availability.rpoMinutes } : {}),
      ...(environment.availability?.rtoMinutes !== undefined ? { rtoMinutes: environment.availability.rtoMinutes } : {}),
      services,
    },
    ...(database ? { database } : {}),
    productionRecommendations,
  };
}
