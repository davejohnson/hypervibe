import { engineEnvironmentProblems, isEngineManaged } from './infrastructure-engine-selection.js';
import type { EnvironmentSpec, ProjectSpec } from '../spec/spec.schema.js';
import type { WorkloadKind } from '../entities/service.entity.js';
import {
  providerRegistry,
  type ProviderImplementationStatus,
  type ProviderLifecycleCapability,
} from '../registry/provider.registry.js';
import { devOpsProviderRegistry } from '../registry/devops.registry.js';
import { canonicalJsonSha256 } from '../../lib/canonical-json.js';
import {
  getPluginServiceExtension,
  recommendedPluginPackageForExtension,
} from '../../plugin/registry.js';

export interface ProviderSpecIssue {
  environment: string;
  field: 'hosting.capabilities' | 'hosting.provider' | 'services.workloadKind' | 'services.volume' | 'services.extensions' | 'database.provider' | 'database.engine' | 'cache.provider' | 'cache.engine' | 'storage.provider' | 'queues' | 'devops.code.provider' | 'devops.ci.provider';
  provider: string;
  service?: string;
  workloadKind?: WorkloadKind;
  engine?: string;
  capability: ProviderLifecycleCapability | 'code-host' | 'ci';
  status?: ProviderImplementationStatus;
  reason?: string;
  volumeSupport?: 'provider-unsupported' | 'not-implemented' | 'workload-unsupported';
  /** Present when a lifecycle exists but its network contract cannot serve the selected host. */
  incompatibleHostingProvider?: string;
  /** Provider-owned declarative constraint that failed after structural spec parsing. */
  configuration?: {
    path: string;
    message: string;
    hint: string;
  };
  available: string[];
}

/**
 * Safe, interface-agnostic rendering of a provider validation failure.
 * Keeping this beside the validator lets every lifecycle entry point report
 * the same error without duplicating provider/maturity/connectivity logic.
 */
export interface ProviderSpecValidationFailure {
  issue: ProviderSpecIssue;
  message: string;
  hint: string;
  details: Record<string, unknown>;
}

function hostingCompatibilityIssue(params: {
  environment: string;
  field: 'database.provider' | 'cache.provider';
  provider: string;
  capability: 'database' | 'cache';
  hostingProvider: string;
}): ProviderSpecIssue | undefined {
  const lifecycle = providerRegistry.getMetadata(params.provider)?.lifecycle;
  const compatible = params.capability === 'database'
    ? lifecycle?.databaseConnectivity?.compatibleHostingProviders
    : lifecycle?.cacheConnectivity?.compatibleHostingProviders;
  if (!compatible || compatible.includes(params.hostingProvider)) return undefined;
  return {
    environment: params.environment,
    field: params.field,
    provider: params.provider,
    capability: params.capability,
    incompatibleHostingProvider: params.hostingProvider,
    reason: `${params.provider} ${params.capability} connectivity is implemented only for workloads hosted by ${compatible.join(', ')}.`,
    available: compatible,
  };
}

function mutationMaturityIssue(params: {
  environment: string;
  field: Extract<ProviderSpecIssue['field'], 'hosting.provider' | 'database.provider' | 'cache.provider' | 'storage.provider' | 'queues'>;
  provider: string;
  capability: ProviderLifecycleCapability;
}): ProviderSpecIssue | undefined {
  if (!providerRegistry.supports(params.provider, params.capability)) return undefined;
  if (providerRegistry.supportsMutation(params.provider, params.capability)) return undefined;
  const maturity = providerRegistry.lifecycleMaturity(params.provider, params.capability);
  return {
    ...params,
    ...(maturity?.status ? { status: maturity.status } : {}),
    ...(maturity?.reason ? { reason: maturity.reason } : {}),
    available: providerRegistry.namesForMutation(params.capability),
  };
}

