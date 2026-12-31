import { afterAll, beforeAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerImperativeFixtureProvider, unregisterImperativeFixtureProvider } from '../../../test/imperative-fixture-provider.js';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { initializeDatabase, SqliteAdapter } from '../../../adapters/db/sqlite.adapter.js';
import { ProjectRepository } from '../../../adapters/db/repositories/project.repository.js';
import { EnvironmentRepository } from '../../../adapters/db/repositories/environment.repository.js';
import { ServiceRepository } from '../../../adapters/db/repositories/service.repository.js';
import { RunRepository } from '../../../adapters/db/repositories/run.repository.js';
import { ConnectionRepository } from '../../../adapters/db/repositories/connection.repository.js';
import { getSecretStore, SecretStore } from '../../../adapters/secrets/secret-store.js';
import type { Environment } from '../../entities/environment.entity.js';
import type { Service } from '../../entities/service.entity.js';
import type { ObservedState } from '../../ports/observe.port.js';
import { hashEnvValue } from '../../ports/observe.port.js';
import { SpecStore } from '../../spec/spec.store.js';
import { adapterFactory } from '../../services/adapter.factory.js';
import { parseDelegatedSecretBindings } from '../../services/delegated-secret.service.js';
import { deriveHypervibeSecretValues } from '../../services/hypervibe-secret-value.js';
import { createToolContext } from '../../../application/context.js';
import { executePlanApply } from '../../../application/apply-plan.js';
import { runWithWorkspaceDirectories } from '../../../lib/workspace-context.js';
import { PlanService } from '../plan.service.js';
import type { PlanAction } from '../plan.types.js';

beforeAll(() => { registerImperativeFixtureProvider('fixture-imperative'); });
afterAll(() => { unregisterImperativeFixtureProvider('fixture-imperative'); });

const SECRET_KEY = 'SESSION_SECRET';
const CONFLICT_KEY = 'LEGACY_SESSION_SECRET';
const SERVICE_NAMES = ['web', 'worker'];

function observed(
  liveHashes: Map<string, string>,
  liveConflictHashes: Map<string, string | null> = new Map()
): ObservedState {
  return {
    provider: 'fixture-imperative',
    observedAt: new Date().toISOString(),
    projectExists: true,
    projectId: 'rail-project',
    environmentId: 'rail-environment',
    services: SERVICE_NAMES.map((name) => {
      const hash = liveHashes.get(name);
      const conflictHash = liveConflictHashes.get(name);
      const conflictPresent = liveConflictHashes.has(name);
      const envVarHashes: Record<string, string> = {
        ...(hash ? { [SECRET_KEY]: hash } : {}),
        ...(conflictHash ? { [CONFLICT_KEY]: conflictHash } : {}),
      };
      return {
        name,
        externalId: `rail-${name}`,
        workloadKind: name === 'worker' ? 'worker' as const : 'web' as const,
        customDomains: [],
        config: {},
        sourceState: 'disconnected' as const,
        envVarKeys: [
          ...(hash ? [SECRET_KEY] : []),
          ...(conflictPresent ? [CONFLICT_KEY] : []),
        ],
        envVarHashes,
        status: 'running' as const,
      };
    }),
    databases: [],
    partial: false,
    warnings: [],
  };
}

