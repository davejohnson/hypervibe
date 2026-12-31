import { parse } from 'tldts';
import { publicGoogleFrontend } from '../spec/google-routing.js';
import { requestedDatabasePlacement, sharedServerOldestMajor } from '../spec/database-defaults.js';
import { servesHostname, type DomainRedirectSpec } from '../spec/domain-redirects.js';
import { desiredDomainServiceName as domainServiceFor } from './domain-attach-policy.js';
import type { EnvironmentSpec, ProjectSpec } from '../spec/spec.schema.js';
import { isQueueOnDemandWorker } from '../spec/worker-mode.js';
import { secretServiceScopeProblems } from './secret-service-scope.js';
import { gcpSecretScopeProblems } from './gcp-secret-scope.js';
import { gcpDatabaseAliasProblems } from './gcp-runtime-env.js';

/** Hosting providers the managed OpenTofu engine builds. Everything else is Railway, which the engine never touches. */
export const ENGINE_HOSTING_PROVIDERS: readonly string[] = ['cloudrun', 'aws', 'azure'];

/** The engine is not a choice: Google Cloud, AWS and Azure always use it; Railway never does. */
export function isEngineManaged(environment: EnvironmentSpec | undefined): boolean {
  return environment !== undefined && ENGINE_HOSTING_PROVIDERS.includes(environment.hosting.provider);
}

export function azureProjectEnvironments(spec: ProjectSpec): string[] {
  return Object.keys(spec.environments).filter(name => spec.environments[name]!.hosting.provider === 'azure').sort();
}

const present = (value: unknown): boolean => value !== undefined && value !== null
  && !(typeof value === 'object' && Object.keys(value as object).length === 0);

/** SendGrid email features (anything beyond Cloudflare Email Routing forwarding). */
export function hasSendGridEmail(email: EnvironmentSpec['email'] | undefined): boolean {
  if (!email?.enabled) return false;
  return Boolean(email.sender || email.inbound || email.deliveryEvents || !email.forwarding);
}

/**
 * Capabilities no OpenTofu engine builds yet. Every cloud refuses them the same way,
 * so declared intent is never silently dropped from a plan. A cloud adds only its own
 * differences in its own planner.
 */
export function commonEngineProblems(environment: EnvironmentSpec): string[] {
  const problems: string[] = [];
  if (Object.values(environment.services).some(service => service.removeEnvVars?.length)) {
    problems.push('This cloud does not support confirmed service-specific variable retirement yet.');
  }
  const unsupported: Array<[string, unknown]> = [
    ['domainRecreateRevision', environment.domainRecreateRevision],
    ['domainRegistration', environment.hosting.provider === 'cloudrun' ? undefined : environment.domainRegistration], ['webhooks', environment.webhooks], ['ios', environment.ios],
    ['backups', environment.backups?.mode === 'daily' ? environment.backups : undefined],
    ['email', hasSendGridEmail(environment.email) ? environment.email : undefined],
    ['deploy.trigger="native"', environment.deploy?.trigger === 'native' ? environment.deploy : undefined],
    ['deploy.promoteFrom', environment.deploy?.promoteFrom], ['deploy.promotionTests', environment.deploy?.promotionTests],
  ];
  for (const [field, value] of unsupported) {
    if (present(value)) problems.push(`${field} is not yet managed by the OpenTofu engine; this capability must be implemented before this environment can be deployed.`);
  }
  if (environment.migrations?.mode === 'tool') {
    problems.push('migrations.mode="tool" is not yet supported by the OpenTofu engine'
      + (environment.hosting.provider === 'cloudrun' ? '; use "releaseCommand".' : '.'));
  }
  if (environment.database?.seedCommand !== undefined) {
    problems.push('database.seedCommand is not yet supported by the OpenTofu engine: remove it from the spec and have the app seed an empty database when it starts (for example in its migrations).');
  }
  const resilience = environment.database?.resilience;
  if (resilience) {
    if (resilience.backups !== undefined) {
      problems.push('database.resilience.backups is not yet supported by the OpenTofu engine; use database.automatedBackups: true for provider-managed backups and point-in-time recovery.');
    }
    const requestedPlacement = requestedDatabasePlacement(environment.database);
    const isSharedDb = requestedPlacement === 'app'
      || Boolean(environment.database?.hostEnvironment)
      || ((environment.hosting.provider === 'aws' || environment.hosting.provider === 'azure') && requestedPlacement !== 'dedicated');
    if (resilience.availability === 'regional' && isSharedDb) {
      problems.push('database.resilience.availability="regional" requires a dedicated database (set database.placement="dedicated" on AWS/Azure, or remove placement="app"/hostEnvironment on Google Cloud) so regional HA does not affect shared tenants.');
    }
    if (Object.keys(resilience.replicas ?? {}).length) {
      problems.push('database.resilience.replicas is not yet supported by the OpenTofu engine (managed read-replica connection wiring and promoted-replica protection are not yet implemented).');
    }
  }
  for (const [name, service] of Object.entries(environment.services)) {
    if (service.volume) problems.push(`Service ${name}: filesystem volumes are not yet managed by the OpenTofu engine.`);
    if (service.releaseCommand) problems.push(`Service ${name}: release commands are not yet supported by the OpenTofu engine.`);
  }
  if (environment.hosting.provider !== 'cloudrun') problems.push(...googleOnlyProblems(environment));
  return problems;
}

