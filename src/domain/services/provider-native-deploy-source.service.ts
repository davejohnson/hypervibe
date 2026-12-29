import { EnvironmentRepository } from '../../adapters/db/repositories/environment.repository.js';
import { z } from 'zod';
import { normalizeGitSourceRepo } from '../../lib/git-remote.js';
import type { Environment } from '../entities/environment.entity.js';
import type { Project } from '../entities/project.entity.js';
import type { ObservedService, ObservedState } from '../ports/observe.port.js';
import { parseHostingBindings, type ParsedHostingBindings } from '../ports/hosting.port.js';
import type { PlanAction } from '../plan/plan.types.js';
import type { EnvironmentSpec } from '../spec/spec.schema.js';
import type { ActionResult } from '../plan/converge.executor.js';
import { adapterFactory } from './adapter.factory.js';
import type { GitDeploySource } from './deploy-source.js';

export const PROVIDER_NATIVE_SOURCE_DISCONNECT_OPERATION = 'providerNativeDeploySourceDisconnect';
export const PROVIDER_NATIVE_AUTO_DEPLOY_OPERATION = 'providerNativeAutoDeploySet';

const requiredId = z.string().min(1).refine(value => value.trim() === value);
const nativeAutoDeployMetadata = z.object({
  operation: z.literal(PROVIDER_NATIVE_AUTO_DEPLOY_OPERATION),
  projectId: requiredId,
  environmentId: requiredId,
  serviceId: requiredId,
  sourceRepo: requiredId,
  sourceBranch: requiredId,
  enabled: z.boolean(),
}).strict();

interface SourcePlanOptions {
  environmentSpec: EnvironmentSpec;
  observed: ObservedState | null;
  providerDisplayName: string;
  nonNativeSourcePolicy?: 'disconnect' | 'block';
  expectedSource?: GitDeploySource;
  bindings?: ParsedHostingBindings;
  supportsEnvironmentAutoDeploy?: boolean;
  /** A reviewed pause can disable a native trigger before publishing the durable spec. */
  pauseAutoDeploy?: boolean;
}

export function desiredNativeAutoDeploy(spec: EnvironmentSpec, pause = false): boolean | undefined {
  if (spec.deploy?.strategy !== 'branch' || spec.deploy.trigger !== 'native') return undefined;
  return pause ? false : spec.deploy.autoDeploy;
}

/** Older native specs can reconnect and deploy during a settings apply unless manual releases are explicit. */
export function pausedSourceBlocker(spec: EnvironmentSpec, observed: ObservedState | null): string | undefined {
  if (spec.hosting.provider !== 'railway' || spec.deploy?.strategy !== 'branch' || spec.deploy.trigger !== 'native'
    || spec.deploy.autoDeploy !== undefined) return;
  if (observed?.services.some(service => Object.hasOwn(spec.services, service.name)
    && service.autoDeployEnabled === false && !service.source?.branch)) {
    return 'Railway reports a paused service without a trigger branch. Set deploy.autoDeploy=false with hv_spec before applying settings to keep releases paused.';
  }
}

export function isNativeAutoDeployAction(action: PlanAction): boolean {
  return action.resource.kind === 'service' && action.metadata?.operation === PROVIDER_NATIVE_AUTO_DEPLOY_OPERATION;
}

export function reviewedNativeAutoDeploy(action: PlanAction) {
  if (!isNativeAutoDeployAction(action) || action.type !== 'update' || !action.verified
    || action.id !== `service:${action.resource.name}:auto-deploy`) return undefined;
  const result = nativeAutoDeployMetadata.safeParse(action.metadata);
  if (!result.success || action.diff?.length !== 1) return undefined;
  const [{ field, from, to }] = action.diff;
  return field === 'autoDeploy' && from === String(!result.data.enabled) && to === String(result.data.enabled)
    ? result.data : undefined;
}

function boundServiceMatches(bindings: ParsedHostingBindings | undefined, name: string, id: string): boolean {
  return bindings?.services?.[name]?.serviceId === id
    && Object.values(bindings.services).filter(service => service.serviceId === id).length === 1;
}

