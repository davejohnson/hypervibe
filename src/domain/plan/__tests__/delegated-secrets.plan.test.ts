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
import { ComponentRepository } from '../../../adapters/db/repositories/component.repository.js';
import { SpecStore } from '../../spec/spec.store.js';
import { adapterFactory } from '../../services/adapter.factory.js';
import { getSecretStore } from '../../../adapters/secrets/secret-store.js';
import type { ObservedState } from '../../ports/observe.port.js';
import { createToolContext } from '../../../application/context.js';
import { executePlanApply } from '../../../application/apply-plan.js';
import { parseDelegatedSecretBindings } from '../../services/delegated-secret.service.js';
import { hashEnvValue } from '../../ports/observe.port.js';
import { PlanService } from '../plan.service.js';

beforeAll(() => { registerImperativeFixtureProvider('fixture-imperative'); });
afterAll(() => { unregisterImperativeFixtureProvider('fixture-imperative'); });

const FRIEND_KEY = 'sk-ant-api03-plan-secret';
const databaseRecoverySource = { provider: 'fixture-imperative', primaryExternalId: 'rail-postgres',
  providerScope: { projectId: 'rail-project', environmentId: 'rail-environment' },
  resourceIdentity: { volumeId: 'postgres-volume', volumeInstanceId: 'postgres-volume-instance' } };

function observed(serviceOverrides: Partial<ObservedState['services'][number]> = {}): ObservedState {
  return {
    provider: 'fixture-imperative',
    observedAt: new Date().toISOString(),
    projectExists: true,
    projectId: 'rail-project',
    environmentId: 'rail-environment',
    services: [{
      name: 'web',
      externalId: 'rail-service',
      workloadKind: 'web',
      customDomains: [],
      config: {},
      sourceState: 'disconnected',
      envVarKeys: [],
      envVarHashes: {},
      status: 'running',
      ...serviceOverrides,
    }],
    databases: [{
      provider: 'fixture-imperative',
      engine: 'postgres',
      externalId: 'rail-postgres',
      providerScope: { ...databaseRecoverySource.providerScope },
      name: 'Postgres',
      status: 'running',
    }],
    partial: false,
    warnings: [],
  };
}

function replaceWithHypervibeManagedSecrets(
  project: ReturnType<ProjectRepository['create']>,
  secretOverrides: Record<string, unknown> = {}
): void {
  new SpecStore().replace(project, {
    version: 1,
    project: project.name,
    secrets: {
      SESSION_SECRET: {
        ownership: 'hypervibe',
        generator: 'random-base64url-32-v1',
        environments: ['production'],
        ...secretOverrides,
      },
    },
    environments: {
      production: {
        hosting: { provider: 'fixture-imperative' },
        services: { web: {} },
        database: { provider: 'fixture-imperative' },
      },
    },
  });
}