/** Settings only the Google Cloud engine builds so far; the other clouds refuse them instead of dropping them. */
function googleOnlyProblems(environment: EnvironmentSpec): string[] {
  const cloud = environment.hosting.provider === 'aws' ? 'AWS' : 'Azure';
  const problems: string[] = [];
  if (environment.migrations?.mode === 'releaseCommand') problems.push(`migrations.mode="releaseCommand" is not yet supported on ${cloud}.`);
  if (environment.database?.size) problems.push(`database.size is not yet supported on ${cloud}.`);
  if (environment.database?.deletionProtection !== undefined) problems.push(`database.deletionProtection is not yet supported on ${cloud}.`);
  return problems;
}

export function declaresSharedCloudSql(environment: EnvironmentSpec | undefined): boolean {
  return environment?.hosting.provider === 'cloudrun' && environment.database?.provider === 'cloudsql'
    && (environment.database.placement === 'app' || Boolean(environment.database.hostEnvironment));
}

/**
 * What `database.placement: "app"` (the environment's own database on one server the app's environments use together)
 * cannot be combined with yet. Each is refused whole, before anything is requested or created, never half done.
 */
export function sharedDatabaseSpecProblems(spec: ProjectSpec, environmentName: string): string[] {
  const environment = spec.environments[environmentName];
  const database = environment?.database;
  const problems: string[] = [];
  const onServer = 'on the app\'s shared database server';
  const from = environment?.dataMigration?.fromEnvironment;
  if (from && environment?.dataMigration?.include.database && declaresSharedCloudSql(spec.environments[from])) {
    problems.push(`dataMigration copies the database of ${from}, which is ${onServer}. That is not available yet.`);
  }
  if (!database || !declaresSharedCloudSql(environment)) return problems;
  if (!database.hostEnvironment && Object.values(environment!.services).some((service) => service.workloadKind === 'worker' && service.onDemand)) {
    problems.push(`${environmentName} has an on-demand worker that counts pending work in the database. That is not available yet ${onServer}; give ${environmentName} its own database (remove "placement") or run the worker all the time.`);
  }
  if (database.size !== undefined) problems.push(`database.size cannot be set for ${environmentName}: its database is ${onServer}, whose size is not chosen by one environment. Remove "size", or remove "placement" to give ${environmentName} its own database.`);
  if (!database.hostEnvironment && database.version !== undefined && database.version < sharedServerOldestMajor) problems.push(`database.version cannot be set to ${database.version} for ${environmentName}. The app's shared database server needs PostgreSQL ${sharedServerOldestMajor} or later.`);
  if (database.deletionProtection === true) problems.push(`database.deletionProtection cannot be turned on for ${environmentName}: ${onServer} only the server is protected, and removing ${environmentName}'s database always asks for confirmation. Remove "deletionProtection", or remove "placement" to give ${environmentName} a protected database of its own.`);
  if (environment!.dataMigration) problems.push(`dataMigration is not available yet for ${environmentName}, whose database is ${onServer}.`);
  return problems;
}