function nativeAutoDeployTargetIssue(options: SourcePlanOptions, name: string, matches: ObservedService[], enabling: boolean): string | undefined {
  const { observed, bindings, expectedSource, environmentSpec, supportsEnvironmentAutoDeploy } = options;
  const provider = environmentSpec.hosting.provider;
  if (!supportsEnvironmentAutoDeploy) return `${provider} cannot control automatic deployment for one service environment.`;
  if (!expectedSource) return 'The desired GitHub repository and branch could not be established.';
  if (!bindings?.projectId || !bindings.environmentId || bindings.provider !== provider
    || !observed?.projectExists || observed.provider !== provider || observed.projectId !== bindings.projectId
    || observed.environmentId !== bindings.environmentId || observed.completeness?.project === 'unknown'
    || observed.completeness?.environment === 'unknown') return 'The bound provider project and environment could not be verified.';
  const identities = observed.completeness?.serviceIdentities ?? observed.completeness?.services;
  if (identities === 'unknown' || !identities && observed.partial) {
    return 'The service inventory is incomplete.';
  }
  const live = matches[0];
  if (!live || matches.length !== 1 || !live.externalId || !boundServiceMatches(bindings, name, live.externalId)
    || observed.services.filter(service => service.externalId === live.externalId).length !== 1) {
    return 'A unique live service matching the recorded provider service ID could not be verified.';
  }
  // A verified pause with no trigger branch can answer status and a no-op pause, never authorize a write.
  const pausedWithoutBranch = !enabling && provider === 'railway' && live.autoDeployEnabled === false && live.source?.branch === undefined;
  if (live.sourceState !== 'connected' || !live.source?.repo || normalizeGitSourceRepo(live.source.repo) !== normalizeGitSourceRepo(expectedSource.repo)
    || (!pausedWithoutBranch && live.source.branch !== expectedSource.branch)) {
    return `The provider must confirm the existing source ${expectedSource.repo}@${expectedSource.branch} in this environment.`;
  }
  if (typeof live.autoDeployEnabled !== 'boolean') return 'The provider did not confirm whether pushes deploy this service.';
}

function inspectNativeAutoDeploy(options: SourcePlanOptions, enabling = false) {
  const groups = options.observed ? observedServiceGroups(options.observed) : new Map<string, ObservedService[]>();
  return Object.keys(options.environmentSpec.services).map(name => {
    const matches = groups.get(name) ?? [];
    return { name, live: matches[0], issue: nativeAutoDeployTargetIssue(options, name, matches, enabling) };
  });
}

export function observedNativeAutoDeployByService(options: SourcePlanOptions): Record<string, boolean | null> {
  return Object.fromEntries(inspectNativeAutoDeploy(options).map(({ name, live, issue }) =>
    [name, issue ? null : live.autoDeployEnabled ?? null]));
}

function planNativeAutoDeploy(options: SourcePlanOptions, enabled: boolean): { actions: PlanAction[]; warnings: string[] } {
  const actions: PlanAction[] = [];
  for (const { name, live, issue } of inspectNativeAutoDeploy(options, enabled)) {
    const id = `service:${name}:auto-deploy`;
    const resource = { kind: 'service' as const, name, provider: options.environmentSpec.hosting.provider };
    if (issue) {
      actions.push({ id, resource, type: 'update', verified: false, reason: `Cannot change automatic deployment for "${name}". ${issue}`,
        metadata: { operation: PROVIDER_NATIVE_AUTO_DEPLOY_OPERATION, blockedReason: 'provider_native_auto_deploy_unverified' } });
      continue;
    }
    if (live.autoDeployEnabled === enabled) continue;
    const { repo, branch } = options.expectedSource!;
    actions.push({ id, resource, type: 'update', verified: true,
      reason: `${enabled ? 'Enable' : 'Pause'} deployment on pushes to ${repo}@${branch} for "${name}" in this environment. Keep the repository linked.`,
      diff: [{ field: 'autoDeploy', from: String(live.autoDeployEnabled), to: String(enabled) }],
      metadata: { operation: PROVIDER_NATIVE_AUTO_DEPLOY_OPERATION, projectId: options.observed!.projectId,
        environmentId: options.observed!.environmentId, serviceId: live.externalId, sourceRepo: repo, sourceBranch: branch, enabled },
    });
  }
  return { actions, warnings: [] };
}