describe('generated secret plan/apply integration', () => {
  let tempDir: string;
  let project: ReturnType<ProjectRepository['create']>;
  let liveHashes: Map<string, string>;
  let liveConflictHashes: Map<string, string | null>;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hypervibe-generated-apply-'));
    SqliteAdapter.resetInstance();
    initializeDatabase(path.join(tempDir, 'hypervibe.db'));
    liveHashes = new Map();
    liveConflictHashes = new Map();

    project = new ProjectRepository().create({
      name: 'generated-secret-app',
      defaultPlatform: 'fixture-imperative',
    });
    new SpecStore().replace(project, {
      version: 1,
      project: project.name,
      secrets: {
        [SECRET_KEY]: {
          ownership: 'hypervibe',
          generator: 'random-base64url-32-v1',
          generation: 1,
          environments: ['production'],
        },
      },
      environments: {
        production: {
          hosting: { provider: 'fixture-imperative' },
          services: {
            web: {},
            worker: { workloadKind: 'worker' },
          },
        },
      },
    });
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'rail-project',
        environmentId: 'rail-environment',
        services: {
          web: { serviceId: 'rail-web' },
          worker: { serviceId: 'rail-worker' },
        },
      },
    });
    new ServiceRepository().create({
      projectId: project.id,
      name: 'web',
      buildConfig: { workloadKind: 'web' },
      envVarSpec: {},
    });
    new ServiceRepository().create({
      projectId: project.id,
      name: 'worker',
      buildConfig: { workloadKind: 'worker' },
      envVarSpec: {},
    });
    const connection = new ConnectionRepository().create({
      provider: 'fixture-imperative',
      credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'railway-account-token' }),
    });
    new ConnectionRepository().updateStatus(connection.id, 'verified');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    SqliteAdapter.resetInstance();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function installAdapter(options: {
    failOnceFor?: string;
    persistWrites?: boolean;
    persistOnlyFor?: string;
    conflictAfterWriteFor?: string;
  } = {}) {
    let remainingFailure = options.failOnceFor;
    const setEnvVars = vi.fn(async (
      _environment: Environment,
      service: Service,
      vars: Record<string, string>
    ) => {
      const value = vars[SECRET_KEY];
      if (remainingFailure === service.name) {
        remainingFailure = undefined;
        return {
          success: false,
          message: `Rejected generated environment update for ${service.name}`,
          error: 'simulated provider failure',
        };
      }
      if (
        value
        && options.persistWrites !== false
        && (!options.persistOnlyFor || options.persistOnlyFor === service.name)
      ) {
        liveHashes.set(service.name, hashEnvValue(value));
      }
      if (options.conflictAfterWriteFor === service.name) {
        liveConflictHashes.set(service.name, hashEnvValue('racing-legacy-value'));
      }
      return { success: true, message: `Synced ${service.name}` };
    });
    const deploy = vi.fn(async (service: Service) => ({
      serviceId: service.id,
      externalId: `rail-${service.name}`,
      status: 'deployed' as const,
      receipt: { success: true, message: `Deployed ${service.name}` },
    }));
    const adapter = {
      name: 'fixture-imperative',
      capabilities: {
        supportedBuilders: ['nixpacks'],
        supportedComponents: [],
        supportsAutoWiring: true,
        supportsHealthChecks: true,
        supportsCronSchedule: true,
        supportsReleaseCommand: false,
        supportsMultiEnvironment: true,
        managedTls: true,
        supportsAutoScaling: true,
        supportsObserve: true,
      },
      connect: async () => {},
      verify: async () => ({ success: true }),
      ensureProject: async () => ({
        success: true,
        message: 'exists',
        data: { projectId: 'rail-project', environmentId: 'rail-environment' },
      }),
      observe: vi.fn(async () => observed(liveHashes, liveConflictHashes)),
      setEnvVars,
      deploy,
    };
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({
      success: true,
      adapter,
    } as never);
    vi.spyOn(adapterFactory, 'getHostingAdapter').mockResolvedValue({
      success: true,
      adapter,
    } as never);
    return { adapter, deploy, setEnvVars };
  }

  async function plan() {
    const result = await new PlanService().plan(project, 'production', {
      includeEnvFile: false,
    });
    if ('error' in result) throw new Error(result.error);
    return result;
  }

  async function apply(planRunId: string, confirmActions: string[] = []) {
    const currentSpec = new SpecStore().get(project)!;
    return executePlanApply(createToolContext(), {
      project,
      spec: currentSpec.spec,
      specRevision: currentSpec.revision,
      planId: planRunId,
      confirmActions,
    });
  }

  function useImmutableSecret() {
    const currentSpec = new SpecStore().get(project)!.spec;
    new SpecStore().replace(project, {
      ...currentSpec,
      secrets: {
        ...currentSpec.secrets,
        [SECRET_KEY]: {
          ...currentSpec.secrets[SECRET_KEY],
          replacementPolicy: 'immutable',
          conflictsWith: [CONFLICT_KEY],
        },
      },
    });
  }

  function generatedSecretCalls(
    setEnvVars: ReturnType<typeof installAdapter>['setEnvVars'],
    fromIndex = 0
  ) {
    return setEnvVars.mock.calls
      .slice(fromIndex)
      .filter(([, , vars]) => typeof vars[SECRET_KEY] === 'string');
  }

  it('preserves pre-immutable generated-secret provenance after reopening the installation', async () => {
    const { setEnvVars } = installAdapter();
    const initial = await plan();
    expect(await apply(initial.planRunId)).toMatchObject({ kind: 'executed', result: { success: true } });
    const environment = new EnvironmentRepository().findByProjectAndName(project.id, 'production')!;
    const accepted = parseDelegatedSecretBindings(environment);
    expect(accepted).toHaveLength(1);
    // This is the persisted 0.1.24 shape, before immutable-policy metadata.
    expect(accepted[0]).not.toHaveProperty('replacementPolicy');
    expect(accepted[0]).not.toHaveProperty('conflictsWith');
    const expected = deriveHypervibeSecretValues(new SpecStore().get(project)!.spec, 'production');
    SqliteAdapter.resetInstance();
    SecretStore.resetInstance();
    initializeDatabase(path.join(tempDir, 'hypervibe.db'));
    expect(parseDelegatedSecretBindings(new EnvironmentRepository().findById(environment.id)!)).toEqual(accepted);
    expect(deriveHypervibeSecretValues(new SpecStore().get(project)!.spec, 'production')).toEqual(expected);
    setEnvVars.mockClear();
    const reopened = await plan();
    expect(reopened.actions.find((action) => action.id === `secret:${SECRET_KEY}`)).toMatchObject({ type: 'noop' });
    expect(await apply(reopened.planRunId)).toMatchObject({ kind: 'executed', result: { success: true } });
    expect(setEnvVars).not.toHaveBeenCalled();
  });

  it('installs one generated value on every service and persists only accepted provenance', async () => {
    const { setEnvVars } = installAdapter();
    const planned = await plan();
    const secretAction = planned.actions.find((action) => action.id === `secret:${SECRET_KEY}`);
    expect(planned.inputRequired).toEqual([]);
    expect(secretAction).toMatchObject({
      type: 'update',
      metadata: {
        ownership: 'hypervibe',
        generator: 'random-base64url-32-v1',
        generation: 1,
        inputProvided: false,
        valuePrepared: true,
        services: SERVICE_NAMES,
      },
    });
    expect(secretAction).not.toHaveProperty('requiresConfirm');

    const storedPlan = new RunRepository().findById(planned.planRunId)!;
    const storedPlanDocument = storedPlan.plan as Record<string, unknown>;
    expect(storedPlanDocument.overrides).toMatchObject({
      delegatedSecretKeys: [SECRET_KEY],
      delegatedSecretVarsEncrypted: expect.any(String),
    });

    const outcome = await apply(planned.planRunId);
    expect(outcome).toMatchObject({ kind: 'executed', result: { success: true } });
    if (outcome.kind !== 'executed' || !outcome.result.applyRunId) {
      throw new Error('Expected a completed generated-secret apply run');
    }

    const secretCalls = generatedSecretCalls(setEnvVars);
    expect(secretCalls.map(([, service]) => service.name).sort()).toEqual(SERVICE_NAMES);
    expect(secretCalls).toHaveLength(2);
    const values = secretCalls.map(([, , vars]) => vars[SECRET_KEY]);
    expect(new Set(values).size).toBe(1);
    const generatedValue = values[0];
    expect(generatedValue).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const secretReceipt = outcome.result.receipts.find(
      (receipt) => receipt.actionId === `secret:${SECRET_KEY}`
    );
    expect(secretReceipt).toMatchObject({
      status: 'succeeded',
      data: {
        requestedCount: 2,
        appliedCount: 2,
        failedCount: 0,
        skippedCount: 0,
        bindingRecorded: true,
        services: SERVICE_NAMES,
      },
    });

    const updatedEnvironment = new EnvironmentRepository()
      .findByProjectAndName(project.id, 'production')!;
    const bindings = parseDelegatedSecretBindings(updatedEnvironment);
    expect(bindings).toEqual([{
      name: SECRET_KEY,
      principal: 'hypervibe',
      valueHash: hashEnvValue(generatedValue),
      source: 'hypervibe-generated',
      generator: 'random-base64url-32-v1',
      generation: 1,
      syncedAt: expect.any(String),
      applyRunId: outcome.result.applyRunId,
      actionId: `secret:${SECRET_KEY}`,
    }]);
    expect(Object.keys(bindings[0]).sort()).toEqual([
      'actionId',
      'applyRunId',
      'generation',
      'generator',
      'name',
      'principal',
      'source',
      'syncedAt',
      'valueHash',
    ]);

    const storedApply = new RunRepository().findById(outcome.result.applyRunId)!;
    for (const surface of [planned, storedPlan, outcome, updatedEnvironment.platformBindings, storedApply]) {
      expect(JSON.stringify(surface)).not.toContain(generatedValue);
    }
  });

  it('creates a missing provider environment and its services before installing generated secrets', async () => {
    const currentSpec = new SpecStore().get(project)!.spec;
    new SpecStore().replace(project, {
      ...currentSpec,
      secrets: {
        [SECRET_KEY]: {
          ...currentSpec.secrets[SECRET_KEY],
          environments: ['staging'],
        },
      },
      environments: {
        ...currentSpec.environments,
        staging: {
          hosting: { provider: 'fixture-imperative' },
          services: {
            web: {},
            worker: { workloadKind: 'worker' },
          },
        },
      },
    });

    const deployedServices = new Set<string>();
    const events: string[] = [];
    const serviceIds = { web: 'rail-staging-web', worker: 'rail-staging-worker' } as Record<string, string>;
    const observe = vi.fn(async (environment: Environment) => {
      const environmentId = (environment.platformBindings as { environmentId?: string }).environmentId;
      events.push(`observe:${environmentId ?? 'missing'}`);
      if (!environmentId) {
        return {
          provider: 'fixture-imperative',
          observedAt: new Date().toISOString(),
          projectExists: true,
          projectId: 'rail-project',
          services: [],
          databases: [],
          completeness: {
            project: 'complete' as const,
            environment: 'complete' as const,
            services: 'unknown' as const,
            databases: 'unknown' as const,
          },
          partial: true,
          warnings: ['Could not resolve Railway environment for "staging"'],
        };
      }
      const live = {
        ...observed(liveHashes, liveConflictHashes),
        environmentId,
      };
      live.services = live.services.filter((service) => deployedServices.has(service.name))
        .map(service => ({ ...service, externalId: serviceIds[service.name] }));
      return live;
    });
    const setEnvVars = vi.fn(async (
      environment: Environment,
      service: Service,
      vars: Record<string, string>
    ) => {
      const value = vars[SECRET_KEY];
      if (value) {
        expect([...deployedServices].sort()).toEqual(SERVICE_NAMES);
        expect(environment.platformBindings).toMatchObject({ environmentId: 'rail-staging',
          services: { [service.name]: { serviceId: serviceIds[service.name] } } });
        events.push(`secret:${service.name}`);
        liveHashes.set(service.name, hashEnvValue(value));
      }
      return { success: true, message: `Synced ${service.name}` };
    });
    const ensureEnvironment = vi.fn(async () => {
      events.push('create:environment');
      return {
        success: true,
        message: 'Created staging',
        data: {
          projectId: 'rail-project',
          environmentId: 'rail-staging',
          environmentName: 'staging',
          created: true,
        },
      };
    });
    const deploy = vi.fn(async (service: Service, environment: Environment, vars: Record<string, string>) => {
      expect(environment.platformBindings.environmentId).toBe('rail-staging');
      expect(vars).not.toHaveProperty(SECRET_KEY);
      events.push(`create:${service.name}`);
      deployedServices.add(service.name);
      return {
        serviceId: service.id,
        externalId: serviceIds[service.name],
        status: 'deployed' as const,
        receipt: { success: true, message: `Deployed ${service.name}` },
      };
    });
    const adapter = {
      name: 'fixture-imperative',
      capabilities: {
        supportedBuilders: ['nixpacks'],
        supportedComponents: [],
        supportsAutoWiring: true,
        supportsHealthChecks: true,
        supportsCronSchedule: true,
        supportsReleaseCommand: false,
        supportsMultiEnvironment: true,
        managedTls: true,
        supportsAutoScaling: true,
        supportsObserve: true,
      },
      connect: async () => {},
      verify: async () => ({ success: true }),
      ensureProject: async () => ({
        success: true,
        message: 'exists',
        data: { projectId: 'rail-project' },
      }),
      ensureEnvironment,
      observe,
      setEnvVars,
      deploy,
    };
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({
      success: true,
      adapter,
    } as never);
    vi.spyOn(adapterFactory, 'getHostingAdapter').mockResolvedValue({
      success: true,
      adapter,
    } as never);

    const planResult = await new PlanService().plan(project, 'staging', {
      includeEnvFile: false,
    });
    if ('error' in planResult) throw new Error(planResult.error);
    // Child service/secret authority requires a freshly observed, durable
    // namespace. The first plan may authorize only that missing identity.
    expect(planResult.scope).toBe('hosting-bindings');
    expect(planResult.actions.map(action => action.id)).toEqual(['environment:staging']);
    const namespacePlan = new RunRepository().findById(planResult.planRunId)!;
    expect(namespacePlan.plan).not.toHaveProperty('overrides');
    expect(deploy).not.toHaveBeenCalled();
    expect(setEnvVars).not.toHaveBeenCalled();

    const currentStagingSpec = new SpecStore().get(project)!;
    const environmentOutcome = await executePlanApply(createToolContext(), {
      project,
      spec: currentStagingSpec.spec,
      specRevision: currentStagingSpec.revision,
      planId: planResult.planRunId,
      confirmActions: [],
    });
    expect(environmentOutcome).toMatchObject({
      kind: 'executed',
      result: {
        success: false,
        receipts: expect.arrayContaining([
          expect.objectContaining({ actionId: 'environment:staging', status: 'pending' }),
        ]),
      },
    });

    expect(ensureEnvironment).toHaveBeenCalledOnce();
    expect(deploy).not.toHaveBeenCalled();
    expect(setEnvVars).not.toHaveBeenCalled();
    const boundStaging = new EnvironmentRepository().findByProjectAndName(project.id, 'staging')!;
    expect(boundStaging.platformBindings).toMatchObject({ projectId: 'rail-project', environmentId: 'rail-staging' });
    expect(parseDelegatedSecretBindings(boundStaging)).toEqual([]);
    const observationsBeforeReplan = observe.mock.calls.length;

    const servicePlanResult = await new PlanService().plan(project, 'staging', {
      includeEnvFile: false,
    });
    if ('error' in servicePlanResult) throw new Error(servicePlanResult.error);
    expect(observe.mock.calls.slice(observationsBeforeReplan).some(([environment]) => environment.platformBindings.environmentId === 'rail-staging')).toBe(true);
    expect(servicePlanResult.scope).toBe('full');
    const servicePlan = new RunRepository().findById(servicePlanResult.planRunId)!;
    const overrides = (servicePlan.plan as { overrides: { delegatedSecretKeys: string[]; delegatedSecretVarsEncrypted: string } }).overrides;
    expect(overrides).toMatchObject({ delegatedSecretKeys: [SECRET_KEY], delegatedSecretVarsEncrypted: expect.any(String) });
    const generatedValue = getSecretStore().decryptObject<Record<string, string>>(overrides.delegatedSecretVarsEncrypted)[SECRET_KEY];
    expect(generatedValue).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(servicePlanResult.actions.find((action) => action.id === `secret:${SECRET_KEY}`)?.dependsOn)
      .toEqual(expect.arrayContaining(SERVICE_NAMES.map((name) => `service:${name}`)));
    const outcome = await executePlanApply(createToolContext(), {
      project,
      spec: currentStagingSpec.spec,
      specRevision: currentStagingSpec.revision,
      planId: servicePlanResult.planRunId,
      confirmActions: [],
    });

    expect(outcome).toMatchObject({ kind: 'executed', result: { success: true } });
    expect(ensureEnvironment).toHaveBeenCalledOnce();
    expect(deploy).toHaveBeenCalledTimes(2);
    expect(generatedSecretCalls(setEnvVars)).toHaveLength(2);
    for (const [, , vars] of generatedSecretCalls(setEnvVars)) expect(vars[SECRET_KEY]).toBe(generatedValue);
    expect(events.indexOf('create:environment')).toBeLessThan(events.indexOf('observe:rail-staging'));
    for (const name of SERVICE_NAMES) {
      expect(events.indexOf('observe:rail-staging')).toBeLessThan(events.indexOf(`create:${name}`));
      for (const recipient of SERVICE_NAMES) expect(events.indexOf(`create:${name}`)).toBeLessThan(events.indexOf(`secret:${recipient}`));
    }
    for (const surface of [planResult, namespacePlan, environmentOutcome, servicePlanResult, servicePlan, outcome]) {
      expect(JSON.stringify(surface)).not.toContain(generatedValue);
    }
    expect(observe.mock.calls.some(([environment]) => (
      environment.platformBindings as { environmentId?: string }
    ).environmentId === 'rail-staging')).toBe(true);
    expect(parseDelegatedSecretBindings(
      new EnvironmentRepository().findByProjectAndName(project.id, 'staging')!
    )).toEqual([
      expect.objectContaining({
        name: SECRET_KEY,
        source: 'hypervibe-generated',
      }),
    ]);
  });

  it('installs an immutable generated value and persists its exact non-secret contract', async () => {
    useImmutableSecret();
    const { setEnvVars } = installAdapter();
    const planned = await plan();
    expect(planned.actions.find((action) => action.id === `secret:${SECRET_KEY}`)).toMatchObject({
      type: 'update',
      metadata: {
        replacementPolicy: 'immutable',
        conflictsWith: [CONFLICT_KEY],
      },
    });

    const outcome = await apply(planned.planRunId);
    expect(outcome).toMatchObject({ kind: 'executed', result: { success: true } });
    expect(generatedSecretCalls(setEnvVars)).toHaveLength(2);
    expect(parseDelegatedSecretBindings(
      new EnvironmentRepository().findByProjectAndName(project.id, 'production')!
    )).toEqual([
      expect.objectContaining({
        name: SECRET_KEY,
        replacementPolicy: 'immutable',
        conflictsWith: [CONFLICT_KEY],
      }),
    ]);

    const converged = await plan();
    expect(converged.actions.find((action) => action.id === `secret:${SECRET_KEY}`)).toMatchObject({
      type: 'noop',
      verified: true,
      metadata: { replacementPolicy: 'immutable' },
    });
  });

  it.each([
    ['not yet visible', { persistWrites: false }],
    ['visible on only one target', { persistOnlyFor: 'web' }],
  ])('does not accept an immutable write that is %s', async (_condition, adapterOptions) => {
    useImmutableSecret();
    const { setEnvVars } = installAdapter(adapterOptions);
    const planned = await plan();

    const outcome = await apply(planned.planRunId);

    expect(outcome).toMatchObject({
      kind: 'executed',
      result: {
        success: false,
        receipts: expect.arrayContaining([
          expect.objectContaining({
            actionId: `secret:${SECRET_KEY}`,
            status: 'pending',
            data: expect.objectContaining({
              bindingRecorded: false,
              failureStage: 'verification',
            }),
          }),
        ]),
      },
    });
    expect(generatedSecretCalls(setEnvVars)).toHaveLength(2);
    expect(parseDelegatedSecretBindings(
      new EnvironmentRepository().findByProjectAndName(project.id, 'production')!
    )).toEqual([]);
  });

  it('blocks without recording an immutable binding when a conflict appears during the write', async () => {
    useImmutableSecret();
    const { setEnvVars } = installAdapter({ conflictAfterWriteFor: 'web' });
    const planned = await plan();

    const outcome = await apply(planned.planRunId);

    expect(outcome).toMatchObject({
      kind: 'executed',
      result: {
        success: false,
        receipts: expect.arrayContaining([
          expect.objectContaining({
            actionId: `secret:${SECRET_KEY}`,
            status: 'blocked',
            error: expect.stringContaining(CONFLICT_KEY),
            data: expect.objectContaining({ bindingRecorded: false }),
          }),
        ]),
      },
    });
    expect(generatedSecretCalls(setEnvVars)).toHaveLength(2);
    expect(parseDelegatedSecretBindings(
      new EnvironmentRepository().findByProjectAndName(project.id, 'production')!
    )).toEqual([]);
  });

  it.each([
    ['replacement policy', { replacementPolicy: 'confirm' }],
    ['value fingerprint', { expectedValueHash: 'f'.repeat(64) }],
    ['conflict contract', { conflictsWith: [] }],
  ])('blocks apply when the reviewed immutable %s changes', async (_label, metadataPatch) => {
    useImmutableSecret();
    const { setEnvVars } = installAdapter();
    const planned = await plan();
    const runRepository = new RunRepository();
    const storedPlan = runRepository.findById(planned.planRunId)!;
    const document = storedPlan.plan as Record<string, unknown> & { actions: PlanAction[] };
    runRepository.updatePlan(planned.planRunId, {
      ...document,
      actions: document.actions.map((action) => action.id === `secret:${SECRET_KEY}`
        ? { ...action, metadata: { ...action.metadata, ...metadataPatch } }
        : action),
    });

    const outcome = await apply(planned.planRunId, [`secret:${SECRET_KEY}`]);

    expect(outcome).toMatchObject({ kind: 'executed', result: { success: false } });
    expect(generatedSecretCalls(setEnvVars)).toEqual([]);
  });

  it('blocks an immutable apply when a conflicting key appears, even with confirmation', async () => {
    useImmutableSecret();
    const { setEnvVars } = installAdapter();
    const planned = await plan();
    liveConflictHashes.set('web', hashEnvValue('legacy-live-value'));

    // Exercise the action-scoped fail-closed check even if the broad observed
    // fingerprint in local plan storage is removed.
    const runRepository = new RunRepository();
    const storedPlan = runRepository.findById(planned.planRunId)!;
    const document = storedPlan.plan as Record<string, unknown> & { actions: PlanAction[] };
    runRepository.updatePlan(planned.planRunId, {
      ...document,
      observedFingerprint: null,
    });

    const outcome = await apply(planned.planRunId, [`secret:${SECRET_KEY}`]);

    expect(outcome).toMatchObject({
      kind: 'executed',
      result: {
        success: false,
        receipts: expect.arrayContaining([
          expect.objectContaining({
            actionId: `secret:${SECRET_KEY}`,
            status: 'blocked',
            error: expect.stringContaining(CONFLICT_KEY),
          }),
        ]),
      },
    });
    expect(generatedSecretCalls(setEnvVars)).toEqual([]);
  });

  it('blocks immutable apply when a conflicting prior binding appears after planning', async () => {
    useImmutableSecret();
    const { setEnvVars } = installAdapter();
    const planned = await plan();
    const environment = new EnvironmentRepository().findByProjectAndName(project.id, 'production')!;
    new EnvironmentRepository().updatePlatformBindings(environment.id, {
      delegatedEnvBindings: [{
        name: SECRET_KEY,
        principal: 'hypervibe',
        valueHash: hashEnvValue('different-accepted-value'),
        source: 'hypervibe-generated',
        generator: 'random-base64url-32-v1',
        generation: 1,
        replacementPolicy: 'immutable',
        conflictsWith: [CONFLICT_KEY],
        syncedAt: '2026-09-09T00:00:00.000Z',
        applyRunId: 'remote-apply-run',
        actionId: `secret:${SECRET_KEY}`,
      }],
    });

    const outcome = await apply(planned.planRunId, [`secret:${SECRET_KEY}`]);

    expect(outcome).toMatchObject({
      kind: 'executed',
      result: {
        success: false,
        receipts: expect.arrayContaining([
          expect.objectContaining({
            actionId: `secret:${SECRET_KEY}`,
            status: 'blocked',
            error: expect.stringContaining('immutable'),
          }),
        ]),
      },
    });
    expect(generatedSecretCalls(setEnvVars)).toEqual([]);
  });

  it('blocks immutable apply when the legacy conflict gains prior binding evidence', async () => {
    useImmutableSecret();
    const { setEnvVars } = installAdapter();
    const planned = await plan();
    const environment = new EnvironmentRepository().findByProjectAndName(project.id, 'production')!;
    new EnvironmentRepository().updatePlatformBindings(environment.id, {
      delegatedEnvBindings: [{
        name: CONFLICT_KEY,
        principal: 'github:owner',
        valueHash: hashEnvValue('legacy-value'),
        source: 'delegated-plan-input',
        syncedAt: '2026-09-09T00:00:00.000Z',
        applyRunId: 'legacy-apply-run',
        actionId: `secret:${CONFLICT_KEY}`,
      }],
    });

    const outcome = await apply(planned.planRunId, [`secret:${SECRET_KEY}`]);

    expect(outcome).toMatchObject({
      kind: 'executed',
      result: {
        success: false,
        receipts: expect.arrayContaining([
          expect.objectContaining({
            actionId: `secret:${SECRET_KEY}`,
            status: 'blocked',
            error: expect.stringContaining(CONFLICT_KEY),
          }),
        ]),
      },
    });
    expect(generatedSecretCalls(setEnvVars)).toEqual([]);
  });

  it('does not accept a partial provider write and derives the identical value for retry', async () => {
    const { setEnvVars } = installAdapter({ failOnceFor: 'worker' });
    const firstPlan = await plan();
    const firstStoredPlan = new RunRepository().findById(firstPlan.planRunId)!;
    const firstOutcome = await apply(firstPlan.planRunId);
    expect(firstOutcome).toMatchObject({ kind: 'executed', result: { success: false } });
    if (firstOutcome.kind !== 'executed' || !firstOutcome.result.applyRunId) {
      throw new Error('Expected a failed generated-secret apply run');
    }

    const firstCalls = generatedSecretCalls(setEnvVars);
    expect(firstCalls).toHaveLength(2);
    const firstValues = firstCalls.map(([, , vars]) => vars[SECRET_KEY]);
    expect(new Set(firstValues).size).toBe(1);
    const firstGeneratedValue = firstValues[0];
    const failedReceipt = firstOutcome.result.receipts.find(
      (receipt) => receipt.actionId === `secret:${SECRET_KEY}`
    );
    expect(failedReceipt).toMatchObject({
      status: 'failed',
      data: {
        requestedCount: 2,
        appliedCount: 1,
        failedCount: 1,
        skippedCount: 0,
        bindingRecorded: false,
        failureStage: 'provider',
      },
    });
    expect(parseDelegatedSecretBindings(
      new EnvironmentRepository().findByProjectAndName(project.id, 'production')!
    )).toEqual([]);
    for (const surface of [firstPlan, firstStoredPlan, firstOutcome]) {
      expect(JSON.stringify(surface)).not.toContain(firstGeneratedValue);
    }

    const callCountBeforeRetry = setEnvVars.mock.calls.length;
    const retryPlan = await plan();
    const retryAction = retryPlan.actions.find((action) => action.id === `secret:${SECRET_KEY}`);
    expect(retryAction).toMatchObject({ type: 'update' });
    expect(retryAction).not.toHaveProperty('requiresConfirm');
    expect(retryPlan.inputRequired).toEqual([]);
    expect(JSON.stringify(retryPlan)).not.toContain(firstGeneratedValue);

    const retryOutcome = await apply(retryPlan.planRunId);
    expect(retryOutcome).toMatchObject({ kind: 'executed', result: { success: true } });
    if (retryOutcome.kind !== 'executed' || !retryOutcome.result.applyRunId) {
      throw new Error('Expected a successful generated-secret retry run');
    }
    const retryCalls = generatedSecretCalls(setEnvVars, callCountBeforeRetry);
    expect(retryCalls).toHaveLength(2);
    expect(retryCalls.map(([, , vars]) => vars[SECRET_KEY])).toEqual([
      firstGeneratedValue,
      firstGeneratedValue,
    ]);

    const updatedEnvironment = new EnvironmentRepository()
      .findByProjectAndName(project.id, 'production')!;
    expect(parseDelegatedSecretBindings(updatedEnvironment)).toEqual([
      expect.objectContaining({
        name: SECRET_KEY,
        valueHash: hashEnvValue(firstGeneratedValue),
        source: 'hypervibe-generated',
        applyRunId: retryOutcome.result.applyRunId,
      }),
    ]);
    expect(JSON.stringify(updatedEnvironment.platformBindings)).not.toContain(firstGeneratedValue);
    expect(JSON.stringify(retryOutcome)).not.toContain(firstGeneratedValue);
  });

  it('repairs a partial immutable write only with the identical derived value', async () => {
    useImmutableSecret();
    const { setEnvVars } = installAdapter({ failOnceFor: 'worker' });
    const firstPlan = await plan();
    const firstOutcome = await apply(firstPlan.planRunId);
    expect(firstOutcome).toMatchObject({ kind: 'executed', result: { success: false } });

    const firstCalls = generatedSecretCalls(setEnvVars);
    expect(firstCalls).toHaveLength(2);
    const generatedValue = firstCalls[0][2][SECRET_KEY];
    expect(firstCalls.map(([, , vars]) => vars[SECRET_KEY])).toEqual([
      generatedValue,
      generatedValue,
    ]);
    expect(parseDelegatedSecretBindings(
      new EnvironmentRepository().findByProjectAndName(project.id, 'production')!
    )).toEqual([]);

    const callsBeforeRetry = setEnvVars.mock.calls.length;
    const retryPlan = await plan();
    expect(retryPlan.actions.find((action) => action.id === `secret:${SECRET_KEY}`)).toMatchObject({
      type: 'update',
      metadata: {
        replacementPolicy: 'immutable',
        conflictsWith: [CONFLICT_KEY],
      },
    });
    expect(retryPlan.actions.find((action) => action.id === `secret:${SECRET_KEY}`))
      .not.toHaveProperty('requiresConfirm');

    const retryOutcome = await apply(retryPlan.planRunId);
    expect(retryOutcome).toMatchObject({ kind: 'executed', result: { success: true } });
    const retryCalls = generatedSecretCalls(setEnvVars, callsBeforeRetry);
    expect(retryCalls).toHaveLength(2);
    expect(retryCalls.map(([, , vars]) => vars[SECRET_KEY])).toEqual([
      generatedValue,
      generatedValue,
    ]);
    expect(parseDelegatedSecretBindings(
      new EnvironmentRepository().findByProjectAndName(project.id, 'production')!
    )).toEqual([
      expect.objectContaining({
        name: SECRET_KEY,
        valueHash: hashEnvValue(generatedValue),
        replacementPolicy: 'immutable',
        conflictsWith: [CONFLICT_KEY],
      }),
    ]);
  });

  it('blocks a persisted generated-secret rotation when its confirmation marker is stripped', async () => {
    const { setEnvVars } = installAdapter();
    const initialPlan = await plan();
    const initialOutcome = await apply(initialPlan.planRunId);
    expect(initialOutcome).toMatchObject({ kind: 'executed', result: { success: true } });

    const currentSpec = new SpecStore().get(project)!.spec;
    new SpecStore().replace(project, {
      ...currentSpec,
      secrets: {
        ...currentSpec.secrets,
        [SECRET_KEY]: {
          ...currentSpec.secrets[SECRET_KEY],
          generation: 2,
        },
      },
    });

    const rotationPlan = await plan();
    expect(rotationPlan.actions.find((action) => action.id === `secret:${SECRET_KEY}`))
      .toMatchObject({ type: 'update', requiresConfirm: true });

    const runRepository = new RunRepository();
    const storedPlan = runRepository.findById(rotationPlan.planRunId)!;
    const storedDocument = storedPlan.plan as Record<string, unknown> & { actions: PlanAction[] };
    runRepository.updatePlan(rotationPlan.planRunId, {
      ...storedDocument,
      actions: storedDocument.actions.map((action) => {
        if (action.id !== `secret:${SECRET_KEY}`) return action;
        const tampered = { ...action };
        delete tampered.requiresConfirm;
        return tampered;
      }),
    });

    const callsBeforeTamperedApply = setEnvVars.mock.calls.length;
    const actionId = `secret:${SECRET_KEY}`;
    const outcome = await apply(rotationPlan.planRunId, [actionId]);

    expect(outcome).toMatchObject({
      kind: 'executed',
      result: {
        success: false,
        receipts: expect.arrayContaining([
          expect.objectContaining({
            actionId: `secret:${SECRET_KEY}`,
            status: 'blocked',
            error: expect.stringContaining('confirmation'),
          }),
        ]),
      },
    });
    expect(setEnvVars.mock.calls).toHaveLength(callsBeforeTamperedApply);

    runRepository.updatePlan(rotationPlan.planRunId, storedDocument);
    const confirmedOutcome = await apply(rotationPlan.planRunId, [actionId]);
    expect(confirmedOutcome).toMatchObject({ kind: 'executed', result: { success: true } });
    expect(generatedSecretCalls(setEnvVars, callsBeforeTamperedApply)).toHaveLength(2);
  });

  it('records a matching live generated value without rewriting the provider', async () => {
    const { setEnvVars } = installAdapter();
    const currentSpec = new SpecStore().get(project)!.spec;
    const generatedValue = deriveHypervibeSecretValues(currentSpec, 'production')[SECRET_KEY];
    for (const serviceName of SERVICE_NAMES) {
      liveHashes.set(serviceName, hashEnvValue(generatedValue));
    }

    const planned = await plan();
    expect(planned.actions.find((action) => action.id === `secret:${SECRET_KEY}`)).toMatchObject({
      type: 'update',
      metadata: { bindingOnly: true },
    });

    const outcome = await apply(planned.planRunId);
    expect(outcome).toMatchObject({ kind: 'executed', result: { success: true } });
    if (outcome.kind !== 'executed' || !outcome.result.applyRunId) {
      throw new Error('Expected a successful binding-only apply');
    }
    expect(generatedSecretCalls(setEnvVars)).toEqual([]);
    expect(outcome.result.receipts.find(
      (receipt) => receipt.actionId === `secret:${SECRET_KEY}`
    )).toMatchObject({
      status: 'succeeded',
      data: {
        requestedCount: 2,
        appliedCount: 0,
        failedCount: 0,
        skippedCount: 2,
        bindingRecorded: true,
      },
    });
    expect(parseDelegatedSecretBindings(
      new EnvironmentRepository().findByProjectAndName(project.id, 'production')!
    )).toEqual([
      expect.objectContaining({
        name: SECRET_KEY,
        valueHash: hashEnvValue(generatedValue),
        applyRunId: outcome.result.applyRunId,
      }),
    ]);
    expect(JSON.stringify(outcome)).not.toContain(generatedValue);
  });

  it('fails the action when provider sync succeeds but binding persistence fails', async () => {
    const { setEnvVars } = installAdapter();
    const planned = await plan();
    const updatePlatformBindings = EnvironmentRepository.prototype.updatePlatformBindings;
    vi.spyOn(EnvironmentRepository.prototype, 'updatePlatformBindings').mockImplementation(function (
      this: EnvironmentRepository,
      id: string,
      bindings: Record<string, unknown>
    ) {
      if (Object.prototype.hasOwnProperty.call(bindings, 'delegatedEnvBindings')) return null;
      return updatePlatformBindings.call(this, id, bindings);
    });

    const outcome = await apply(planned.planRunId);
    expect(outcome).toMatchObject({ kind: 'executed', result: { success: false } });
    if (outcome.kind !== 'executed') throw new Error('Expected an executed apply result');
    expect(generatedSecretCalls(setEnvVars)).toHaveLength(2);
    expect(outcome.result.receipts.find(
      (receipt) => receipt.actionId === `secret:${SECRET_KEY}`
    )).toMatchObject({
      status: 'failed',
      message: `Synced ${SECRET_KEY}, but failed to record its accepted fingerprint`,
      data: {
        requestedCount: 2,
        appliedCount: 2,
        failedCount: 0,
        skippedCount: 0,
        bindingRecorded: false,
        failureStage: 'binding',
      },
    });
    expect(parseDelegatedSecretBindings(
      new EnvironmentRepository().findByProjectAndName(project.id, 'production')!
    )).toEqual([]);
  });

  it('replans a binding-only retry when repository export fails after SQLite persistence', async () => {
    const { setEnvVars } = installAdapter();
    const repoDir = path.join(tempDir, 'repo');
    const hypervibeDir = path.join(repoDir, '.hypervibe');
    const bindingsFile = path.join(hypervibeDir, 'bindings.json');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.mkdirSync(hypervibeDir, { recursive: true });
    fs.writeFileSync(path.join(hypervibeDir, 'spec.json'), JSON.stringify(new SpecStore().get(project)!.spec));
    const oldDisableRepoSpec = process.env.HYPERVIBE_DISABLE_REPO_SPEC;
    process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0';

    try {
      await runWithWorkspaceDirectories([repoDir], async () => {
        const planned = await plan();
        const malformed = '{"doNotOverwrite":"repository-owner-content",';
        setEnvVars.mockImplementation(async (
          _environment: Environment,
          service: Service,
          vars: Record<string, string>
        ) => {
          const value = vars[SECRET_KEY];
          if (value) {
            liveHashes.set(service.name, hashEnvValue(value));
            if (service.name === 'worker') {
              // Fail the derived repo export only after every provider secret
              // write has succeeded and the handler begins recording its
              // accepted local binding.
              fs.writeFileSync(bindingsFile, malformed, 'utf8');
            }
          }
          return { success: true, message: `Synced ${service.name}` };
        });

        const firstOutcome = await apply(planned.planRunId);
        expect(firstOutcome).toMatchObject({ kind: 'executed', result: { success: false } });
        if (firstOutcome.kind !== 'executed' || !firstOutcome.result.applyRunId) {
          throw new Error('Expected a failed generated-secret apply run');
        }
        expect(firstOutcome.result.receipts.find(
          (receipt) => receipt.actionId === `secret:${SECRET_KEY}`
        )).toMatchObject({
          status: 'failed',
          data: { bindingRecorded: false, failureStage: 'binding' },
        });
        expect(fs.readFileSync(bindingsFile, 'utf8')).toBe(malformed);

        const provisionalBinding = parseDelegatedSecretBindings(
          new EnvironmentRepository().findByProjectAndName(project.id, 'production')!
        );
        expect(provisionalBinding).toEqual([
          expect.objectContaining({
            name: SECRET_KEY,
            applyRunId: firstOutcome.result.applyRunId,
          }),
        ]);

        fs.rmSync(bindingsFile);
        const callsBeforeRetry = setEnvVars.mock.calls.length;
        const retryPlan = await plan();
        expect(retryPlan.actions.find((action) => action.id === `secret:${SECRET_KEY}`)).toMatchObject({
          type: 'update',
          metadata: { bindingOnly: true },
        });

        const retryOutcome = await apply(retryPlan.planRunId);
        expect(retryOutcome).toMatchObject({ kind: 'executed', result: { success: true } });
        expect(setEnvVars.mock.calls).toHaveLength(callsBeforeRetry);
        const exported = JSON.parse(fs.readFileSync(bindingsFile, 'utf8')) as {
          environments: Record<string, { platformBindings: Record<string, unknown> }>;
        };
        expect(exported.environments.production.platformBindings.delegatedEnvBindings).toBeUndefined();
        expect(parseDelegatedSecretBindings(
          new EnvironmentRepository().findByProjectAndName(project.id, 'production')!
        )).toEqual([
          expect.objectContaining({ name: SECRET_KEY, source: 'hypervibe-generated' }),
        ]);
      });
    } finally {
      if (oldDisableRepoSpec === undefined) delete process.env.HYPERVIBE_DISABLE_REPO_SPEC;
      else process.env.HYPERVIBE_DISABLE_REPO_SPEC = oldDisableRepoSpec;
    }
  });
});