/** Use the account that owns the declared primary Cloudflare zone. */
export function gcpRegistrarSpec(spec: EnvironmentSpec): EnvironmentSpec | string {
  const registration = spec.domainRegistration;
  const dns = spec.dns;
  if (spec.hosting.provider !== 'cloudrun' || !registration?.register || !spec.domain || dns?.provider !== 'cloudflare'
    || dns.zone.name !== spec.domain.trim().toLowerCase().replace(/\.$/, '')
    || registration.accountId && registration.accountId !== dns.zone.accountId) {
    return 'Cloud Run domainRegistration needs the primary domain’s Cloudflare DNS zone and the same account for registration and DNS.';
  }
  return { ...spec, domainRegistration: { ...registration, accountId: dns.zone.accountId } };
}

/** Unsupported desired state must block planning instead of falling back to another engine. */
export function engineEnvironmentProblems(spec: ProjectSpec, environmentName: string): string[] {
  const environment = spec.environments[environmentName];
  if (!environment) return [`Spec has no environment "${environmentName}".`];
  // AWS and Azure add their own provider capabilities in their engine planners.
  // A secret limited to named services must never fall back to every service.
  const scopeProblems = secretServiceScopeProblems(spec, environmentName);
  if (environment.hosting.provider === 'aws' || environment.hosting.provider === 'azure') {
    return [...commonEngineProblems(environment), ...scopeProblems];
  }
  const problems: string[] = [...scopeProblems, ...gcpSecretScopeProblems(spec, environmentName), ...gcpDatabaseAliasProblems(environment), ...sharedDatabaseSpecProblems(spec, environmentName)];
  if (!isEngineManaged(environment)) problems.push('The OpenTofu engine currently supports only hosting.provider="cloudrun".');
  problems.push(...commonEngineProblems(environment));
  if (environment.domainRegistration?.register) {
    const registrar = gcpRegistrarSpec(environment);
    if (typeof registrar === 'string') problems.push(registrar);
  }
  // Cloud Run cannot switch traffic to another environment yet; AWS and Azure can.
  if (present(environment.domainTarget)) problems.push('domainTarget is not yet managed by the OpenTofu engine; this capability must be implemented before this environment can be deployed.');
  if (environment.migrations?.mode === 'releaseCommand' && !environment.migrations.command?.trim()) problems.push('migrations.mode="releaseCommand" needs a command.');
  if (environment.domain || environment.domains?.length) {
    if (environment.domainProxy) problems.push('domainProxy must be off: Google issues the certificate and needs DNS-only records.');
    if (environmentDomains(environment).some(route => !route.service)) problems.push('Choose the public web service for each hostname when the environment has multiple public services.');
  }
  for (const [name, storage] of Object.entries(environment.storage ?? {})) {
    if (storage.provider !== 'gcs') problems.push(`Storage ${name}: the OpenTofu engine manages buckets only with provider "gcs".`);
    if (storage.purpose === 'backup') problems.push(`Storage ${name}: backup destinations are not yet managed by the OpenTofu engine.`);
    for (const service of storage.injectInto) {
      if (!environment.services[service]) problems.push(`Storage ${name}: injectInto names undeclared service ${service}.`);
    }
  }
  if (environment.cache && environment.cache.provider !== 'memorystore') {
    problems.push('The OpenTofu engine manages caches only with provider "memorystore".');
  }
  const database = environment.database;
  if (database) {
    if (database.engine !== 'postgres') problems.push('The OpenTofu engine manages Cloud SQL only with engine "postgres".');
    if (database.provider !== 'cloudsql') problems.push('The OpenTofu engine manages databases only with provider "cloudsql".');
    if (database.hostEnvironment && environment.hosting.allowedRegions?.length) {
      const hostRegion = spec.environments[database.hostEnvironment]?.hosting.region;
      if (hostRegion && !environment.hosting.allowedRegions.includes(hostRegion)) {
        problems.push(`Database hostEnvironment "${database.hostEnvironment}" runs in "${hostRegion}", which is outside hosting.allowedRegions (${environment.hosting.allowedRegions.join(', ')}).`);
      }
    }
  }
  for (const [name, service] of Object.entries(environment.services)) {
    if (service.workloadKind === 'cron' && (!service.cronSchedule || !service.startCommand)) {
      problems.push(`Scheduled job ${name} needs cronSchedule and startCommand (the command each run executes).`);
    }
    if (service.workloadKind !== 'web' && !isQueueOnDemandWorker(service) && service.cpu && Number(service.cpu) < 1) {
      // Worker pools and jobs keep CPU always allocated, which Cloud Run allows only from 1 vCPU.
      problems.push(`Service ${name}: background workers and scheduled jobs on Cloud Run need at least 1 vCPU (cpu "${service.cpu}" is rejected by Google).`);
    }
    if (isQueueOnDemandWorker(service) && service.cpu && Number(service.cpu) < 1) {
      const memory = service.memory ?? '512Mi';
      const memoryMiB = memory.endsWith('Gi') ? parseInt(memory, 10) * 1024 : parseInt(memory, 10);
      if (memoryMiB > 512) {
        problems.push(`Service ${name}: Cloud Run services with more than 512Mi memory (${memory}) need at least 1 vCPU (cpu "${service.cpu}" is rejected by Google).`);
      }
    }
    if (service.onDemand && !environment.database) {
      problems.push(`Service ${name}: an on-demand worker counts pending work in the app database, so the environment needs a database.`);
    }
    if (service.workloadKind === 'worker' && !isQueueOnDemandWorker(service) && service.maxInstances !== undefined) {
      problems.push(`Service ${name}: Cloud Run worker pools use fixed manual instance counts and do not support maxInstances. Use minInstances for a continuous worker pool or mode="on-demand" for autoscaling.`);
    }
    if ((service.workloadKind ?? 'web') === 'web' && service.concurrency !== undefined && service.concurrency > 1 && service.cpu !== undefined && Number(service.cpu) < 1) {
      problems.push(`Service ${name}: Cloud Run requires at least 1 vCPU for concurrency > 1 (cpu "${service.cpu}", concurrency ${service.concurrency}).`);
    }
  }
  return problems;
}