function blockedAction(params: {
  provider: string;
  providerDisplayName: string;
  serviceName: string;
  reason: string;
  blockedReason: string;
  verified: boolean;
  metadata?: Record<string, unknown>;
}): PlanAction {
  return {
    id: `service:${params.serviceName}:deploy-source`,
    type: 'update',
    resource: {
      kind: 'service',
      name: params.serviceName,
      provider: params.provider,
    },
    verified: params.verified,
    reason: params.reason,
    metadata: {
      operation: PROVIDER_NATIVE_SOURCE_DISCONNECT_OPERATION,
      blockedReason: params.blockedReason,
      providerDisplayName: params.providerDisplayName,
      ...(params.metadata ?? {}),
    },
  };
}

function observedServiceGroups(observed: ObservedState): Map<string, ObservedService[]> {
  const groups = new Map<string, ObservedService[]>();
  for (const service of observed.services) {
    groups.set(service.name, [...(groups.get(service.name) ?? []), service]);
  }
  return groups;
}

/**
 * Reconcile the provider-native repository link independently from service
 * configuration. Manual and CI-owned environments are safe only when the
 * source is provider-confirmed disconnected; unknown observation blocks.
 */
export function planProviderNativeDeploySources(params: SourcePlanOptions): { actions: PlanAction[]; warnings: string[] } {
  const { environmentSpec, observed, providerDisplayName, nonNativeSourcePolicy } = params;
  const enabled = desiredNativeAutoDeploy(environmentSpec, params.pauseAutoDeploy);
  if (enabled !== undefined) return planNativeAutoDeploy(params, enabled);
  const deployStrategy = environmentSpec.deploy?.strategy ?? 'manual';
  const deployTrigger = deployStrategy === 'branch'
    ? environmentSpec.deploy?.trigger ?? 'ci'
    : undefined;
  const nativeOwned = deployStrategy === 'branch' && deployTrigger === 'native';
  const desiredMode = deployStrategy === 'manual' ? 'manual' : 'ci';
  const ownershipLabel = desiredMode === 'manual'
    ? 'manual deployment ownership'
    : 'CI-only deployment ownership';
  if (
    nativeOwned
    || !nonNativeSourcePolicy
    || observed === null
  ) {
    return { actions: [], warnings: [] };
  }

  const provider = environmentSpec.hosting.provider;
  const servicesKnown = observed.completeness?.services !== 'unknown';
  const providerTargetConfirmedAbsent = observed.projectExists === false
    || (
      observed.completeness?.environment === 'complete'
      && !observed.environmentId
    );
  const groups = observedServiceGroups(observed);
  const actions: PlanAction[] = [];
  const warnings: string[] = [];

  for (const serviceName of Object.keys(environmentSpec.services)) {
    const candidates = groups.get(serviceName) ?? [];
    if (candidates.length > 1) {
      actions.push(blockedAction({
        provider,
        providerDisplayName,
        serviceName,
        verified: true,
        reason: `Cannot verify ${ownershipLabel} for "${serviceName}" because multiple live ${providerDisplayName} services match it`,
        blockedReason: 'ambiguous_provider_native_deploy_source_identity',
        metadata: {
          externalIds: candidates.map((candidate) => candidate.externalId).sort(),
        },
      }));
      continue;
    }

    const live = candidates[0];
    if (!live) {
      if (!servicesKnown && !providerTargetConfirmedAbsent) {
        actions.push(blockedAction({
          provider,
          providerDisplayName,
          serviceName,
          verified: false,
          reason: `Cannot verify whether ${providerDisplayName} has a provider-native deploy source for "${serviceName}"; ${ownershipLabel} is not proven`,
          blockedReason: 'provider_native_deploy_source_observation_unknown',
        }));
      }
      continue;
    }

    const connected = live.sourceState === 'connected' || live.source !== undefined;
    if (!connected) {
      const sourceUnknown = live.sourceState !== 'disconnected';
      if (sourceUnknown) {
        actions.push(blockedAction({
          provider,
          providerDisplayName,
          serviceName,
          verified: false,
          reason: `Cannot verify whether ${providerDisplayName} has a provider-native deploy source for "${serviceName}"; ${ownershipLabel} is not proven`,
          blockedReason: 'provider_native_deploy_source_observation_unknown',
          metadata: { serviceId: live.externalId },
        }));
      }
      continue;
    }

    const sourceLabel = live.source?.repo
      ? `${live.source.repo}${live.source.branch ? `@${live.source.branch}` : ''}`
      : 'a repository';
    const risk = desiredMode === 'manual'
      ? 'provider-native pushes can deploy without explicit promotion'
      : 'provider-native pushes can bypass the managed CI deployment workflow';
    const reason = `${providerDisplayName} service "${serviceName}" is linked to ${sourceLabel}; ${risk}`;
    if (nonNativeSourcePolicy === 'block') {
      actions.push(blockedAction({
        provider,
        providerDisplayName,
        serviceName,
        verified: true,
        reason,
        blockedReason: 'provider_native_deploy_source_requires_manual_disconnect',
        metadata: {
          serviceId: live.externalId,
          ...(live.source?.repo ? { sourceRepo: live.source.repo } : {}),
          ...(live.source?.branch ? { sourceBranch: live.source.branch } : {}),
          desiredDeployMode: desiredMode,
        },
      }));
    } else {
      actions.push({
        id: `service:${serviceName}:deploy-source`,
        type: 'update',
        resource: { kind: 'service', name: serviceName, provider },
        verified: true,
        reason: desiredMode === 'manual'
          ? `${reason}; disconnect it so deploys require explicit promotion`
          : `${reason}; disconnect it so managed CI is the only push-to-deploy path`,
        diff: [{
          field: 'deploySource',
          from: sourceLabel,
          to: 'disconnected',
        }],
        metadata: {
          operation: PROVIDER_NATIVE_SOURCE_DISCONNECT_OPERATION,
          serviceId: live.externalId,
          ...(live.source?.repo ? { sourceRepo: live.source.repo } : {}),
          ...(live.source?.branch ? { sourceBranch: live.source.branch } : {}),
          desiredDeployMode: desiredMode,
        },
      });
    }
  }

  if (actions.length > 0) {
    warnings.push(
      `${providerDisplayName} provider-native deploy-source reconciliation is required before this environment has ${ownershipLabel}.`
    );
  }
  return { actions, warnings };
}

