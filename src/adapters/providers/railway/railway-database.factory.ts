import type { Project } from '../../../domain/entities/project.entity.js';
import type { Environment } from '../../../domain/entities/environment.entity.js';
import type { Component, ComponentType } from '../../../domain/entities/component.entity.js';
import type {
  HostingServiceDeleteScope,
  HostingServiceDeleteOptions,
  IProviderAdapter,
  TemporaryDatabaseAccess,
} from '../../../domain/ports/provider.port.js';
import type { DatabaseRuntimeReferenceBindingObservation, IDatabaseAdapter, ProvisionResult, ProvisionableType } from '../../../domain/ports/database.port.js';
import type { ObservedDatabase, ObservedState } from '../../../domain/ports/observe.port.js';
import type { DatabaseBackupTarget, DailyBackupReview, IDailyBackupPolicy } from '../../../domain/ports/daily-backup.port.js';
import type { RailwayDailyBackupTarget } from './railway-daily-backup.js';
import { createPostgresCredentialLifecycle } from '../database/database-credential.js';
import { recoveryIdentityStringSchema } from '../../../domain/services/recovery-source.js';
import { isRailwayPostgresImage, railwayDatabaseReferences, selectRailwayDatabaseDirectUrlVariable } from './railway-postgres-template.js';
import { bindingIdentityFingerprint, providerIdentityScopeMatches } from '../../../domain/services/binding-identity.js';
import { isExternallyUsableDatabaseUrl } from '../../../domain/services/database-ops.service.js';
import type { EnvironmentRepository } from '../../db/repositories/environment.repository.js';
import type { IDatabaseCheckpointAdapter, DatabaseCheckpointIdentity, DatabaseCheckpointSource,
  DatabaseCheckpointBinding, DatabaseCheckpointObservation } from '../../../domain/ports/database-checkpoint.port.js';
import type {
  RailwayDatabasePersistenceObservation,
  RailwayServiceInstanceInspection,
  RailwayAdapter,
  RailwayVolumeTarget,
} from './railway.adapter.js';

interface RailwayHostingOps {
  railwayDatabaseProvisionRecovery?: import('../../../domain/ports/database-provision-recovery.port.js').IDatabaseProvisionRecovery;
  railwayDatabaseInitialization?: import('./railway-database-initialization.js').RailwayDatabaseInitialization;
  railwayDatabaseRotationConfiguration?: import('../../../domain/ports/database-credential.port.js').DatabaseCredentialRuntimeConfiguration;
  synchronizeDatabasePasswordIssuer?: (target: { projectId: string; environmentId: string; serviceId: string }, password: string) => Promise<void>;
  railwayCredentialAliases?: import('../../../domain/ports/database-credential-aliases.port.js').IDatabaseCredentialAliases;
  railwayDailyBackups?: IDailyBackupPolicy<RailwayDailyBackupTarget>;
  observeDatabaseCheckpointSource?: (target: { projectId: string; environmentId: string; serviceId: string }) => Promise<DatabaseCheckpointSource>;
  createDatabaseCheckpoint?: (source: DatabaseCheckpointIdentity, label: string) => Promise<{ workflowId: string | null }>;
  observeDatabaseCheckpointRequest?: (binding: DatabaseCheckpointBinding) => Promise<DatabaseCheckpointObservation>;
  ensureProject: (projectName: string, environment: Environment) => Promise<{
    success: boolean;
    data?: Record<string, unknown>;
    message: string;
    error?: string;
  }>;
  ensureComponent: (type: ComponentType, environment: Environment) => Promise<{
    component: Component;
    receipt: { success: boolean; message: string; error?: string; data?: Record<string, unknown> };
  }>;
  listPlugins: (projectId: string) => Promise<Array<{ id: string; name: string; type: string }>>;
  inspectServiceInstance?: (
    serviceId: string,
    environmentId: string
  ) => Promise<RailwayServiceInstanceInspection>;
  observe?: (environment: Environment) => Promise<ObservedState>;
  getServiceVariables?: (projectId: string, serviceId: string, environmentId: string) => Promise<Record<string, string>>;
  getTcpProxy?: (environmentId: string, serviceId: string, applicationPort: number) => Promise<{ domain: string; proxyPort: number } | null>;
  observeDatabasePersistence?: (
    target: Pick<RailwayVolumeTarget, 'projectId' | 'environmentId' | 'serviceId'>,
    options?: { image?: string | null; variables?: Record<string, string> | null; expectedVolumeId?: string }
  ) => Promise<RailwayDatabasePersistenceObservation>;
  deleteProject?: (projectId: string) => Promise<{ success: boolean; error?: string }>;
  deleteService?: (serviceId: string, target: HostingServiceDeleteScope, options: HostingServiceDeleteOptions) => Promise<{ success: boolean; error?: string; alreadyAbsent?: boolean }>;
  datastoreVolumeCleanup?: RailwayAdapter['datastoreVolumeCleanup'];
  observeDatastoreVolumeAfterServiceDeletion?: RailwayAdapter['observeDatastoreVolumeAfterServiceDeletion'];
  releaseTemporaryDatabaseAccess?: (
    environment: Environment,
    component: Component,
    access: TemporaryDatabaseAccess
  ) => Promise<void>;
}

/**
 * Railway's database templates produce services and persistent volumes inside
 * a hosting project. This factory wraps a connected Railway hosting
 * adapter in the IDatabaseAdapter port, including auth-recovery retry and
 * cleanup of projects it created itself.
 */