function queueConfigurationIssues(params: {
  environment: string;
  environmentSpec: EnvironmentSpec;
  provider: string;
}): ProviderSpecIssue[] {
  const queueLifecycle = providerRegistry.getMetadata(params.provider)?.lifecycle?.queue;
  if (
    queueLifecycle?.backend !== 'postgres'
    || queueLifecycle.resources !== 'application-managed'
  ) {
    return [];
  }

  const issues: ProviderSpecIssue[] = [];
  const available = providerRegistry.namesForMutation('queue');
  if (params.environmentSpec.database?.engine !== 'postgres') {
    issues.push({
      environment: params.environment,
      field: 'queues',
      provider: params.provider,
      capability: 'queue',
      configuration: {
        path: `environments.${params.environment}.queues`,
        message: `${params.provider} application-managed PostgreSQL queues require a declared PostgreSQL database in environment "${params.environment}".`,
        hint: `Declare environments.${params.environment}.database with engine "postgres", or remove environments.${params.environment}.queues.`,
      },
      available,
    });
  }

  for (const [queueName, queue] of Object.entries(params.environmentSpec.queues ?? {})) {
    if (queue.ackDeadlineSeconds === undefined) continue;
    const path = `environments.${params.environment}.queues.${queueName}.ackDeadlineSeconds`;
    issues.push({
      environment: params.environment,
      field: 'queues',
      provider: params.provider,
      capability: 'queue',
      configuration: {
        path,
        message: `${params.provider} application-managed PostgreSQL queues do not support ackDeadlineSeconds for queue "${queueName}" in environment "${params.environment}".`,
        hint: `Remove ${path}. ackDeadlineSeconds is available only for provider-managed Pub/Sub queues.`,
      },
      available,
    });
  }
  return issues;
}

function serviceExtensionIssues(params: {
  environment: string;
  environmentSpec: EnvironmentSpec;
}): ProviderSpecIssue[] {
  const issues: ProviderSpecIssue[] = [];
  const hostingProvider = params.environmentSpec.hosting.provider;
  for (const [serviceName, serviceSpec] of Object.entries(params.environmentSpec.services)) {
    const extensions = serviceSpec.extensions;
    if (!extensions) continue;
    for (const [extName, rawConfig] of Object.entries(extensions)) {
      const basePath = `environments.${params.environment}.services.${serviceName}.extensions.${extName}`;
      const registered = getPluginServiceExtension(extName);
      if (!registered) {
        const pkg = recommendedPluginPackageForExtension(extName);
        issues.push({
          environment: params.environment,
          field: 'services.extensions',
          provider: hostingProvider,
          service: serviceName,
          capability: 'hosting',
          reason: 'missing-plugin-extension',
          configuration: {
            path: basePath,
            message: `Service "${serviceName}" in environment "${params.environment}" declares extension "${extName}", which is not provided by any installed Hypervibe plugin.`,
            hint: `Install the plugin with "hypervibe plugin add ${pkg}" before planning, applying, or deploying, or remove ${basePath} from the spec.`,
          },
          available: [],
        });
        continue;
      }
      const { extension } = registered;
      if (!(extension.hostingProviders as readonly string[]).includes(hostingProvider)) {
        issues.push({
          environment: params.environment,
          field: 'services.extensions',
          provider: hostingProvider,
          service: serviceName,
          capability: 'hosting',
          configuration: {
            path: basePath,
            message: `Service extension "${extName}" on service "${serviceName}" does not support hosting provider "${hostingProvider}" in environment "${params.environment}".`,
            hint: `Supported hosting providers for "${extName}": ${extension.hostingProviders.join(', ')}.`,
          },
          available: [...extension.hostingProviders],
        });
        continue;
      }
      const parsed = extension.configSchema.safeParse(rawConfig);
      if (!parsed.success) {
        const first = parsed.error.issues[0];
        const suffix = first?.path.length ? `.${first.path.join('.')}` : '';
        issues.push({
          environment: params.environment,
          field: 'services.extensions',
          provider: hostingProvider,
          service: serviceName,
          capability: 'hosting',
          configuration: {
            path: `${basePath}${suffix}`,
            message: `Invalid configuration for extension "${extName}" on service "${serviceName}" in environment "${params.environment}": ${first?.message ?? 'invalid value'}.`,
            hint: `Fix ${basePath}${suffix} and retry hv_spec.`,
          },
          available: [],
        });
        continue;
      }
      const extraIssues = extension.validateService?.({
        environmentName: params.environment,
        environmentSpec: params.environmentSpec,
        serviceName,
        serviceSpec,
        config: parsed.data,
      }) ?? [];
      for (const extra of extraIssues) {
        issues.push({
          environment: params.environment,
          field: 'services.extensions',
          provider: hostingProvider,
          service: serviceName,
          capability: 'hosting',
          configuration: {
            path: extra.path ? `${basePath}.${extra.path}` : basePath,
            message: extra.message,
            hint: extra.hint ?? `Adjust ${basePath} or service "${serviceName}" settings and retry hv_spec.`,
          },
          available: [],
        });
      }
    }
  }
  return issues;
}