export function isProviderNativeDeploySourceAction(action: PlanAction): boolean {
  return isNativeAutoDeployAction(action)
    || (action.resource.kind === 'service' && action.metadata?.operation === PROVIDER_NATIVE_SOURCE_DISCONNECT_OPERATION);
}

/** Compare the saved authority with the current desired source and durable provider binding. */
export function currentNativeAutoDeployTarget(action: PlanAction, environment: Environment, spec: EnvironmentSpec,
  expectedSource: GitDeploySource | undefined, pause: boolean) {
  const target = reviewedNativeAutoDeploy(action);
  const bindings = parseHostingBindings(environment);
  if (!target || target.enabled !== desiredNativeAutoDeploy(spec, pause) || !Object.hasOwn(spec.services, action.resource.name)
    || bindings.provider !== action.resource.provider || spec.hosting.provider !== action.resource.provider
    || target.projectId !== bindings.projectId || target.environmentId !== bindings.environmentId
    || !boundServiceMatches(bindings, action.resource.name, target.serviceId)
    || !expectedSource || target.sourceRepo !== expectedSource.repo || target.sourceBranch !== expectedSource.branch) return undefined;
  return target;
}

export async function applyNativeAutoDeploy(params: { project: Project; environment: Environment; environmentSpec: EnvironmentSpec;
  expectedSource?: GitDeploySource; action: PlanAction; pause: boolean }): Promise<ActionResult> {
  const { project, environment, environmentSpec, expectedSource, action, pause } = params;
  const target = currentNativeAutoDeployTarget(action, environment, environmentSpec, expectedSource, pause);
  if (!target) return { success: false, status: 'blocked', message: 'The reviewed automatic deployment target changed. Run hv_plan again.' };
  const hosting = await adapterFactory.getHostingAdapterByName(action.resource.provider, project);
  if (!hosting.success || hosting.adapter?.name !== action.resource.provider || !hosting.adapter.setServiceAutoDeploy) {
    return { success: false, status: 'blocked', message: `The ${action.resource.provider} connection cannot change this environment's automatic deployment setting.` };
  }
  return hosting.adapter.setServiceAutoDeploy({ projectId: target.projectId, environmentId: target.environmentId,
    serviceId: target.serviceId, repo: target.sourceRepo, branch: target.sourceBranch, enabled: target.enabled });
}