describe('PlanService delegated secret inputs', () => {
  let tempDir: string;
  let project: ReturnType<ProjectRepository['create']>;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hypervibe-delegated-plan-'));
    SqliteAdapter.resetInstance();
    initializeDatabase(path.join(tempDir, 'hypervibe.db'));
    project = new ProjectRepository().create({ name: 'friend-app', defaultPlatform: 'fixture-imperative' });
    new SpecStore().replace(project, {
      version: 1,
      project: project.name,
      secrets: {
        ANTHROPIC_API_KEY: {
          principal: 'github:alice',
          environments: ['production'],
        },
      },
      environments: {
        production: {
          hosting: { provider: 'fixture-imperative' },
          services: { web: {} },
          database: { provider: 'fixture-imperative' },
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
        services: { web: { serviceId: 'rail-service' } },
        // Created databases record their committed primary identity.
        databaseTopology: { primary: { provider: 'fixture-imperative', externalId: 'rail-postgres' }, replicas: {} },
      },
    });
    new ServiceRepository().create({ projectId: project.id, name: 'web', buildConfig: {}, envVarSpec: {} });
    const environment = new EnvironmentRepository().findByProjectAndName(project.id, 'production')!;
    new ComponentRepository().create({
      environmentId: environment.id,
      type: 'postgres',
      externalId: 'rail-postgres',
      bindings: { provider: 'fixture-imperative', pluginName: 'Postgres', serviceId: 'rail-postgres',
        providerScope: { ...databaseRecoverySource.providerScope } },
    });
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({
      success: true,
      adapter: {
        name: 'fixture-imperative',
        capabilities: { supportsObserve: true },
        observe: vi.fn().mockResolvedValue(observed()),
      } as never,
    });
    // Secret reconciliation scenarios start with an existing protected database.
    // Supply provider-port evidence while exercising the real backup gates.
    vi.spyOn(adapterFactory, 'getDatabaseOperations').mockImplementation((...args) => adapterFactory.getDatabaseAdapter(...args));
    vi.spyOn(adapterFactory, 'getDatabaseAdapter').mockResolvedValue({ success: true,
      adapter: { name: 'fixture-imperative', observeRecoverySource: async () => databaseRecoverySource } as never });
  });

  afterEach(() => {
    delete process.env.FRIEND_ANTHROPIC_API_KEY;
    vi.restoreAllMocks();
    SqliteAdapter.resetInstance();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it.each(['missing', 'provided'] as const)(
    'defers %s delegated input during scope repair and resumes it in the next full plan', async input => {
      const environment = new EnvironmentRepository().findByProjectAndName(project.id, 'production')!;
      const components = new ComponentRepository();
      const component = components.findByEnvironmentAndType(environment.id, 'postgres')!;
      const { providerScope: _scope, ...legacyBindings } = component.bindings;
      components.update(component.id, { bindings: { ...legacyBindings, projectId: 'rail-project' } });
      const connection = new ConnectionRepository().create({
        provider: 'fixture-imperative',
        credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'railway-account-token' }),
      });
      new ConnectionRepository().updateStatus(connection.id, 'verified');
      process.env.FRIEND_ANTHROPIC_API_KEY = FRIEND_KEY;
      const options = { includeEnvFile: false,
        ...(input === 'provided' ? { secretRefs: { ANTHROPIC_API_KEY: 'env:FRIEND_ANTHROPIC_API_KEY' } } : {}) };
      const planner = new PlanService();

      // Synthetic provider-port evidence exercises the real plan/apply boundary;
      // native source verification is covered by the transport contract suite.
      const repair = await planner.plan(project, 'production', options);
      expect(repair).not.toHaveProperty('error');
      if ('error' in repair) throw new Error(repair.error);
      expect(repair.scope).toBe('database-bindings');
      expect(repair.actions).toHaveLength(1);
      expect(repair.actions[0]).toMatchObject({ requiresConfirm: true,
        metadata: { operation: 'databaseScopeBind', componentId: component.id } });
      expect(repair.inputRequired).toEqual([]);
      const repairDocument = new RunRepository().findById(repair.planRunId)!.plan;
      expect(repairDocument).not.toHaveProperty('inputRequired');
      expect(repairDocument).not.toHaveProperty('overrides');
      expect(JSON.stringify(repairDocument)).not.toContain(FRIEND_KEY);
      const currentSpec = new SpecStore().get(project)!;
      expect(await executePlanApply(createToolContext(), {
        project, spec: currentSpec.spec, specRevision: currentSpec.revision,
        planId: repair.planRunId, confirmActions: [repair.actions[0].id],
      })).toMatchObject({ kind: 'executed', result: { success: true, receipts: [
        { data: { applied: 1, skipped: 0, providerMutations: 0 } },
      ] } });
      expect(components.findById(component.id)?.bindings.providerScope)
        .toEqual(databaseRecoverySource.providerScope);

      const resumed = await planner.plan(project, 'production', options);
      expect(resumed).not.toHaveProperty('error');
      if ('error' in resumed) throw new Error(resumed.error);
      expect(resumed.scope).toBe('full');
      expect(resumed.actions.some(action => action.metadata?.operation === 'databaseScopeBind')).toBe(false);
      const resumedDocument = new RunRepository().findById(resumed.planRunId)!.plan as Record<string, unknown>;
      if (input === 'missing') {
        expect(resumed.inputRequired).toEqual([
          expect.objectContaining({ key: 'ANTHROPIC_API_KEY', principal: 'github:alice' }),
        ]);
        expect(resumedDocument.inputRequired).toEqual(resumed.inputRequired);
        expect(resumedDocument.overrides).toBeUndefined();
      } else {
        expect(resumed.inputRequired).toEqual([]);
        expect(resumed.actions.find(action => action.id === 'secret:ANTHROPIC_API_KEY'))
          .toMatchObject({ type: 'update', metadata: { inputProvided: true, services: ['web'] } });
        const overrides = resumedDocument.overrides as Record<string, unknown>;
        expect(getSecretStore().decryptObject(overrides.delegatedSecretVarsEncrypted as string))
          .toEqual({ ANTHROPIC_API_KEY: FRIEND_KEY });
        expect(JSON.stringify(resumedDocument)).not.toContain(FRIEND_KEY);
      }
    }
  );

  it('persists an inspectable but non-executable plan when required input is absent', async () => {
    const envFile = path.join(tempDir, '.env');
    fs.writeFileSync(envFile, 'ANTHROPIC_API_KEY=\n', 'utf8');
    const result = await new PlanService().plan(project, 'production', { envFile });
    expect(result).not.toHaveProperty('error');
    const plan = result as Exclude<typeof result, { error: string }>;
    expect(plan.inputRequired).toEqual([
      expect.objectContaining({ key: 'ANTHROPIC_API_KEY', principal: 'github:alice' }),
    ]);

    const document = new RunRepository().findById(plan.planRunId)!.plan as Record<string, unknown>;
    expect(document.inputRequired).toEqual(plan.inputRequired);
    expect(document.overrides).toBeUndefined();

    const currentSpec = new SpecStore().get(project)!;
    const outcome = await executePlanApply(createToolContext(), {
      project,
      spec: currentSpec.spec,
      specRevision: currentSpec.revision,
      planId: plan.planRunId,
      confirmActions: [],
    });
    expect(outcome).toEqual({
      kind: 'input_required',
      envName: 'production',
      requirements: plan.inputRequired,
    });
    expect(new RunRepository().findByEnvironmentId(
      new EnvironmentRepository().findByProjectAndName(project.id, 'production')!.id
    ).filter((run) => run.type === 'apply')).toEqual([]);
  });

  it('resolves a safe reference, encrypts the value, and includes it in env drift', async () => {
    process.env.FRIEND_ANTHROPIC_API_KEY = FRIEND_KEY;
    const result = await new PlanService().plan(project, 'production', {
      includeEnvFile: false,
      secretRefs: { ANTHROPIC_API_KEY: 'env:FRIEND_ANTHROPIC_API_KEY' },
    });
    expect(result).not.toHaveProperty('error');
    const plan = result as Exclude<typeof result, { error: string }>;
    expect(plan.inputRequired).toEqual([]);
    expect(plan.actions.find((action) => action.id === 'secret:ANTHROPIC_API_KEY')).toMatchObject({
      type: 'update',
      metadata: { inputProvided: true, services: ['web'] },
    });
    expect(plan.actions.find((action) => action.id === 'service:web')?.diff).toContainEqual({
      field: 'env:ANTHROPIC_API_KEY',
    });

    const document = new RunRepository().findById(plan.planRunId)!.plan as Record<string, unknown>;
    const serialized = JSON.stringify(document);
    expect(serialized).not.toContain(FRIEND_KEY);
    expect(serialized).not.toContain('FRIEND_ANTHROPIC_API_KEY');
    const overrides = document.overrides as Record<string, unknown>;
    expect(overrides.delegatedSecretKeys).toEqual(['ANTHROPIC_API_KEY']);
    expect(getSecretStore().decryptObject(overrides.delegatedSecretVarsEncrypted as string)).toEqual({
      ANTHROPIC_API_KEY: FRIEND_KEY,
    });
  });

  it('injects the resolved value to recover a failed service and records only its accepted hash', async () => {
    process.env.FRIEND_ANTHROPIC_API_KEY = FRIEND_KEY;
    const connection = new ConnectionRepository().create({
      provider: 'fixture-imperative',
      credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'railway-account-token' }),
    });
    new ConnectionRepository().updateStatus(connection.id, 'verified');
    const setEnvVars = vi.fn(async () => ({ success: true, message: 'synced' }));
    const deploy = vi.fn(async () => ({
      serviceId: 'rail-service',
      externalId: 'rail-service',
      status: 'deployed' as const,
      receipt: { success: true, message: 'deployed' },
    }));
    const adapter = {
      name: 'fixture-imperative',
      capabilities: {
        supportedBuilders: ['nixpacks'],
        supportedComponents: ['postgres'],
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
      observe: vi.fn().mockResolvedValue(observed({ status: 'failed' })),
      setEnvVars,
      deploy,
    };
    vi.mocked(adapterFactory.getProviderAdapter).mockResolvedValue({ success: true, adapter } as never);
    vi.spyOn(adapterFactory, 'getHostingAdapter').mockResolvedValue({ success: true, adapter } as never);
    const provision = vi.fn();
    vi.mocked(adapterFactory.getDatabaseAdapter).mockResolvedValue({
      success: true,
      adapter: { name: 'fixture-imperative', provision, observeRecoverySource: async () => databaseRecoverySource },
    } as never);

    const planned = await new PlanService().plan(project, 'production', {
      includeEnvFile: false,
      secretRefs: { ANTHROPIC_API_KEY: 'env:FRIEND_ANTHROPIC_API_KEY' },
    });
    expect(planned).not.toHaveProperty('error');
    const plan = planned as Exclude<typeof planned, { error: string }>;
    expect(plan.actions.find((action) => action.id === 'service:web')).toMatchObject({
      type: 'update',
      metadata: { observedStatus: 'failed' },
    });
    expect(plan.actions.find((action) => action.id === 'service:web')?.metadata)
      .not.toHaveProperty('blockedReason');
    const currentSpec = new SpecStore().get(project)!;
    const outcome = await executePlanApply(createToolContext(), {
      project,
      spec: currentSpec.spec,
      specRevision: currentSpec.revision,
      planId: plan.planRunId,
      confirmActions: [],
    });

    expect(outcome).toMatchObject({ kind: 'executed', result: { success: true } });
    expect(setEnvVars).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ name: 'web' }),
      expect.objectContaining({ ANTHROPIC_API_KEY: FRIEND_KEY })
    );
    expect(deploy).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'web' }),
      expect.anything(),
      expect.not.objectContaining({ ANTHROPIC_API_KEY: FRIEND_KEY })
    );
    expect(provision).not.toHaveBeenCalled();
    const updatedEnvironment = new EnvironmentRepository().findByProjectAndName(project.id, 'production')!;
    expect(parseDelegatedSecretBindings(updatedEnvironment)).toEqual([
      expect.objectContaining({
        name: 'ANTHROPIC_API_KEY',
        principal: 'github:alice',
        valueHash: hashEnvValue(FRIEND_KEY),
      }),
    ]);
    expect(JSON.stringify(updatedEnvironment.platformBindings)).not.toContain(FRIEND_KEY);
  });

  it('rejects attempts to supply a delegated value through ordinary envVars', async () => {
    const result = await new PlanService().plan(project, 'production', {
      includeEnvFile: false,
      envVarOverrides: { ANTHROPIC_API_KEY: FRIEND_KEY },
    });
    expect(result).toMatchObject({ error: expect.stringContaining('Use secretRefs') });
  });

  it('derives, plans, and encrypts Hypervibe-owned values without asking for input', async () => {
    replaceWithHypervibeManagedSecrets(project);

    const result = await new PlanService().plan(project, 'production', {
      includeEnvFile: false,
    });

    expect(result).not.toHaveProperty('error');
    const plan = result as Exclude<typeof result, { error: string }>;
    expect(plan.inputRequired).toEqual([]);
    expect(plan.actions.find((action) => action.id === 'secret:SESSION_SECRET')).toMatchObject({
      type: 'update',
      dependsOn: ['service:web'],
      metadata: {
        ownership: 'hypervibe',
        principal: 'hypervibe',
        generator: 'random-base64url-32-v1',
        generation: 1,
        inputProvided: false,
        valuePrepared: true,
        services: ['web'],
      },
    });
    expect(plan.actions.find((action) => action.id === 'service:web')?.diff?.map((entry) => entry.field))
      .toEqual(expect.arrayContaining(['env:SESSION_SECRET']));

    const document = new RunRepository().findById(plan.planRunId)!.plan as Record<string, unknown>;
    const overrides = document.overrides as Record<string, unknown>;
    expect(overrides.delegatedSecretKeys).toEqual(['SESSION_SECRET']);
    const decrypted = getSecretStore().decryptObject<Record<string, unknown>>(
      overrides.delegatedSecretVarsEncrypted as string
    );
    const sessionSecret = decrypted.SESSION_SECRET;
    const sessionContractIsValid = typeof sessionSecret === 'string'
      && /^[A-Za-z0-9_-]{43}$/.test(sessionSecret)
      && Buffer.from(sessionSecret, 'base64url').length === 32;
    expect(sessionContractIsValid).toBe(true);
    const serialized = JSON.stringify(document);
    const serializedContainsGeneratedValue = Object.values(decrypted)
      .some((value) => typeof value === 'string' && serialized.includes(value));
    expect(serializedContainsGeneratedValue).toBe(false);
  });

  it('rejects user input for Hypervibe-owned slots before resolving references or saving a plan', async () => {
    replaceWithHypervibeManagedSecrets(project);
    const environment = new EnvironmentRepository().findByProjectAndName(project.id, 'production')!;
    const runsBefore = new RunRepository().findByEnvironmentId(environment.id).length;

    const result = await new PlanService().plan(project, 'production', {
      includeEnvFile: false,
      secretRefs: { SESSION_SECRET: 'env:THIS_REFERENCE_MUST_NOT_BE_READ' },
    });

    expect(result).toMatchObject({
      error: expect.stringContaining('secretRefs cannot supply Hypervibe-owned secret keys: SESSION_SECRET'),
    });
    expect(new RunRepository().findByEnvironmentId(environment.id)).toHaveLength(runsBefore);
  });

  it('reserves Hypervibe-owned slots from ordinary env overrides and env files', async () => {
    replaceWithHypervibeManagedSecrets(project);

    const overrideResult = await new PlanService().plan(project, 'production', {
      includeEnvFile: false,
      envVarOverrides: { SESSION_SECRET: 'caller-selected-value' },
    });
    expect(overrideResult).toMatchObject({
      error: expect.stringContaining('Managed secret keys cannot be passed through envVars: SESSION_SECRET'),
    });

    const envFile = path.join(tempDir, '.env.production');
    fs.writeFileSync(envFile, 'PUBLIC_LABEL=friend\nSESSION_SECRET=caller-selected-value\n', 'utf8');
    const fileResult = await new PlanService().plan(project, 'production', { envFile });
    expect(fileResult).not.toHaveProperty('error');
    const plan = fileResult as Exclude<typeof fileResult, { error: string }>;
    const document = new RunRepository().findById(plan.planRunId)!.plan as Record<string, unknown>;
    const overrides = document.overrides as Record<string, unknown>;
    expect(overrides.envFileKeys).toEqual(['PUBLIC_LABEL']);
    expect(overrides.delegatedSecretKeys).toEqual(['SESSION_SECRET']);
    expect(JSON.stringify(document).includes('caller-selected-value')).toBe(false);
  });

  it('reserves immutable conflict keys from ordinary overrides and deploy env files', async () => {
    replaceWithHypervibeManagedSecrets(project, {
      replacementPolicy: 'immutable',
      conflictsWith: ['LEGACY_SESSION_SECRET'],
    });

    const overrideResult = await new PlanService().plan(project, 'production', {
      includeEnvFile: false,
      envVarOverrides: { LEGACY_SESSION_SECRET: 'legacy-value' },
    });
    expect(overrideResult).toMatchObject({
      error: expect.stringContaining('Managed secret keys cannot be passed through envVars: LEGACY_SESSION_SECRET'),
    });

    const envFile = path.join(tempDir, '.env.production');
    fs.writeFileSync(envFile, 'PUBLIC_LABEL=friend\nLEGACY_SESSION_SECRET=legacy-value\n', 'utf8');
    const fileResult = await new PlanService().plan(project, 'production', { envFile });
    expect(fileResult).not.toHaveProperty('error');
    const plan = fileResult as Exclude<typeof fileResult, { error: string }>;
    const document = new RunRepository().findById(plan.planRunId)!.plan as Record<string, unknown>;
    const overrides = document.overrides as Record<string, unknown>;
    expect(overrides.envFileKeys).toEqual(['PUBLIC_LABEL']);
    expect(JSON.stringify(document)).not.toContain('legacy-value');
  });

  it('rejects immutable conflicts owned by another runtime subsystem', async () => {
    replaceWithHypervibeManagedSecrets(project, {
      replacementPolicy: 'immutable',
      conflictsWith: ['DATABASE_URL'],
    });
    const environment = new EnvironmentRepository().findByProjectAndName(project.id, 'production')!;
    const runsBefore = new RunRepository().findByEnvironmentId(environment.id).length;

    const result = await new PlanService().plan(project, 'production', {
      includeEnvFile: false,
    });

    expect(result).toMatchObject({
      error: expect.stringContaining(
        'Immutable generated-secret conflict keys cannot also be managed runtime variables: DATABASE_URL'
      ),
    });
    expect(new RunRepository().findByEnvironmentId(environment.id)).toHaveLength(runsBefore);
  });

  it('returns a planning error without saving a run when generated-secret safety is unknown', async () => {
    replaceWithHypervibeManagedSecrets(project);
    vi.mocked(adapterFactory.getProviderAdapter).mockResolvedValue({
      success: true,
      adapter: {
        name: 'fixture-imperative',
        capabilities: { supportsObserve: false },
      } as never,
    });
    const environment = new EnvironmentRepository().findByProjectAndName(project.id, 'production')!;
    const runsBefore = new RunRepository().findByEnvironmentId(environment.id).length;

    const result = await new PlanService().plan(project, 'production', {
      includeEnvFile: false,
    });

    expect(result).toMatchObject({
      error: expect.stringContaining('Hypervibe cannot safely plan its managed secrets'),
    });
    expect((result as { error: string }).error).toContain('SESSION_SECRET');
    expect((result as { error: string }).error).toContain('No plan was saved or provider mutation authorized');
    expect(new RunRepository().findByEnvironmentId(environment.id)).toHaveLength(runsBefore);
  });

  it('defers generated secrets through namespace creation and plans them after service creation on fresh observation', async () => {
    new SpecStore().replace(project, {
      version: 1,
      project: project.name,
      secrets: {
        SESSION_SECRET: {
          ownership: 'hypervibe',
          generator: 'random-base64url-32-v1',
          environments: ['staging'],
        },
      },
      environments: {
        production: {
          hosting: { provider: 'fixture-imperative' },
          services: { web: {} },
          database: { provider: 'fixture-imperative' },
        },
        staging: {
          hosting: { provider: 'fixture-imperative' },
          services: { web: {} },
        },
      },
    });
    const observe = vi.fn().mockResolvedValue({
      provider: 'fixture-imperative',
      observedAt: new Date().toISOString(),
      projectExists: true,
      projectId: 'rail-project',
      services: [],
      databases: [],
      completeness: {
        project: 'complete',
        environment: 'complete',
        services: 'unknown',
        databases: 'unknown',
      },
      partial: true,
      warnings: ['Could not resolve Railway environment for "staging"'],
    });
    vi.mocked(adapterFactory.getProviderAdapter).mockResolvedValue({
      success: true,
      adapter: {
        name: 'fixture-imperative',
        capabilities: { supportsObserve: true },
        observe,
      } as never,
    });
    const ensureEnvironment = vi.fn(async () => ({
      success: true,
      message: 'Created staging',
      data: { projectId: 'rail-project', environmentId: 'rail-staging', created: true },
    }));
    const setEnvVars = vi.fn();
    const deploy = vi.fn();
    vi.spyOn(adapterFactory, 'getHostingAdapter').mockResolvedValue({
      success: true,
      adapter: { name: 'fixture-imperative', capabilities: { supportsObserve: true }, observe,
        ensureEnvironment, setEnvVars, deploy } as never,
    });
    const connection = new ConnectionRepository().create({
      provider: 'fixture-imperative',
      credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'railway-account-token' }),
    });
    new ConnectionRepository().updateStatus(connection.id, 'verified');

    const result = await new PlanService().plan(project, 'staging', {
      includeEnvFile: false,
    });

    expect(result).not.toHaveProperty('error');
    const plan = result as Exclude<typeof result, { error: string }>;
    expect(plan.scope).toBe('hosting-bindings');
    expect(plan.actions.map(action => action.id)).toEqual(['environment:staging']);
    expect(plan.inputRequired).toEqual([]);
    expect(plan.actions.find((action) => action.id === 'environment:staging')).toMatchObject({
      type: 'create',
      metadata: { operation: 'hostingEnvironmentEnsure' },
    });
    expect(new RunRepository().findById(plan.planRunId)!.plan).not.toHaveProperty('overrides');
    const currentSpec = new SpecStore().get(project)!;
    expect(await executePlanApply(createToolContext(), {
      project, spec: currentSpec.spec, specRevision: currentSpec.revision,
      planId: plan.planRunId, confirmActions: [], alwaysRunBootstrap: true,
    })).toMatchObject({
      kind: 'executed', result: { success: false, receipts: [
        expect.objectContaining({ actionId: 'environment:staging', status: 'pending' }),
      ] },
    });
    expect(ensureEnvironment).toHaveBeenCalledOnce();
    expect(deploy).not.toHaveBeenCalled();
    expect(setEnvVars).not.toHaveBeenCalled();
    const staging = new EnvironmentRepository().findByProjectAndName(project.id, 'staging')!;
    expect(staging.platformBindings).toMatchObject({ projectId: 'rail-project', environmentId: 'rail-staging' });
    expect(parseDelegatedSecretBindings(staging)).toEqual([]);

    // Fresh provider evidence now confirms the exact namespace and absent services.
    observe.mockResolvedValue({
      provider: 'fixture-imperative', observedAt: new Date().toISOString(), projectExists: true,
      projectId: 'rail-project', environmentId: 'rail-staging', services: [], databases: [],
      completeness: { project: 'complete', environment: 'complete', services: 'complete', databases: 'complete' },
      partial: false, warnings: [],
    });
    const resumed = await new PlanService().plan(project, 'staging', { includeEnvFile: false });
    if ('error' in resumed) throw new Error(resumed.error);
    expect(observe).toHaveBeenLastCalledWith(expect.objectContaining({
      platformBindings: expect.objectContaining({ environmentId: 'rail-staging' }),
    }), expect.any(Object));
    expect(resumed.scope).toBe('full');
    expect(resumed.inputRequired).toEqual([]);
    expect(resumed.actions.find(action => action.id === 'environment:staging')).toBeUndefined();
    expect(resumed.actions.find(action => action.id === 'service:web')).toMatchObject({ type: 'create' });
    expect(resumed.actions.find((action) => action.id === 'secret:SESSION_SECRET')).toMatchObject({
      type: 'update',
      verified: true,
      dependsOn: expect.arrayContaining(['service:web']),
    });

    const document = new RunRepository().findById(resumed.planRunId)!.plan as Record<string, unknown>;
    const overrides = document.overrides as Record<string, unknown>;
    expect(overrides.delegatedSecretKeys).toEqual(['SESSION_SECRET']);
    const encrypted = overrides.delegatedSecretVarsEncrypted as string;
    const generatedValue = getSecretStore().decryptObject<Record<string, string>>(encrypted).SESSION_SECRET;
    expect(generatedValue).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify(document)).not.toContain(generatedValue);
    expect(setEnvVars).not.toHaveBeenCalled();
  });
});