export { domainServiceFor };

/** The primary hostname stays first for consumers that publish the canonical URL. */
export function environmentDomains(environment: EnvironmentSpec) {
  const primary = environment.domain?.trim().toLowerCase().replace(/\.$/, '');
  const defaultService = domainServiceFor(environment);
  return [
    ...(primary ? [{ domain: primary, dns: environment.dns, service: defaultService }] : []),
    ...(environment.domains ?? []).map(({ domain, dns, service }) => ({ domain, dns,
      service: service === undefined ? defaultService : domainServiceFor(environment, service) })),
  ];
}

/** A dedicated Google frontend also reports HTTPS readiness, outside direct hosting attachments. */
export function environmentHttpsRoutes(env: EnvironmentSpec) {
  const routes = environmentDomains(env);
  const frontend = publicGoogleFrontend(env);
  if (frontend && !routes.some(route => route.domain === frontend.hostname)) {
    routes.push({ domain: frontend.hostname, service: frontend.service, dns: frontend.dns });
  }
  for (const domain of frontend?.externalHostnames ?? []) {
    routes.push({ domain, service: frontend?.service, dns: undefined });
  }
  return routes;
}

/** Derive from the final routes so moving a domain cannot leave a generated redirect behind. */
export function environmentDomainRedirects(spec: ProjectSpec, name: string): DomainRedirectSpec[] {
  const env = spec.environments[name];
  if (!env) return [];
  if (env.domainRedirects !== undefined) return env.domainRedirects;
  if (!isEngineManaged(env)) return [];
  return environmentHttpsRoutes(env).flatMap(({ domain, dns, service }) => {
    if (!service || dns?.provider !== 'cloudflare' || dns.zone.name !== domain
      || dns.policy?.exposure === 'private' || dns.policy?.tls === 'disabled') return [];
    const root = parse(domain, { allowPrivateDomains: true });
    const from = `www.${domain}`;
    if (!root.isIcann || root.domain !== domain || from.length > 253) return [];
    if (Object.values(spec.environments).some(other => servesHostname(other, from)
      || servesHostname(other, `*.${domain}`) || (other !== env && servesHostname(other, domain))
      || other.domainRedirects?.some(rule => rule.from === from))) return [];
    const { provider, zone, connectionScope } = dns;
    return [{ from, to: domain, statusCode: 301 as const, dns: { provider, zone, ...(connectionScope && { connectionScope }) } }];
  });
}

/** Project one declared hostname for native APIs and DNS planners that operate on a single route. */
export function routeEnvironment(environment: EnvironmentSpec, hostname: string): EnvironmentSpec {
  const route = environmentDomains(environment).find(item => item.domain === hostname);
  if (!route) throw new Error(`No declared route for ${hostname}.`);
  return { ...environment, domain: route.domain, domainService: route.service, dns: route.dns, domains: undefined };
}