function stringMetadata(action: PlanAction, key: string): string | undefined {
  const value = action.metadata?.[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export async function applyProviderNativeDeploySourceAction(params: {
  project: Project;
  environment: Environment;
  action: PlanAction;
}): Promise<ActionResult> {
  const { project, environment, action } = params;
  const serviceId = stringMetadata(action, 'serviceId');
  if (!serviceId) {
    return {
      success: false,
      status: 'blocked',
      message: `Cannot disconnect the provider-native deploy source for ${action.resource.name}`,
      error: 'The reviewed plan action does not contain a durable provider service id.',
    };
  }

  const hosting = await adapterFactory.getHostingAdapterByName(action.resource.provider, project);
  if (!hosting.success || !hosting.adapter) {
    return {
      success: false,
      status: 'blocked',
      message: `Cannot disconnect the provider-native deploy source for ${action.resource.name}`,
      error: hosting.error ?? `No ${action.resource.provider} hosting adapter is available.`,
    };
  }
  if (hosting.adapter.name !== action.resource.provider) {
    return {
      success: false,
      status: 'blocked',
      message: `Cannot disconnect the provider-native deploy source for ${action.resource.name}`,
      error: `The reviewed action targets ${action.resource.provider}, but the resolved hosting adapter is ${hosting.adapter.name}.`,
    };
  }
  if (typeof hosting.adapter.disconnectDeploySource !== 'function') {
    return {
      success: false,
      status: 'blocked',
      message: `Cannot disconnect the provider-native deploy source for ${action.resource.name}`,
      error: `${action.resource.provider} does not expose deploy-source disconnection through its adapter.`,
    };
  }

  const targetBindings = parseHostingBindings(environment);
  const receipt = await hosting.adapter.disconnectDeploySource({
    serviceId, projectId: targetBindings.projectId, environmentId: targetBindings.environmentId,
  });
  if (!receipt.success) {
    return {
      success: false,
      message: receipt.message,
      error: receipt.error ?? 'The provider did not confirm deploy-source disconnection.',
      ...(receipt.data ? { data: receipt.data } : {}),
    };
  }

  const bindings = parseHostingBindings(environment);
  const currentService = bindings.services?.[action.resource.name];
  if (currentService?.serviceId === serviceId && currentService.source) {
    const { source: _removedSource, ...serviceWithoutSource } = currentService;
    new EnvironmentRepository().updatePlatformBindings(environment.id, {
      services: {
        ...(bindings.services ?? {}),
        [action.resource.name]: serviceWithoutSource,
      },
    });
  }

  return {
    success: true,
    message: `Disconnected ${action.resource.provider} provider-native deploy source for ${action.resource.name}`,
    data: {
      ...(receipt.data ?? {}),
      serviceId,
    },
  };
}