export function createRailwayDatabaseAdapter(params: {
  hostingAdapter: IProviderAdapter;
  envRepo: Pick<EnvironmentRepository, 'findById'>;
  project?: Project;
}): IDatabaseAdapter & IDatabaseCheckpointAdapter {
  const { hostingAdapter, envRepo, project } = params;
  const railway = hostingAdapter as unknown as RailwayHostingOps;

  const makePluginVarRefs = (pluginName: string, type: ProvisionableType, directUrlVariable?: unknown): Record<string, string> => {
    if (type === 'postgres') {
      return railwayDatabaseReferences(pluginName, directUrlVariable);
    }
    // Railway plugin provisioning currently supports postgres in DB flows.
    return {};
  };

  const componentProjectId = (component?: Component | null): string | undefined => {
    const providerScope = component?.bindings.providerScope;
    if (providerScope && typeof providerScope === 'object' && !Array.isArray(providerScope)) {
      const projectId = (providerScope as Record<string, unknown>).projectId;
      if (typeof projectId === 'string' && projectId.length > 0) return projectId;
    }
    const legacyProjectId = component?.bindings.projectId;
    return typeof legacyProjectId === 'string' && legacyProjectId.length > 0
      ? legacyProjectId
      : undefined;
  };

  const componentEnvironmentId = (component?: Component | null): string | undefined => {
    const providerScope = component?.bindings.providerScope;
    if (!providerScope || typeof providerScope !== 'object' || Array.isArray(providerScope)) {
      return undefined;
    }
    const environmentId = (providerScope as Record<string, unknown>).environmentId;
    return typeof environmentId === 'string' && environmentId.length > 0
      ? environmentId
      : undefined;
  };

  const environmentProjectId = (environment: Environment): string | undefined => {
    const projectId = (environment.platformBindings as Record<string, unknown>).projectId;
    return typeof projectId === 'string' && projectId.length > 0 ? projectId : undefined;
  };

  const resolveVolumeTarget = (
    component: Component,
    environment: Environment | undefined,
    scopedProjectId: string,
    volumeId: string | undefined
  ): { target?: RailwayVolumeTarget; error?: string } => {
    const bindings = component.bindings as Record<string, unknown>;
    const rawTarget = bindings.volumeTarget;
    const expectedMountPath = '/var/lib/postgresql/data';
    if (rawTarget !== undefined) {
      if (!rawTarget || typeof rawTarget !== 'object' || Array.isArray(rawTarget)) {
        return { error: 'The Railway database volume target marker is malformed.' };
      }
      const record = rawTarget as Record<string, unknown>;
      if (typeof record.projectId !== 'string' || record.projectId.trim().length === 0
        || typeof record.environmentId !== 'string' || record.environmentId.trim().length === 0
        || typeof record.serviceId !== 'string' || record.serviceId.trim().length === 0
        || typeof record.mountPath !== 'string' || !record.mountPath.startsWith('/')
        || /[\u0000-\u001f\u007f]/.test(record.mountPath) || record.mountPath.includes('${')
        || record.mountPath.split('/').some(segment => segment === '.' || segment === '..')) {
        return { error: 'The Railway database volume target marker is incomplete.' };
      }
      const target: RailwayVolumeTarget = {
        projectId: record.projectId,
        environmentId: record.environmentId,
        serviceId: record.serviceId,
        mountPath: record.mountPath,
      };
      const boundEnvironmentId = environment
        ? (environment.platformBindings as Record<string, unknown>).environmentId
        : undefined;
      if (target.projectId !== scopedProjectId
        || target.serviceId !== component.externalId
        || (componentEnvironmentId(component) !== undefined && target.environmentId !== componentEnvironmentId(component))
        || (typeof boundEnvironmentId === 'string' && target.environmentId !== boundEnvironmentId)) {
        return {
          error: 'The Railway database volume target marker does not match the durable project, environment, service, and mount identities.',
        };
      }
      return { target };
    }

    if (bindings.retainedCleanup === true) {
      const scopedEnvironmentId = componentEnvironmentId(component);
      if (!component.externalId || !scopedEnvironmentId) {
        return {
          error: 'The retained Railway database identity is missing its exact matching environment scope, so attached-volume observation is unsafe.',
        };
      }
      return {
        target: {
          projectId: scopedProjectId,
          environmentId: scopedEnvironmentId,
          serviceId: component.externalId,
          mountPath: expectedMountPath,
        },
      };
    }

    if (!volumeId) return {};
    const environmentId = environment
      ? (environment.platformBindings as Record<string, unknown>).environmentId
      : undefined;
    const scopedEnvironmentId = componentEnvironmentId(component);
    if (typeof environmentId !== 'string' || environmentId.trim().length === 0
      || (scopedEnvironmentId !== undefined && scopedEnvironmentId !== environmentId)
      || !component.externalId) {
      return {
        error: 'The legacy Railway database volume binding cannot be scoped to an exact environment and service; re-import or repair the volume target before deletion.',
      };
    }
    return {
      target: {
        projectId: scopedProjectId,
        environmentId,
        serviceId: component.externalId,
        mountPath: expectedMountPath,
      },
    };
  };

  const assertCurrentProjectScope = (
    environment: Environment,
    component: Component
  ): string => {
    const scopedProjectId = componentProjectId(component);
    const currentProjectId = environmentProjectId(environment);
    if (!scopedProjectId || !currentProjectId || scopedProjectId !== currentProjectId) {
      throw new Error(
        `Railway database binding ${component.externalId ?? component.id} has a missing or mismatched durable project scope; `
        + 're-import or re-plan the database against the current environment binding.'
      );
    }
    return currentProjectId;
  };

  const resolveRetainedDatabaseIdentity = async (
    component: Component
  ): Promise<{
    kind: 'service' | 'legacy-plugin';
    database: ObservedDatabase;
  } | null> => {
    const retainedProjectId = componentProjectId(component);
    const retainedEnvironmentId = componentEnvironmentId(component);
    const resourceKind = component.bindings.resourceKind;
    if (!component.externalId || !retainedProjectId || !retainedEnvironmentId) {
      throw new Error(
        'Railway retained database observation requires an exact database id and durable project and environment scope. '
        + 'Re-import or reconcile the Railway binding before retrying cleanup.'
      );
    }
    if (resourceKind !== 'service') {
      throw new Error(
        resourceKind === 'plugin' || resourceKind === 'legacy-plugin'
          ? 'Legacy Railway plugin databases do not have a verified teardown contract. Re-import a service-backed PostgreSQL instance before retrying cleanup.'
          : 'The retained Railway database binding does not prove this id is a service-backed datastore. Re-import the exact database before retrying cleanup.'
      );
    }
    if (typeof railway.inspectServiceInstance !== 'function') {
      throw new Error('Railway hosting adapter does not expose exact retained database instance observation.');
    }
    const instance = await railway.inspectServiceInstance(
      component.externalId,
      retainedEnvironmentId
    );
    if (instance.state === 'unknown') {
      throw new Error(
        `Railway retained database instance observation is unknown: ${instance.error}`
      );
    }
    if (instance.state === 'present') {
      const image = instance.sourceImage?.trim().toLowerCase();
      if (!isRailwayPostgresImage(image)) {
        throw new Error(
          `Railway service ${component.externalId} in environment ${retainedEnvironmentId} is not provider-verified as a PostgreSQL database image.`
        );
      }
      return {
        kind: 'service',
        database: {
          provider: 'railway',
          engine: 'postgres',
          externalId: component.externalId,
          providerScope: {
            projectId: retainedProjectId,
            environmentId: retainedEnvironmentId,
          },
          name: component.externalId,
          status: 'unknown',
        },
      };
    }
    return null;
  };

  const observeRailwayDatabase = async (
    environment: Environment,
    component?: Component | null,
    options?: { resourceName?: string }
  ): Promise<ObservedDatabase | null> => {
    const retainedCleanup = component?.bindings.retainedCleanup === true;
    if (retainedCleanup) {
      if (!component) throw new Error('Railway retained database observation requires a component identity.');
      return (await resolveRetainedDatabaseIdentity(component))?.database ?? null;
    }
    const currentProjectId = component
      ? assertCurrentProjectScope(environment, component)
      : environmentProjectId(environment);
    if (typeof railway.observe !== 'function') {
      throw new Error('Railway hosting adapter does not expose database observation.');
    }
    const observed = await railway.observe(environment);
    if (observed.completeness?.databases !== 'complete') {
      throw new Error(
        `Railway database observation is unknown: ${observed.warnings.join('; ') || 'provider returned incomplete state'}`
      );
    }
    const postgres = observed.databases.filter((database) => database.engine === 'postgres');
    if (component?.externalId) {
      const matches = postgres.filter((database) => database.externalId === component.externalId);
      if (matches.length > 1) {
        throw new Error(`Multiple Railway PostgreSQL databases match durable id ${component.externalId}`);
      }
      const match = matches[0];
      if (match && match.providerScope?.projectId !== currentProjectId) {
        throw new Error(
          `Railway database ${component.externalId} was observed outside the current environment project scope.`
        );
      }
      if (
        observed.completeness?.services !== 'complete'
        || !currentProjectId
        || observed.projectId !== currentProjectId
      ) {
        throw new Error(
          `Railway database service ${component.externalId} was not completely observed in its durable project scope.`
        );
      }
      const serviceMatches = observed.services.filter((service) =>
        service.externalId === component.externalId
      );
      if (serviceMatches.length > 1 || (match && serviceMatches.length > 0)) {
        throw new Error(`Multiple Railway services match durable database id ${component.externalId}`);
      }
      const currentEnvironmentId = environment.platformBindings.environmentId;
      const boundEnvironmentId = componentEnvironmentId(component);
      if (typeof currentEnvironmentId !== 'string' || !currentEnvironmentId.trim()
        || observed.completeness?.environment !== 'complete'
        || observed.environmentId !== currentEnvironmentId
        || (match && match.providerScope?.environmentId !== currentEnvironmentId)
        || (boundEnvironmentId !== undefined && boundEnvironmentId !== currentEnvironmentId)) {
        throw new Error(
          `Railway database service ${component.externalId} was not completely observed in its exact environment scope.`
        );
      }
      const service = serviceMatches[0];
      if (!service && !match) return null;
      if (typeof railway.inspectServiceInstance !== 'function') {
        throw new Error('Railway hosting adapter does not expose exact database instance observation.');
      }
      // Aggregate image classification and custom-image fallback must prove the
      // same exact live instance before preserving scope for a bound database.
      const instance = await railway.inspectServiceInstance(component.externalId, observed.environmentId);
      if (instance.state !== 'present') {
        throw new Error(
          `Railway database service ${component.externalId} could not be verified in its exact environment scope.`
        );
      }
      const expectedVolumeId = component.bindings.volumeId === undefined ? undefined
        : recoveryIdentityStringSchema.parse(component.bindings.volumeId);
      const persistence = typeof railway.observeDatabasePersistence === 'function'
        ? (await railway.observeDatabasePersistence({ projectId: observed.projectId,
          environmentId: instance.environmentId, serviceId: component.externalId }, { image: instance.sourceImage, expectedVolumeId })).persistence
        : { state: 'unknown' as const, reason: 'Railway database persistence observation is unavailable.' };
      if (match) return { ...match, persistence };
      return {
        provider: 'railway',
        engine: 'postgres',
        externalId: component.externalId,
        providerScope: { projectId: observed.projectId, environmentId: instance.environmentId },
        name: service!.name,
        persistence,
        status: service!.status === 'running'
          ? 'running'
          : service!.status === 'failed'
            ? 'error'
            : service!.status === 'empty'
              ? 'stopped'
              : 'unknown',
      };
    }
    const expectedName = options?.resourceName?.trim().toLowerCase();
    const named = expectedName
      ? postgres.filter((database) => database.name?.trim().toLowerCase() === expectedName)
      : postgres;
    const candidates = named.length > 0 ? named : postgres;
    if (candidates.length > 1) {
      throw new Error(
        `Multiple Railway PostgreSQL databases are visible: ${candidates.map((database) => database.externalId).join(', ')}`
      );
    }
    return candidates[0] ?? null;
  };

  const dailyBackupTarget = ({ environment, component }: DatabaseBackupTarget): RailwayDailyBackupTarget => {
    const current = envRepo.findById(environment.id) ?? environment;
    const projectId = assertCurrentProjectScope(current, component);
    const environmentId = current.platformBindings.environmentId;
    const boundEnvironmentId = componentEnvironmentId(component);
    if (component.bindings.provider !== 'railway' || component.type !== 'postgres'
      || component.bindings.resourceKind !== 'service' || component.bindings.retainedCleanup === true
      || component.environmentId !== current.id || !component.externalId
      || typeof environmentId !== 'string' || !environmentId.trim()
      || (boundEnvironmentId !== undefined && boundEnvironmentId !== environmentId)) {
      throw new Error('Railway daily backups require the currently bound PostgreSQL service in the exact environment.');
    }
    [projectId, environmentId, component.externalId].forEach(value => recoveryIdentityStringSchema.parse(value));
    const volumeId = component.bindings.volumeId === undefined ? undefined
      : recoveryIdentityStringSchema.parse(component.bindings.volumeId);
    const resolved = resolveVolumeTarget(component, current, projectId, volumeId);
    if (resolved.error) throw new Error('Railway database volume binding is not valid for daily backups.');
    return { target: resolved.target ?? { projectId, environmentId, serviceId: component.externalId,
      mountPath: '/var/lib/postgresql/data' }, ...(volumeId ? { externalId: volumeId } : {}) };
  };

  const observeRuntimeReferenceBinding = async (
    environment: Environment, component: Component
  ): Promise<DatabaseRuntimeReferenceBindingObservation> => {
    const unknown = { state: 'unknown' as const,
      reason: 'The exact database runtime URL variable selection could not be verified.' };
    try {
      const current = envRepo.findById(environment.id) ?? environment;
      const target = dailyBackupTarget({ environment: current, component }).target;
      if (!railway.getServiceVariables || !railway.observeDatabasePersistence) return unknown;
      const evidence = await railway.observeDatabasePersistence(target,
        { expectedVolumeId: typeof component.bindings.volumeId === 'string' ? component.bindings.volumeId : undefined });
      if (evidence.persistence.state !== 'configured' || typeof component.bindings.pluginName !== 'string'
        || component.bindings.pluginName !== evidence.serviceName) return unknown;
      const variables = await railway.getServiceVariables(target.projectId, target.serviceId, target.environmentId);
      const explicit = Object.hasOwn(component.bindings, 'directUrlVariable');
      // Preserve the issuer previously projected by legacy bindings whenever
      // that key exists. A present but unusable key never permits rerouting.
      const selected = explicit ? component.bindings.directUrlVariable
        : Object.hasOwn(variables, 'DATABASE_PRIVATE_URL') ? 'DATABASE_PRIVATE_URL'
          : selectRailwayDatabaseDirectUrlVariable(variables);
      if (!variables.DATABASE_URL?.trim() || typeof selected !== 'string'
        || !['DATABASE_URL', 'DATABASE_PRIVATE_URL', 'DIRECT_URL'].includes(selected)
        || !variables[selected]?.trim()) return unknown;
      railwayDatabaseReferences(component.bindings.pluginName, selected);
      return { state: 'known', directUrlVariable: selected,
        evidenceFingerprint: bindingIdentityFingerprint({ projectId: target.projectId,
          environmentId: target.environmentId, serviceId: target.serviceId,
          serviceName: evidence.serviceName,
          selectedVariable: selected, keys: ['DATABASE_URL', 'DATABASE_PRIVATE_URL', 'DIRECT_URL']
            .filter(key => Object.hasOwn(variables, key)) }) };
    } catch { return unknown; }
  };

  const initializationTarget = (environment: Environment, component: Component) => {
    const current = envRepo.findById(environment.id) ?? environment;
    const projectId = current.platformBindings.projectId, environmentId = current.platformBindings.environmentId;
    const explicitScope = component.bindings.providerScope;
    if (component.type !== 'postgres' || component.environmentId !== current.id || component.bindings.provider !== 'railway'
      || component.bindings.resourceKind !== 'service' || component.bindings.retainedCleanup
      || component.bindings.provisioningIncomplete || !recoveryIdentityStringSchema.safeParse(component.externalId).success
      || !recoveryIdentityStringSchema.safeParse(projectId).success || !recoveryIdentityStringSchema.safeParse(environmentId).success
      || Object.hasOwn(component.bindings, 'providerScope') && (!explicitScope || typeof explicitScope !== 'object' || Array.isArray(explicitScope))
      || !providerIdentityScopeMatches({ componentBindings: component.bindings, environmentBindings: current.platformBindings,
        provider: 'railway', liveScope: { projectId: projectId as string, environmentId: environmentId as string } })
      || ['projectId', 'environmentId'].some(key => Object.hasOwn(component.bindings, key)
        && component.bindings[key] !== current.platformBindings[key])
      || !recoveryIdentityStringSchema.safeParse(component.bindings.pluginName).success
      || ['volumeId', 'volumeTarget', 'unresolvedMutation', 'volumeCreateAttempted'].some(key => Object.hasOwn(component.bindings, key))) {
      throw new Error('Database initialization requires a complete existing service binding without retained storage operations.');
    }
    return { projectId: projectId as string, environmentId: environmentId as string, serviceId: component.externalId!,
      serviceName: component.bindings.pluginName as string };
  };

  const databaseAdapter: IDatabaseAdapter & IDatabaseCheckpointAdapter = {
    name: 'railway',
    ...(railway.railwayDatabaseProvisionRecovery ? { provisionRecovery: railway.railwayDatabaseProvisionRecovery } : {}),
    ...(railway.railwayDatabaseInitialization ? { freshInitialization: {
      inspect: async (input: Parameters<NonNullable<IDatabaseAdapter['freshInitialization']>['inspect']>[0]) => {
        try { return await railway.railwayDatabaseInitialization!.inspect(initializationTarget(input.environment, input.component)); }
        catch { return { state: 'unknown' as const, reason: 'Fresh initialization requires the exact bound database service and environment.' }; }
      },
      apply: async (input: Parameters<NonNullable<IDatabaseAdapter['freshInitialization']>['apply']>[0]) => {
        try { return await railway.railwayDatabaseInitialization!.apply(initializationTarget(input.environment, input.component), input); }
        catch { return { state: 'unknown' as const, progress: input.progress,
          reason: 'Fresh initialization requires the exact bound database service and environment.' }; }
      },
    } } : {}),
    get credentialLifecycle() {
      return { ...createPostgresCredentialLifecycle(() => databaseAdapter, {
        passwordEncoding: 'scram-sha-256',
        rotate: async (_component, _target, password) => {
          // Existing native aliases interpolate this issuer into URL password
          // positions. Refuse characters that would alter URL structure before
          // changing SQL authentication. Hypervibe's generator is base64url.
          if (!password || !/^[A-Za-z0-9._~-]+$/.test(password)) return { state: 'blocked' };
          return undefined;
        },
        validateInspection: async (environment, component) => {
          if (!railway.railwayCredentialAliases) throw new Error('Database password issuer alias inspection is unavailable.');
          const aliases = await railway.railwayCredentialAliases.inspect({ environment, component });
          if (aliases.changeNames.length) throw new Error('Database password aliases must follow their issuer before rotation. Run hv_plan scope="database-credential-aliases", review hv_apply, then resume the credential rotation plan.');
        },
        connectionUrl: async (environment, component) => {
          const target = dailyBackupTarget({ environment, component }).target;
          if (!railway.getServiceVariables) throw new Error('Database credential inspection is unavailable.');
          const variables = await railway.getServiceVariables(target.projectId, target.serviceId, target.environmentId);
          const key = typeof component.bindings.directUrlVariable === 'string' ? component.bindings.directUrlVariable
            : selectRailwayDatabaseDirectUrlVariable(variables);
          return (key ? variables[key] : undefined) ?? variables.DATABASE_URL ?? null;
        },
        synchronizeIssuer: async (environment, component, password) => {
          if (!railway.synchronizeDatabasePasswordIssuer) throw new Error('Database password issuer synchronization is unavailable.');
          const target = dailyBackupTarget({ environment, component }).target;
          await railway.synchronizeDatabasePasswordIssuer(target, password);
        },
        inspectIssuer: async (environment, component, password) => {
          if (!railway.getServiceVariables) return 'unknown';
          const target = dailyBackupTarget({ environment, component }).target;
          const variables = await railway.getServiceVariables(target.projectId, target.serviceId, target.environmentId);
          return variables.POSTGRES_PASSWORD === password ? 'match' : variables.POSTGRES_PASSWORD ? 'different' : 'unknown';
        },
      }), ...(railway.railwayDatabaseRotationConfiguration ? { runtimeConfiguration: railway.railwayDatabaseRotationConfiguration } : {}) };
    },
    ...(railway.getServiceVariables ? { observeRuntimeReferenceBinding } : {}),
    ...(railway.railwayCredentialAliases ? { credentialAliases: railway.railwayCredentialAliases } : {}),
    ...(railway.railwayDailyBackups ? { dailyBackups: {
      observe: async (input: DatabaseBackupTarget) => {
        try { return await railway.railwayDailyBackups!.observe(dailyBackupTarget(input)); }
        catch { return { state: 'unknown' as const, reason: 'Railway daily backups require a verified bound database and volume scope.' }; }
      },
      configureDaily: async (input: DatabaseBackupTarget, reviewed: DailyBackupReview) => {
        try { return await railway.railwayDailyBackups!.configureDaily(dailyBackupTarget(input), reviewed); }
        catch { return { success: false, message: 'Railway daily backups require a verified bound database and volume scope.',
          data: { mutationAttempted: false, applied: 0, skipped: 0 } }; }
      },
    } } : {}),
    async observeCheckpointSource(environment, component) {
      const current = envRepo.findById(environment.id) ?? environment;
      const projectId = assertCurrentProjectScope(current, component);
      const environmentId = current.platformBindings.environmentId;
      const boundEnvironmentId = componentEnvironmentId(component);
      if (component.bindings.provider !== 'railway' || component.type !== 'postgres'
        || component.bindings.resourceKind !== 'service' || component.bindings.retainedCleanup === true
        || component.environmentId !== current.id || !component.externalId
        || typeof environmentId !== 'string' || !environmentId.trim()
        || (boundEnvironmentId !== undefined && boundEnvironmentId !== environmentId)
        || typeof railway.observeDatabaseCheckpointSource !== 'function') {
        throw new Error('Railway checkpoint requires a currently bound PostgreSQL service in the exact environment.');
      }
      return railway.observeDatabaseCheckpointSource({ projectId, environmentId, serviceId: component.externalId });
    },
    async createCheckpoint(source, label) {
      if (typeof railway.createDatabaseCheckpoint !== 'function') throw new Error('Railway checkpoint creation is unsupported.');
      const response = await railway.createDatabaseCheckpoint(source, label);
      return response.workflowId ? { acknowledged: true, operationId: response.workflowId } : { acknowledged: false };
    },
    async observeCheckpointRequest(environment, component, binding) {
      const current = envRepo.findById(environment.id) ?? environment;
      const projectId = assertCurrentProjectScope(current, component);
      if (component.bindings.provider !== 'railway' || component.type !== 'postgres'
        || component.bindings.resourceKind !== 'service' || component.bindings.retainedCleanup === true
        || component.environmentId !== current.id
        || (componentEnvironmentId(component) !== undefined && componentEnvironmentId(component) !== current.platformBindings.environmentId)
        || binding.source.provider !== 'railway' || binding.source.primaryExternalId !== component.externalId
        || binding.source.providerScope.projectId !== projectId
        || binding.source.providerScope.environmentId !== current.platformBindings.environmentId
        || typeof railway.observeDatabaseCheckpointRequest !== 'function') {
        throw new Error('Railway checkpoint request no longer belongs to the bound database scope.');
      }
      return railway.observeDatabaseCheckpointRequest(binding);
    },
    capabilities: {
      supportedDatabases: ['postgres'],
      supportsPooling: false,
      supportsReadReplicas: false,
      supportsPointInTimeRecovery: false,
      serverlessOptimized: false,
      supportsTemporaryDatabaseAccess: false,
      databaseAccessHint: 'Railway public TCP proxy creation is disabled. For operator-managed private access, use a current Railway CLI with railway connect <database-service-name> --project <project-id> --environment <environment-id> --ssh in your own terminal. Verify the service name and existing CLI/SSH access first; Hypervibe does not open the tunnel or register keys. Keep credentials private and use a verified loopback database connection for Hypervibe operations.',
    },
    async connect() {
      // Already connected via factory; no-op for compatibility.
    },
    async verify() {
      if (typeof hostingAdapter.verify === 'function') {
        return hostingAdapter.verify();
      }
      return { success: true };
    },
    async provision(type, environment, options): Promise<ProvisionResult> {
      if (type !== 'postgres') {
        return {
          component: {
            id: '',
            environmentId: environment.id,
            type,
            bindings: {},
            externalId: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
          receipt: {
            success: false,
            message: `Railway database adapter supports only postgres (requested: ${type})`,
          },
        };
      }

      // Project creation is a separate reviewed plan action. A database action
      // may only provision inside the exact Railway project already bound to
      // this environment.
      const projectName = project?.name ?? `project-${environment.projectId}`;
      const refreshedEnvironment = envRepo.findById(environment.id) ?? environment;
      const projectId = environmentProjectId(refreshedEnvironment);
      const environmentId = (refreshedEnvironment.platformBindings as Record<string, unknown>)
        .environmentId;
      if (!projectId || typeof environmentId !== 'string' || !environmentId.trim()) {
        return {
          component: {
            id: '',
            environmentId: environment.id,
            type,
            bindings: {},
            externalId: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
          receipt: {
            success: false,
            message: 'Railway project or environment binding is missing',
            error: 'Apply the reviewed project and environment actions first, then re-run hv_plan. Database provisioning will not create or rebind hosting scope implicitly.',
            data: {
              phase: 'requireProjectBinding',
              provider: 'railway',
              requestedProjectName: projectName,
            },
          },
        };
      }

      let existingDatabase;
      try {
        existingDatabase = await observeRailwayDatabase(refreshedEnvironment, null, options);
      } catch (error) {
        return {
          component: {
            id: '',
            environmentId: environment.id,
            type,
            bindings: {},
            externalId: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
          receipt: {
            success: false,
            message: 'Failed to observe Railway databases before provisioning',
            error: error instanceof Error ? error.message : String(error),
          },
        };
      }
      if (existingDatabase) {
        return {
          component: {
            id: '',
            environmentId: environment.id,
            type,
            bindings: {},
            externalId: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
          receipt: {
            success: false,
            message: `Railway PostgreSQL database ${existingDatabase.externalId} already exists`,
            error: 'Hypervibe will not silently adopt or replace it; use hv_import for that exact provider identity.',
          },
        };
      }
      const componentResult = await railway.ensureComponent(type, refreshedEnvironment);

      if (!componentResult.receipt.success) {
        componentResult.receipt.data = {
          ...(componentResult.receipt.data ?? {}),
          phase: 'ensureComponent',
          provider: 'railway',
          providerProjectId: projectId,
          requestedProjectName: projectName,
          ensureProjectCreated: false,
          authRecoveryRetried: false,
        };
        return {
          component: componentResult.component,
          receipt: componentResult.receipt,
        };
      }

      const componentBindings = componentResult.component.bindings as Record<string, unknown>;
      const resourceKind = componentBindings?.resourceKind;
      let pluginName: string = componentBindings?.pluginName as string || type;
      if (resourceKind !== 'service' && projectId && typeof railway.listPlugins === 'function') {
        const plugins = await railway.listPlugins(projectId);
        const matched =
          plugins.find((p) => p.id === componentResult.component.externalId) ||
          [...plugins].reverse().find((p) => p.type === type);
        if (matched?.name) {
          pluginName = matched.name;
        }
      }

      const envVars = makePluginVarRefs(pluginName, type, componentBindings.directUrlVariable);
      const connectionUrl = envVars.DATABASE_URL;

      return {
        component: {
          ...componentResult.component,
          bindings: {
            ...(componentResult.component.bindings ?? {}),
            provider: 'railway',
            projectId,
            providerScope: { projectId, environmentId },
            connectionUrl,
            pluginName,
            resourceKind,
          },
        },
        receipt: {
          ...componentResult.receipt,
          data: {
            ...(componentResult.receipt.data ?? {}),
            phase: 'completed',
            provider: 'railway',
            providerProjectId: projectId,
            requestedProjectName: projectName,
            ensureProjectCreated: false,
            authRecoveryRetried: false,
          },
        },
        connectionUrl,
        envVars,
      };
    },
    async getConnectionUrl(component) {
      const bindings = component.bindings as Record<string, unknown>;
      const value = bindings.connectionUrl;
      return typeof value === 'string' ? value : null;
    },
    async getExistingExternalConnectionUrl(environment, component) {
      const current = envRepo.findById(environment.id) ?? environment;
      const projectId = assertCurrentProjectScope(current, component);
      const environmentId = current.platformBindings.environmentId;
      if (component.bindings.provider !== 'railway' || component.type !== 'postgres'
        || component.environmentId !== current.id || !component.externalId
        || component.bindings.retainedCleanup === true
        || typeof environmentId !== 'string' || !environmentId.trim()
        || (componentEnvironmentId(component) !== undefined && componentEnvironmentId(component) !== environmentId)) {
        throw new Error('Railway database access requires the exact bound project, environment and service.');
      }
      if (!railway.getServiceVariables || !railway.getTcpProxy) {
        throw new Error('Railway existing database access observation is unavailable.');
      }
      const variables = await railway.getServiceVariables(projectId, component.externalId, environmentId);
      const key = typeof component.bindings.directUrlVariable === 'string' ? component.bindings.directUrlVariable
        : selectRailwayDatabaseDirectUrlVariable(variables);
      const configured = key ? variables[key] : undefined;
      if (!configured || configured.includes('${{')) throw new Error('The selected Railway database connection is unresolved.');
      const url = new URL(configured);
      if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error('The selected Railway database connection is invalid.');
      if (isExternallyUsableDatabaseUrl(configured)) return configured;
      // Reuse only an observed ACTIVE endpoint for this exact service. Public
      // URL aliases are not credential authority. Preserve the selected URL's
      // user, password, database and options; replace only its transport address.
      if (['host', 'hostaddr', 'port'].some(key => url.searchParams.has(key))) {
        throw new Error('The selected Railway database connection has an unsupported address override.');
      }
      const proxy = await railway.getTcpProxy(environmentId, component.externalId, Number(url.port || 5432));
      if (!proxy) return null;
      url.hostname = proxy.domain.replace(/\.+$/, '');
      url.port = String(proxy.proxyPort);
      return url.toString();
    },
    async observeTeardownVolume(environment, component) {
      const volumeId = recoveryIdentityStringSchema.parse(component.bindings.volumeId);
      const projectId = assertCurrentProjectScope(environment, component);
      const { target, error } = resolveVolumeTarget(component, environment, projectId, volumeId);
      if (!target || !railway.observeDatastoreVolumeAfterServiceDeletion || component.bindings.provider !== 'railway'
        || component.bindings.resourceKind !== 'service') {
        return { volumeId, state: 'unknown', detail: error ?? 'The bound Railway datastore volume target could not be verified.' };
      }
      const instanceId = component.bindings.volumeInstanceId;
      return railway.observeDatastoreVolumeAfterServiceDeletion(target, volumeId, typeof instanceId === 'string' ? instanceId : undefined);
    },
    async observeDatabase(environment, component, options) {
      const retainedCleanup = component?.bindings.retainedCleanup === true;
      const currentEnvironment = retainedCleanup
        ? environment
        : envRepo.findById(environment.id) ?? environment;
      const observed = await observeRailwayDatabase(currentEnvironment, component, options);
      if (!observed || !component || retainedCleanup || !railway.getServiceVariables) return observed;
      const reference = await observeRuntimeReferenceBinding(currentEnvironment, component);
      return { ...observed, runtimeReferenceBinding: reference.state === 'unknown'
        ? reference : { state: Object.hasOwn(component.bindings, 'directUrlVariable') ? 'configured' : 'missing',
          evidenceFingerprint: reference.evidenceFingerprint } };
    },
    async releaseTemporaryDatabaseAccess(environment, component, access) {
      if (typeof railway.releaseTemporaryDatabaseAccess !== 'function') {
        throw new Error('Railway does not expose temporary database access cleanup.');
      }
      await railway.releaseTemporaryDatabaseAccess(environment, component, access);
    },
    async destroy(component) {
      const bindings = component.bindings as Record<string, unknown>;
      const resourceKind = bindings.resourceKind;
      const recordedVolumeId = typeof bindings.volumeId === 'string' && bindings.volumeId.trim().length > 0
        ? bindings.volumeId
        : undefined;
      const retainedCleanup = bindings.retainedCleanup === true;
      const scopedProjectId = componentProjectId(component);
      let currentEnvironment: Environment | undefined;
      if (!retainedCleanup) {
        currentEnvironment = envRepo.findById(component.environmentId) ?? undefined;
        try {
          if (!currentEnvironment) {
            throw new Error(`environment ${component.environmentId} is not tracked locally`);
          }
          assertCurrentProjectScope(currentEnvironment, component);
        } catch (error) {
          return {
            success: false,
            message: `Refusing to destroy Railway database component ${component.externalId ?? component.id}`,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      } else if (!scopedProjectId) {
        return {
          success: false,
          message: `Refusing to destroy retained Railway database component ${component.externalId ?? component.id}`,
          error: 'The retained database binding is missing its durable project scope.',
        };
      }
      let verifiedResourceKind = resourceKind;
      if (retainedCleanup) {
        let retainedIdentity;
        try {
          retainedIdentity = await resolveRetainedDatabaseIdentity(component);
        } catch (error) {
          return {
            success: false,
            message: `Refusing to destroy retained Railway database component ${component.externalId ?? component.id}`,
            error: error instanceof Error ? error.message : String(error),
          };
        }
        if (retainedIdentity && retainedIdentity.kind !== 'service') {
          return {
            success: false,
            message: `Refusing to destroy retained Railway database component ${component.externalId ?? component.id}`,
            error: 'The exact retained Railway id is a legacy plugin, not a service-backed datastore. Hypervibe will not send it to the service deletion API.',
          };
        }
        if (retainedIdentity) verifiedResourceKind = 'service';
      }
      if (verifiedResourceKind !== 'service') {
        return {
          success: false,
          message: `Refusing to destroy Railway database component ${component.externalId ?? component.id}`,
          error: resourceKind === 'plugin' || resourceKind === 'legacy-plugin'
            ? 'Legacy Railway plugin databases do not have a verified teardown contract. Migrate or clean up the exact plugin explicitly; Hypervibe will not send its id to the service deletion API.'
            : 'The Railway database binding does not prove that this id is a service-backed datastore. Re-observe or explicitly import the exact service before deletion.',
        };
      }
      if (bindings.volumeId !== undefined && !recordedVolumeId) {
        return {
          success: false,
          message: `Refusing to destroy Railway database component ${component.externalId ?? component.id}`,
          error: 'The Railway database volume id binding is malformed.',
        };
      }
      if (!scopedProjectId) {
        return {
          success: false,
          message: `Refusing to destroy Railway database component ${component.externalId ?? component.id}`,
          error: 'The Railway database binding is missing its durable project scope.',
        };
      }
      const volumeTargetResult = resolveVolumeTarget(
        component,
        currentEnvironment,
        scopedProjectId,
        recordedVolumeId
      );
      if (volumeTargetResult.error) {
        return {
          success: false,
          message: `Refusing to destroy Railway database component ${component.externalId ?? component.id}`,
          error: volumeTargetResult.error,
        };
      }
      const volumeCleanup = railway.datastoreVolumeCleanup;
      let volumeId = recordedVolumeId;
      const volumeTarget = volumeTargetResult.target;
      if (volumeTarget) {
        if (!recordedVolumeId) {
          return {
            success: false,
            message: 'Railway datastore cleanup requires the original disk ID.',
            error: 'The saved volume target has no disk ID. Cleanup stopped before any deletion.',
          };
        }
        if (!volumeCleanup) {
          return {
            success: false,
            message: `Refusing to destroy Railway database component ${component.externalId ?? component.id}`,
            error: 'Railway volume observation is unavailable, so the persistent-volume identity is unknown.',
          };
        }
        const resolved = await volumeCleanup.resolveServiceVolume(volumeTarget, recordedVolumeId);
        if (!resolved.success) {
          return {
            success: false,
            message: `Refusing to destroy Railway database component ${component.externalId ?? component.id}`,
            error: `Railway volume identity is unknown: ${resolved.error}`,
          };
        }
        volumeId = resolved.state === 'present' ? recordedVolumeId : undefined;
      }

      if (component.externalId && typeof railway.deleteService === 'function') {
        const providerScope = bindings.providerScope;
        const retainedEnvironmentId = providerScope
          && typeof providerScope === 'object'
          && !Array.isArray(providerScope)
          && typeof (providerScope as Record<string, unknown>).environmentId === 'string'
          ? (providerScope as Record<string, string>).environmentId
          : undefined;
        const currentEnvironmentId = currentEnvironment
          ? (currentEnvironment.platformBindings as Record<string, unknown>).environmentId
          : undefined;
        const scopedEnvironmentId = volumeTarget?.environmentId
          ?? retainedEnvironmentId
          ?? (typeof currentEnvironmentId === 'string' ? currentEnvironmentId : undefined);
        if (!scopedEnvironmentId) {
          return {
            success: false,
            message: `Refusing to destroy Railway database service ${component.externalId}`,
            error: 'The durable Railway environment scope is missing; project-only service deletion is unsafe. Re-import or reconcile the Railway binding before retrying cleanup.',
          };
        }
        const deletedService = await railway.deleteService(component.externalId, {
          scope: 'environment',
          projectId: scopedProjectId,
          environmentId: scopedEnvironmentId,
        }, { allowMutation: true });
        if (!deletedService.success) {
          return {
            success: false,
            message: `Failed to delete Railway database service ${component.externalId}; persistent volume was preserved`,
            error: `service ${component.externalId}: ${deletedService.error ?? 'unknown error'}`,
          };
        }
        if (volumeId && volumeTarget && volumeCleanup) {
          const deletedVolume = await volumeCleanup.deleteVolume(volumeId, volumeTarget);
          if (!deletedVolume.success) {
            return {
              success: false,
              message: `Deleted Railway database service ${component.externalId}, but failed to delete its volume`,
              error: `volume ${volumeId}: ${deletedVolume.error ?? 'unknown error'}`,
            };
          }
        }
        return {
          success: true,
          message: deletedService.alreadyAbsent
            ? `Railway database service is already absent: ${component.externalId}${volumeId ? `; deleted volume ${volumeId}` : ''}`
            : `Deleted Railway service ${component.externalId}${volumeId ? ` and volume ${volumeId}` : ''}`,
        };
      }
      return {
        success: false,
        message: `Destroy is not implemented for Railway component ${component.externalId ?? component.id}${resourceKind ? ` (kind: ${String(resourceKind)})` : ''}`,
      };
    },
  };
  return databaseAdapter;
}