export function firstMissingServiceExtensionFailure(
  spec: ProjectSpec,
  environment?: string
): ProviderSpecValidationFailure | undefined {
  const environments = environment === undefined
    ? Object.entries(spec.environments)
    : Object.entries(spec.environments).filter(([name]) => name === environment);
  for (const [envName, envSpec] of environments) {
    const missing = serviceExtensionIssues({ environment: envName, environmentSpec: envSpec })
      .find((issue) => issue.reason === 'missing-plugin-extension');
    if (missing) return providerSpecValidationFailure(missing);
  }
  return undefined;
}

/**
 * Validate installed provider capabilities after structural Zod parsing.
 * Keeping registry lookup out of the schema lets vendor modules self-register
 * without editing a central enum while still rejecting specs that cannot be
 * executed by this Hypervibe installation.
 */
/**
 * Validates project-level providers plus each environment's providers. Pass
 * `environment` to validate only that environment: an operation on one
 * environment must not be blocked by an unrelated environment's providers.
 */
export function validateProjectSpecProviders(spec: ProjectSpec, environment?: string): ProviderSpecIssue[] {
  const issues: ProviderSpecIssue[] = [];
  if (spec.devops && !devOpsProviderRegistry.codeHost(spec.devops.code.provider)) {
    issues.push({
      environment: 'project',
      field: 'devops.code.provider',
      provider: spec.devops.code.provider,
      capability: 'code-host',
      available: devOpsProviderRegistry.codeHostIds(),
    });
  }
  if (spec.devops?.ci && !devOpsProviderRegistry.ciProvider(spec.devops.ci.provider)) {
    issues.push({
      environment: 'project',
      field: 'devops.ci.provider',
      provider: spec.devops.ci.provider,
      capability: 'ci',
      available: devOpsProviderRegistry.ciProviderIds(),
    });
  } else if (
    spec.devops?.ci
    && !devOpsProviderRegistry.compatible(spec.devops.code.provider, spec.devops.ci.provider)
  ) {
    issues.push({
      environment: 'project',
      field: 'devops.ci.provider',
      provider: spec.devops.ci.provider,
      capability: 'ci',
      available: devOpsProviderRegistry.ciProviderIds()
        .filter((provider) => devOpsProviderRegistry.compatible(spec.devops!.code.provider, provider)),
    });
  }
  const environments = environment === undefined
    ? Object.entries(spec.environments)
    : Object.entries(spec.environments).filter(([name]) => name === environment);
  for (const [environment, environmentSpec] of environments) {
    issues.push(...serviceExtensionIssues({ environment, environmentSpec }));
    const engineProblems = isEngineManaged(environmentSpec) ? engineEnvironmentProblems(spec, environment) : [];
    for (const message of engineProblems) {
      issues.push({
        environment, field: 'hosting.capabilities', provider: environmentSpec.hosting.provider,
        capability: 'hosting', engine: 'opentofu', available: [],
        configuration: {
          path: `environments.${environment}.hosting`, message,
          hint: 'Review the declared capabilities with hv_spec.',
        },
      });
    }
    // Engine capabilities are independent of the unshipped legacy provider writers.
    // Do not promote those writers to mutation-ready to admit an engine environment.
    if (isEngineManaged(environmentSpec)) continue;
    if (!providerRegistry.supports(environmentSpec.hosting.provider, 'hosting')) {
      issues.push({
        environment,
        field: 'hosting.provider',
        provider: environmentSpec.hosting.provider,
        capability: 'hosting',
        ...providerRegistry.lifecycleMaturity(environmentSpec.hosting.provider, 'hosting'),
        available: providerRegistry.namesForMutation('hosting'),
      });
    } else {
      const maturityIssue = mutationMaturityIssue({
        environment,
        field: 'hosting.provider',
        provider: environmentSpec.hosting.provider,
        capability: 'hosting',
      });
      if (maturityIssue) issues.push(maturityIssue);
      const supportedWorkloadKinds = environmentSpec.hosting.provider
        ? providerRegistry.getMetadata(environmentSpec.hosting.provider)
          ?.lifecycle?.hosting?.workloadKinds ?? []
        : [];
      for (const [service, serviceSpec] of Object.entries(environmentSpec.services)) {
        const hosting = providerRegistry.getMetadata(environmentSpec.hosting.provider)?.lifecycle?.hosting;
        if (serviceSpec.volume && !hosting?.serviceVolumes?.workloadKinds.includes(serviceSpec.workloadKind)) {
          const nativeLimitation = hosting?.serviceVolumesUnsupported;
          const volumeSupport = nativeLimitation ? 'provider-unsupported' : hosting?.serviceVolumes ? 'workload-unsupported' : 'not-implemented';
          issues.push({
            environment, field: 'services.volume', provider: environmentSpec.hosting.provider,
            service, capability: 'hosting', available: [], volumeSupport,
            ...(nativeLimitation ? { reason: nativeLimitation.reason } : {}),
            configuration: {
              path: `environments.${environment}.services.${service}.volume`,
              message: nativeLimitation
                ? nativeLimitation.reason
                : hosting?.serviceVolumes
                  ? `Hypervibe does not implement retained volumes for ${serviceSpec.workloadKind} workloads on ${environmentSpec.hosting.provider}.`
                  : `Hypervibe has not implemented retained filesystem mounts for ${environmentSpec.hosting.provider}.`,
              hint: nativeLimitation
                ? `See ${nativeLimitation.documentationUrl}. Choose a hosting provider with an implemented filesystem-mount lifecycle, or adapt the application to external storage before removing volume intent. Object storage is not a filesystem mount.`
                : 'This Hypervibe capability gap does not establish a native platform limitation. Choose an implemented provider/workload combination or complete its mount lifecycle; do not substitute ephemeral storage for a persistent mount.',
            },
          });
        }
        if (providerRegistry.supportsWorkloadKind(
          environmentSpec.hosting.provider,
          serviceSpec.workloadKind
        )) {
          continue;
        }
        issues.push({
          environment,
          field: 'services.workloadKind',
          provider: environmentSpec.hosting.provider,
          service,
          workloadKind: serviceSpec.workloadKind,
          capability: 'hosting',
          reason: `${environmentSpec.hosting.provider} does not implement the ${serviceSpec.workloadKind} workload lifecycle.`,
          available: [...supportedWorkloadKinds],
        });
      }
    }
    if (
      environmentSpec.database
      && !providerRegistry.supports(environmentSpec.database.provider, 'database')
    ) {
      issues.push({
        environment,
        field: 'database.provider',
        provider: environmentSpec.database.provider,
        capability: 'database',
        ...providerRegistry.lifecycleMaturity(environmentSpec.database.provider, 'database'),
        available: providerRegistry.namesForMutation('database'),
      });
    } else if (
      environmentSpec.database
      && !providerRegistry.supportsMutation(environmentSpec.database.provider, 'database')
    ) {
      issues.push(mutationMaturityIssue({
        environment,
        field: 'database.provider',
        provider: environmentSpec.database.provider,
        capability: 'database',
      })!);
    } else if (
      environmentSpec.database
      && !providerRegistry.supportsEngine(
        environmentSpec.database.provider,
        'database',
        environmentSpec.database.engine
      )
    ) {
      issues.push({
        environment,
        field: 'database.engine',
        provider: environmentSpec.database.provider,
        engine: environmentSpec.database.engine,
        capability: 'database',
        available: providerRegistry.getMetadata(environmentSpec.database.provider)
          ?.lifecycle?.databaseEngines ?? [],
      });
    } else if (environmentSpec.database) {
      const compatibilityIssue = hostingCompatibilityIssue({
        environment,
        field: 'database.provider',
        provider: environmentSpec.database.provider,
        capability: 'database',
        hostingProvider: environmentSpec.hosting.provider,
      });
      if (compatibilityIssue) issues.push(compatibilityIssue);
    }
    if (
      environmentSpec.cache
      && !providerRegistry.supports(environmentSpec.cache.provider, 'cache')
    ) {
      issues.push({
        environment,
        field: 'cache.provider',
        provider: environmentSpec.cache.provider,
        capability: 'cache',
        available: providerRegistry.namesForMutation('cache'),
      });
    } else if (
      environmentSpec.cache
      && !providerRegistry.supportsMutation(environmentSpec.cache.provider, 'cache')
    ) {
      issues.push(mutationMaturityIssue({
        environment,
        field: 'cache.provider',
        provider: environmentSpec.cache.provider,
        capability: 'cache',
      })!);
    } else if (
      environmentSpec.cache
      && !providerRegistry.supportsEngine(
        environmentSpec.cache.provider,
        'cache',
        environmentSpec.cache.engine
      )
    ) {
      issues.push({
        environment,
        field: 'cache.engine',
        provider: environmentSpec.cache.provider,
        engine: environmentSpec.cache.engine,
        capability: 'cache',
        available: providerRegistry.getMetadata(environmentSpec.cache.provider)
          ?.lifecycle?.cacheEngines ?? [],
      });
    } else if (environmentSpec.cache) {
      const compatibilityIssue = hostingCompatibilityIssue({
        environment,
        field: 'cache.provider',
        provider: environmentSpec.cache.provider,
        capability: 'cache',
        hostingProvider: environmentSpec.hosting.provider,
      });
      if (compatibilityIssue) issues.push(compatibilityIssue);
    }
    for (const storage of Object.values(environmentSpec.storage ?? {})) {
      if (!providerRegistry.supports(storage.provider, 'storage')) {
        issues.push({
          environment,
          field: 'storage.provider',
          provider: storage.provider,
          capability: 'storage',
          available: providerRegistry.namesForMutation('storage'),
        });
        continue;
      }
      const maturityIssue = mutationMaturityIssue({
        environment,
        field: 'storage.provider',
        provider: storage.provider,
        capability: 'storage',
      });
      if (maturityIssue) issues.push(maturityIssue);
    }
    if (Object.keys(environmentSpec.queues ?? {}).length > 0) {
      const queueProvider = environmentSpec.hosting.provider;
      if (!providerRegistry.supports(queueProvider, 'queue')) {
        issues.push({
          environment,
          field: 'queues',
          provider: queueProvider,
          capability: 'queue',
          available: providerRegistry.namesForMutation('queue'),
        });
      } else {
        const maturityIssue = mutationMaturityIssue({
          environment,
          field: 'queues',
          provider: queueProvider,
          capability: 'queue',
        });
        if (maturityIssue) issues.push(maturityIssue);
        issues.push(...queueConfigurationIssues({
          environment,
          environmentSpec,
          provider: queueProvider,
        }));
      }
    }
  }
  // OpenTofu-engine environments: the engine owns these resources and blocks what it cannot
  // build at plan time, so the legacy lifecycle's "planned" status does not apply to them.
  return issues.filter((issue) => !(issue.status === 'planned'
    && isEngineManaged(spec.environments[issue.environment])
    && ['hosting.provider', 'database.provider', 'storage.provider'].includes(issue.field)));
}

export function firstProviderSpecValidationFailure(
  spec: ProjectSpec,
  environment?: string
): ProviderSpecValidationFailure | undefined {
  return providerSpecValidationFailure(validateProjectSpecProviders(spec, environment)[0]);
}

/**
 * For spec writes: report only issues in what the write changed (new or
 * modified environments, or project-level devops). A write that leaves an
 * environment untouched must not be rejected for that environment's
 * providers; plans and applies still gate it when it is the target.
 */
export function introducedProviderSpecValidationFailure(
  previous: ProjectSpec | null,
  candidate: ProjectSpec
): ProviderSpecValidationFailure | undefined {
  if (!previous) return firstProviderSpecValidationFailure(candidate);
  const changed = (before: unknown, after: unknown) =>
    canonicalJsonSha256(before ?? null) !== canonicalJsonSha256(after ?? null);
  return providerSpecValidationFailure(validateProjectSpecProviders(candidate).find(issue =>
    issue.environment === 'project'
      ? changed(previous.devops, candidate.devops)
      : changed(previous.environments[issue.environment], candidate.environments[issue.environment])));
}

function providerSpecValidationFailure(
  issue: ProviderSpecIssue | undefined
): ProviderSpecValidationFailure | undefined {
  if (!issue) return undefined;

  const label = issue.capability;
  const engineIssue = issue.field.endsWith('.engine');
  const workloadKindIssue = issue.field === 'services.workloadKind';
  const plannedCapability = issue.status === 'planned';
  const hostingCompatibilityIssue = Boolean(issue.incompatibleHostingProvider);
  const configurationIssue = issue.configuration;
  return {
    issue,
    message: plannedCapability
      ? `${issue.provider} ${label} is planned and is not enabled for lifecycle mutation in environment "${issue.environment}".`
      : configurationIssue
        ? configurationIssue.message
      : workloadKindIssue
        ? `${issue.provider} hosting does not support workload kind "${issue.workloadKind}" for service "${issue.service}" in environment "${issue.environment}".`
      : hostingCompatibilityIssue
        ? `${issue.provider} ${label} cannot serve workloads hosted by "${issue.incompatibleHostingProvider}" in environment "${issue.environment}".`
        : engineIssue
          ? `${issue.provider} does not support ${label} engine "${issue.engine}" in environment "${issue.environment}".`
          : issue.field.startsWith('devops.')
            ? `Unknown or incompatible ${label} provider "${issue.provider}".`
            : `Unknown ${label} provider "${issue.provider}" in environment "${issue.environment}".`,
    hint: plannedCapability
      ? `${issue.reason ?? 'This capability has not completed its live-readiness prerequisites.'} Ready lifecycle providers: ${issue.available.join(', ') || 'none'}. You may still connect the provider and use hv_inspect for read-only forensics.`
      : configurationIssue
        ? configurationIssue.hint
      : workloadKindIssue
        ? `Supported workload kinds for ${issue.provider}: ${issue.available.join(', ') || 'none'}. Choose one of those kinds or select a hosting provider that implements ${issue.workloadKind}.`
      : hostingCompatibilityIssue
        ? `${issue.reason} Compatible hosting providers: ${issue.available.join(', ') || 'none'}.`
        : engineIssue
          ? `Supported ${label} engines for ${issue.provider}: ${issue.available.join(', ') || 'none'}.`
          : `Available ${label} providers: ${issue.available.join(', ')}.`,
    details: {
      path: configurationIssue
        ? configurationIssue.path
        : issue.field.startsWith('devops.')
        ? issue.field
        : workloadKindIssue
          ? `environments.${issue.environment}.services.${issue.service}.workloadKind`
        : `environments.${issue.environment}.${issue.field}`,
      capability: issue.capability,
      ...(issue.volumeSupport ? { volumeSupport: issue.volumeSupport } : {}),
      ...(issue.status ? { maturityStatus: issue.status } : {}),
      ...(issue.reason && issue.status ? { maturityReason: issue.reason } : {}),
      ...(issue.reason && !issue.status ? { reason: issue.reason } : {}),
      ...(issue.incompatibleHostingProvider
        ? { incompatibleHostingProvider: issue.incompatibleHostingProvider }
        : {}),
      ...(issue.engine ? { engine: issue.engine } : {}),
      ...(issue.service ? { service: issue.service } : {}),
      ...(issue.workloadKind ? { workloadKind: issue.workloadKind } : {}),
    },
  };
}
