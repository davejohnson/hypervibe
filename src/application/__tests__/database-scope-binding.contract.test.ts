import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import '../providers.js';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { createCommandContext, type CommandContext } from '../context.js';
import { createCommandRegistry } from '../commands.js';
import { AdapterFactory } from '../../domain/services/adapter.factory.js';
import { PlanService, type PlanOptions } from '../../domain/plan/plan.service.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { executePlanApply } from '../apply-plan.js';
import { applyDatabaseScopeBinding } from '../apply-database-scope-binding.js';
import { planDatabaseScopeBinding } from '../../domain/services/database-scope-binding.service.js';
import { planRunDocumentSchema } from '../../domain/plan/converge.executor.js';
import { resolvePlanActionAuthority } from '../../domain/plan/action-authority.js';
import { providerRegistry } from '../../domain/registry/provider.registry.js';
import { projectRecoveryDatabases } from '../../domain/services/recovery-database-bindings.js';
import { createUnresolvedDatabaseMutation } from '../../domain/ports/database.port.js';
import { EnvironmentRepository } from '../../adapters/db/repositories/environment.repository.js';
import { diffEnvironment } from '../../domain/plan/diff.engine.js';
import { createRailwayDatabaseAdapter } from '../../adapters/providers/railway/railway-database.factory.js';
import { railwayHttpFixture, projectId, stagingId } from '../../adapters/providers/railway/__tests__/railway-http.fixture.js';

// Real SQLite and graphql-request against the pinned official Railway SDL.
// Synthetic scope/volume state, not a recording or live provider certification.
describe('reviewed legacy database scope binding', () => {
  let directory: string;
  let ctx: CommandContext;
  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), 'hv-database-scope-'));
    vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '1');
    SqliteAdapter.resetInstance();
    SqliteAdapter.getInstance(path.join(directory, 'state.db')).migrate();
    ctx = createCommandContext();
  });
  afterEach(() => {
    vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
    SqliteAdapter.resetInstance(); rmSync(directory, { recursive: true, force: true });
  });

  async function fixture(options: Parameters<typeof railwayHttpFixture>[0] = {}, credentialAliases = false, backupMode: 'daily' | 'disabled' = 'daily') {
    const http = await railwayHttpFixture(options);
    const nativeService = http.addService('staging-postgres', 'postgres', stagingId);
    Object.assign(nativeService.instances.get(stagingId)!, { source: { image: 'ghcr.io/railwayapp-templates/postgres-ssl:16' },
      latestDeployment: { id: 'database-deployment', status: 'SUCCESS', createdAt: '2026-10-01T00:00:00Z' } });
    const volume = http.addVolume('staging-postgres', stagingId, '/var/lib/postgresql/data');
    http.variables.set(`staging-postgres/${stagingId}`, { PGDATA: '/var/lib/postgresql/data/pgdata',
    DATABASE_URL: 'postgresql://synthetic:private@database.railway.internal/postgres' });
    http.backupSchedules.set(String(volume.instance.id), [{ id: 'daily', kind: 'DAILY', name: 'Daily',
      cron: '0 0 * * *', retentionSeconds: 6 * 86400, createdAt: '2026-10-01T00:00:00Z' }]);
    if (backupMode === 'disabled') http.backupSchedules.clear();
    const project = ctx.repos.projects.create({ name: 'legacy-scope', defaultPlatform: 'railway' });
    const spec = projectSpecSchema.parse({ version: 1, project: project.name,
      runtime: { kind: 'node', version: '24', installCommand: 'npm ci --omit=dev' },
      environments: { staging: { hosting: { provider: 'railway' }, services: { web: {} },
        backups: backupMode === 'disabled' ? { mode: 'disabled', reason: 'Daily backups are not wanted for staging.' } : { mode: 'daily' },
        database: { provider: 'railway', ...(credentialAliases ? { credentialAliases: { mode: 'issuer-references' } } : {}) },
        email: { enabled: false }, envVars: {} } } });
    const stored = new SpecStore().replace(project, spec);
    const checkpoints = { preserved: { source: { provider: 'railway', primaryExternalId: 'staging-postgres',
      providerScope: { projectId, environmentId: stagingId }, resourceIdentity: { volumeId: volume.id, volumeInstanceId: String(volume.instance.id) } },
      label: 'historical-checkpoint', beforeBackupIds: [], beforeBackupExternalIds: [], requestStartedAt: '2026-10-01T00:00:00Z',
      state: 'unknown', acknowledged: true, operationId: 'preserved-operation' } };
    const environment = ctx.repos.environments.create({ projectId: project.id, name: 'staging', platformBindings: {
      provider: 'railway', projectId, environmentId: stagingId, appliedSpecHash: 'unchanged-release',
      databaseCheckpoints: checkpoints,
    } });
    const component = ctx.repos.components.create({ environmentId: environment.id, type: 'postgres', externalId: 'staging-postgres',
      bindings: { provider: 'railway', resourceKind: 'service', projectId, environmentId: stagingId, pluginName: 'postgres', directUrlVariable: 'DATABASE_URL',
        connectionUrl: 'postgres://synthetic:private@database.internal/app',
        resilience: { checkpoints } } });
    const service = ctx.repos.services.create({ projectId: project.id, name: 'web',
      buildConfig: { startCommand: 'npm start' }, envVarSpec: { required: ['PRESERVED'] } });
    const database = createRailwayDatabaseAdapter({ hostingAdapter: http.adapter, envRepo: ctx.repos.environments });
    vi.spyOn(AdapterFactory.prototype, 'getProviderAdapter').mockResolvedValue({ success: true, adapter: http.adapter });
    vi.spyOn(AdapterFactory.prototype, 'getDatabaseOperations').mockResolvedValue({ success: true, adapter: database });
    vi.spyOn(AdapterFactory.prototype, 'getDatabaseAdapter').mockResolvedValue({ success: true, adapter: database });
    vi.spyOn(AdapterFactory.prototype, 'getStorageAdapter').mockResolvedValue({ success: false, error: 'Unrelated archive is not configured' });
    vi.spyOn(PlanService.prototype, 'providerPreflight').mockReturnValue([]);
    vi.spyOn(PlanService.prototype, 'preflight').mockReturnValue([]);
    const planner = new PlanService();
    const plan = (options: PlanOptions = {}) => planner.plan(project, 'staging', { includeEnvFile: false, ...options });
    const context = () => ({ project, spec: spec.environments.staging,
      environment: ctx.repos.environments.findById(environment.id)!,
      components: ctx.repos.components.findByEnvironmentId(environment.id), adapterFactory: ctx.adapterFactory, databaseBindings: ctx.repos.components });
    return { http, volume, project, spec, stored, environment, component, service, database, plan, context };
  }

  it.each(['daily', 'disabled'] as const)('repairs scope locally and preserves accepted state with %s backups', async backupMode => {
    const f = await fixture({}, false, backupMode);
    const result = await f.plan();
    expect(result).not.toHaveProperty('error');
    if ('error' in result) throw new Error(result.error);
    expect(result.scope).toBe('database-bindings');
    expect(result.actions).toHaveLength(1);
    expect(result.actions[0]).toMatchObject({ type: 'update', requiresConfirm: true,
      resource: { kind: 'database', provider: 'railway', name: 'postgres' },
      metadata: { operation: 'databaseScopeBind', componentId: f.component.id, source: {
        provider: 'railway', primaryExternalId: f.component.externalId, providerScope: { projectId, environmentId: stagingId },
        resourceIdentity: { volumeId: f.volume.id, volumeInstanceId: f.volume.instance.id },
      } } });
    expect(result.actions[0].reason).toContain('find this database during recovery');
    expect(result.actions[0].reason).toContain('.hypervibe/bindings.json');
    expect(JSON.stringify(result)).not.toContain('synthetic:private');
    expect(ctx.repos.components.findById(f.component.id)).toEqual(f.component);
    expect(await executePlanApply(ctx, { project: f.project, spec: f.spec, specRevision: result.specRevision,
      planId: result.planRunId, confirmActions: [result.actions[0].id], alwaysRunBootstrap: true }))
      .toMatchObject({ kind: 'executed', result: { success: true, receipts: [
        { data: { applied: 1, skipped: 0, providerMutations: 0 } },
      ] } });
    expect(ctx.repos.components.findById(f.component.id)?.bindings).toEqual({ ...f.component.bindings,
      providerScope: { projectId, environmentId: stagingId } });
    // The verified identity is also committed for hosted inspection; nothing else in the environment changes.
    const { databaseTopology, ...unchangedBindings } = ctx.repos.environments.findById(f.environment.id)!.platformBindings;
    expect(databaseTopology).toEqual({ primary: { provider: 'railway', externalId: f.component.externalId }, replicas: {} });
    expect(unchangedBindings).toEqual(f.environment.platformBindings);
    expect(ctx.repos.services.findById(f.service.id)).toEqual(f.service);
    expect(new SpecStore().get(f.project)?.revision).toBe(result.specRevision);
    expect(new SpecStore().get(f.project)?.spec).toEqual(f.spec);
    expect(projectRecoveryDatabases(ctx.repos.components.findByEnvironmentId(f.environment.id), f.environment.id))
      .toEqual(projectRecoveryDatabases([f.component], f.environment.id));
    const current = f.context();
    const observation = await new PlanService().observeEnvironment(f.project, current.environment, current.spec);
    const next = diffEnvironment({ spec: current.spec, envName: 'staging', observed: observation.observed,
      local: { projectExists: true, environmentExists: true, components: current.components,
        services: [f.service], bindings: current.environment.platformBindings } });
    expect(next.actions.find(action => action.resource.kind === 'database')).toMatchObject({ type: 'noop' });
    expect(f.http.mutations).toEqual([]);
    expect(f.http.contractErrors).toEqual([]);
    expect(f.http.backupSchedules.size).toBe(backupMode === 'disabled' ? 0 : 1);
  });

  it.each(['missing', 'provided'] as const)('normalizes legacy scope, repairs aliases and resumes %s deployment input', async input => {
    const f = await fixture({ renderVariableReferences: true }, true);
    const { directUrlVariable: _direct, ...legacyBindings } = f.component.bindings;
    ctx.repos.components.update(f.component.id, { bindings: { ...legacyBindings, providerScope: { projectId } } });
    f.spec = projectSpecSchema.parse({ ...f.spec, secrets: {
      ANTHROPIC_API_KEY: { principal: 'github:tester', environments: ['staging'] },
    } });
    new SpecStore().replace(f.project, f.spec);
    vi.stubEnv('ALIAS_TEST_DELEGATED', 'synthetic-delegated-secret');
    const options = { envVarOverrides: { FEATURE_FLAG: 'reviewed' },
      ...(input === 'provided' ? { secretRefs: { ANTHROPIC_API_KEY: 'env:ALIAS_TEST_DELEGATED' } } : {}) };
    f.http.variables.set(`staging-postgres/${stagingId}`, { PGDATA: '/var/lib/postgresql/data/pgdata', POSTGRES_PASSWORD: 'synthetic-current',
      PGPASSWORD: 'synthetic-previous', DATABASE_URL: 'postgresql://postgres:synthetic-previous@database.internal:5432/postgres' });
    const bindingPlan = await f.plan(options);
    if ('error' in bindingPlan) throw new Error(bindingPlan.error);
    expect(bindingPlan.scope).toBe('database-bindings');
    expect(bindingPlan.actions).toHaveLength(1);
    expect(bindingPlan.actions[0].reason).toContain('DATABASE_URL holds this database’s address');
    expect(bindingPlan.actions[0].reason).toContain('find this database during recovery');
    const bindingDocument = ctx.repos.runs.findById(bindingPlan.planRunId)!.plan;
    expect(bindingDocument).not.toHaveProperty('overrides');
    expect(bindingDocument).not.toHaveProperty('inputRequired');
    expect(JSON.stringify(bindingDocument)).not.toContain('synthetic-delegated-secret');
    expect(await executePlanApply(ctx, { project: f.project, spec: f.spec, specRevision: bindingPlan.specRevision,
      planId: bindingPlan.planRunId, confirmActions: [bindingPlan.actions[0].id] }))
      .toMatchObject({ kind: 'executed', result: { success: true } });
    expect(f.http.mutations).toEqual([]);
    expect(ctx.repos.components.findById(f.component.id)?.bindings.providerScope).toEqual({ projectId, environmentId: stagingId });
    expect(ctx.repos.components.findById(f.component.id)?.bindings.directUrlVariable).toBe('DATABASE_URL');
    const aliases = await f.plan(options);
    if ('error' in aliases) throw new Error(aliases.error);
    expect(aliases.scope).toBe('database-credential-aliases');
    expect(aliases.blocked).toEqual([]);
    expect(aliases.actions).toHaveLength(1);
    const aliasDocument = ctx.repos.runs.findById(aliases.planRunId)!.plan as Record<string, any>;
    expect(Object.keys(aliasDocument.overrides)).toEqual(['databaseCredentialAliasesEncrypted']);
    expect(aliasDocument).not.toHaveProperty('inputRequired');
    expect(await executePlanApply(ctx, { project: f.project, spec: f.spec, specRevision: aliases.specRevision,
      planId: aliases.planRunId, confirmActions: [aliases.actions[0].id] }))
      .toMatchObject({ kind: 'executed', result: { success: true } });
    expect(f.http.mutations).toHaveLength(1);
    expect(f.http.mutations[0]).toMatchObject({ field: 'variableCollectionUpsert', args: { input: { skipDeploys: true, replace: false } } });
    const resumed = await f.plan(options);
    if ('error' in resumed) throw new Error(resumed.error);
    const resumedDocument = ctx.repos.runs.findById(resumed.planRunId)!.plan as Record<string, any>;
    // Identity/alias repair resumes the same deployment input contract regardless
    // of optional backup policy; backup health belongs to explicit diagnostics.
    expect(resumed.scope).toBe('full');
    expect(resumed).not.toHaveProperty('backupReadiness');
    expect(resumed).not.toHaveProperty('backupCoverage');
    expect(resumedDocument).not.toHaveProperty('backupReadiness');
    expect(resumedDocument).not.toHaveProperty('backupCoverage');
    expect(getSecretStore().decryptObject(resumedDocument.overrides.envVarsEncrypted)).toEqual({ FEATURE_FLAG: 'reviewed' });
    if (input === 'missing') {
      expect(resumed.inputRequired).toContainEqual(expect.objectContaining({ key: 'ANTHROPIC_API_KEY' }));
    } else {
      expect(resumed.inputRequired).toEqual([]);
      expect(getSecretStore().decryptObject(resumedDocument.overrides.delegatedSecretVarsEncrypted))
        .toEqual({ ANTHROPIC_API_KEY: 'synthetic-delegated-secret' });
    }
    expect(f.http.mutations).toHaveLength(1);
    expect(f.http.contractErrors).toEqual([]);
  });

  it.each([
    ['hv_plan', 'absent'], ['hv_status', 'absent'], ['hv_plan', 'partial'], ['hv_status', 'partial'],
  ] as const)('%s directs a user with %s database scope to the ordinary plan', async (command, state) => {
    const f = await fixture({}, true);
    if (state === 'partial') ctx.repos.components.updateBindings(f.component.id, { providerScope: { projectId } });
    const component = ctx.repos.components.findById(f.component.id);
    const commands = createCommandRegistry(ctx);
    const response = await commands.execute(command, { project: f.project.name, env: 'staging',
      ...(command === 'hv_plan' ? { scope: 'database-credential-aliases' } : {}) });
    const guidance = expect.stringMatching(/hv_plan.*legacy-scope.*staging.*without (?:a )?scope/i);
    if (command === 'hv_plan') {
      expect(response).toMatchObject({ ok: true, data: { scope: 'database-credential-aliases', actions: [],
        blocked: [{ category: 'prerequisite', reason: guidance }] } });
    } else {
      expect(response).toMatchObject({ ok: true, data: { inSync: false, verified: false,
        databaseAliases: { state: 'unknown', reason: guidance } } });
      expect(ctx.repos.runs.findByProjectId(f.project.id)).toEqual([]);
    }
    expect(ctx.repos.components.findById(f.component.id)).toEqual(component);
    expect(ctx.repos.environments.findById(f.environment.id)).toEqual(f.environment);
    expect(new SpecStore().get(f.project)?.spec).toEqual(f.spec);
    expect(f.http.mutations).toEqual([]);
  });

  it.each(['unknown', 'conflicting-partial', 'malformed', 'unsupported', 'rotation'] as const)('keeps %s scope blocked when aliases are declared', async state => {
    const f = await fixture(state === 'unknown' ? { responseOverride: ({ query }) => query.includes('DatabaseCheckpointTarget')
      ? Response.json({ errors: [{ message: 'synthetic unavailable scope' }] }, { status: 403 }) : undefined } : {}, true);
    if (state === 'conflicting-partial') ctx.repos.components.updateBindings(f.component.id, { providerScope: { projectId: 'different-project' } });
    if (state === 'malformed') ctx.repos.components.updateBindings(f.component.id, { providerScope: null });
    if (state === 'unsupported') vi.mocked(AdapterFactory.prototype.getDatabaseOperations)
      .mockResolvedValue({ success: true, adapter: { ...f.database, credentialAliases: undefined } });
    if (state === 'rotation') ctx.repos.components.updateBindings(f.component.id, { credentialRotation: { phase: 'attempted' } });
    const planned = await f.plan();
    if ('error' in planned) throw new Error(planned.error);
    expect(planned.scope).toBe('database-credential-aliases');
    expect(planned.actions).toEqual([]);
    expect(planned.blocked.length).toBeGreaterThan(0);
    if (state === 'unknown' || state === 'conflicting-partial') {
      expect(planned.blocked[0].reason).toContain('could not be independently verified');
    }
    const narrow = await f.plan({ scope: 'database-credential-aliases' });
    expect(narrow).toMatchObject({ scope: 'database-credential-aliases', actions: [],
      blocked: [{ category: 'prerequisite', reason: expect.not.stringContaining('without a scope') }] });
    expect(f.http.mutations).toEqual([]);
  });

  function bindOtherDatabase(f: Awaited<ReturnType<typeof fixture>>, providerScope: Record<string, string>) {
    const otherProject = ctx.repos.projects.create({ name: 'another-project', defaultPlatform: 'railway' });
    const other = ctx.repos.environments.create({ projectId: otherProject.id, name: 'another-environment' });
    ctx.repos.components.create({ environmentId: other.id, type: 'postgres', externalId: f.component.externalId,
      bindings: { provider: 'railway', providerScope } });
  }

  const ambiguousScopes: Array<Record<string, string>> = [
    { projectId, environmentId: stagingId }, { projectId }, { projectId, environmentId: ' ' },
    { projectId, environmentId: stagingId, region: 'extra-field' },
  ];
  it.each(ambiguousScopes)('blocks both plans for an ambiguous legacy database identity %j', async otherScope => {
    const f = await fixture({}, true);
    bindOtherDatabase(f, otherScope);
    const blocked = { actions: [], blocked: [{ reason: expect.stringContaining('another environment') }] };
    expect(await f.plan()).toMatchObject(blocked);
    expect(await f.plan({ scope: 'database-credential-aliases' })).toMatchObject(blocked);
    expect(f.http.mutations).toEqual([]);
  });

  it('can repair a legacy scope when a second database has a distinct complete provider scope', async () => {
    const f = await fixture({}, true);
    bindOtherDatabase(f, { projectId, environmentId: 'different-environment-id' });
    const narrow = await f.plan({ scope: 'database-credential-aliases' });
    expect(narrow).toMatchObject({ actions: [], blocked: [{ reason: expect.stringContaining('without a scope') }] });
    const r = await reviewed(f);
    expect(await r.apply()).toMatchObject({ success: true, data: { applied: 1, providerMutations: 0 } });
    expect(ctx.repos.components.findById(f.component.id)?.bindings.providerScope).toEqual({ projectId, environmentId: stagingId });
    expect(f.http.mutations).toEqual([]);
  });

  it('rejects shared ownership acquired during binding apply before writing any local metadata', async () => {
    let f: Awaited<ReturnType<typeof fixture>>;
    let acquire = false;
    f = await fixture({ responseOverride: ({ query }) => {
      if (acquire && query.includes('DatabaseCheckpointTarget')) {
        acquire = false;
        bindOtherDatabase(f, { projectId, environmentId: stagingId });
      }
      return undefined;
    } }, true);
    const r = await reviewed(f);
    acquire = true;
    expect(await r.apply()).toMatchObject({ success: false, status: 'blocked', data: { applied: 0, providerMutations: 0 } });
    expect(acquire).toBe(false);
    expect(ctx.repos.components.findById(f.component.id)).toEqual(f.component);
    expect(ctx.repos.environments.findById(f.environment.id)).toEqual(f.environment);
    expect(f.http.mutations).toEqual([]);
  });

  it('blocks a conflicting primary identity before offering a legacy binding repair', async () => {
    const f = await fixture({}, true);
    ctx.repos.environments.updatePlatformBindings(f.environment.id, { databaseTopology: {
      primary: { provider: 'railway', externalId: 'other-postgres' }, replicas: {} } });
    expect(await f.plan()).toMatchObject({ actions: [], blocked: [{ reason: expect.stringContaining('different database') }] });
    ctx.repos.components.updateBindings(f.component.id, { providerScope: { projectId, environmentId: stagingId } });
    expect(await f.plan({ scope: 'database-credential-aliases' })).toMatchObject({ actions: [],
      blocked: [{ reason: expect.stringContaining('different database') }] });
    expect(f.http.mutations).toEqual([]);
  });

  it('preserves pending alias recovery and blocks an earlier unrelated scope-repair plan', async () => {
    const f = await fixture({}, true);
    const before = await f.plan();
    if ('error' in before) throw new Error(before.error);
    expect(before.scope).toBe('database-bindings');
    const recovery = { phase: 'attempted', inspectionEncrypted: 'preserved-local-evidence' };
    ctx.repos.components.updateBindings(f.component.id, { credentialAliasRepair: recovery });
    const pending = await f.plan();
    if ('error' in pending) throw new Error(pending.error);
    expect(pending.scope).toBe('database-credential-aliases');
    expect(pending.actions).toEqual([]);
    expect(pending.blocked.length).toBeGreaterThan(0);
    expect(await f.plan({ scope: 'database-credential-aliases' })).toMatchObject({ actions: [],
      blocked: [{ reason: expect.stringContaining('pending alias repair') }] });
    expect(await executePlanApply(ctx, { project: f.project, spec: f.spec, specRevision: before.specRevision,
      planId: before.planRunId, confirmActions: [before.actions[0].id] })).toMatchObject({ kind: 'blocked' });
    expect(ctx.repos.components.findById(f.component.id)?.bindings.credentialAliasRepair).toEqual(recovery);
    expect(ctx.repos.components.findById(f.component.id)?.bindings).not.toHaveProperty('providerScope');
    expect(f.http.mutations).toEqual([]);
  });

  async function reviewed(f: Awaited<ReturnType<typeof fixture>>) {
    const result = await f.plan();
    if ('error' in result) throw new Error(result.error);
    expect(result.scope).toBe('database-bindings');
    const action = result.actions[0];
    const apply = () => applyDatabaseScopeBinding({ ctx, project: f.project, environmentName: 'staging',
      environmentSpec: f.spec.environments.staging, action, confirmedActionIds: new Set([action.id]) });
    return { result, action, apply };
  }

  it.each(['instance', 'volume', 'component', 'scope'] as const)('rejects changed %s identity after review', async change => {
    const f = await fixture(); const r = await reviewed(f);
    if (change === 'instance') f.volume.instance.id = 'replacement-instance';
    if (change === 'volume') { f.http.volumes.delete(f.volume.id); f.http.addVolume('staging-postgres', stagingId, '/var/lib/postgresql/data'); }
    if (change === 'component') ctx.repos.components.update(f.component.id, { externalId: 'different-service' });
    if (change === 'scope') ctx.repos.components.updateBindings(f.component.id, { providerScope: { projectId, environmentId: 'different-environment' } });
    const before = ctx.repos.components.findById(f.component.id);
    expect(await r.apply()).toMatchObject({ success: false, status: 'blocked', data: { applied: 0, providerMutations: 0 } });
    expect(ctx.repos.components.findById(f.component.id)).toEqual(before);
    expect(f.http.mutations).toEqual([]);
  });

  it('rechecks environment scope after the native read and preserves a concurrent credential update', async () => {
    let changeEnvironment = false;
    let f: Awaited<ReturnType<typeof fixture>>;
    f = await fixture({ responseOverride: ({ query }) => {
      if (changeEnvironment && query.includes('DatabaseCheckpointTarget')) {
        ctx.repos.environments.updatePlatformBindings(f.environment.id, { environmentId: 'replacement-environment' });
        ctx.repos.components.updateBindings(f.component.id, { connectionUrl: 'postgres://rotated:private@database.internal/app' });
      }
      return undefined;
    } });
    const r = await reviewed(f); changeEnvironment = true;
    expect(await r.apply()).toMatchObject({ success: false, data: { applied: 0 } });
    expect(ctx.repos.components.findById(f.component.id)?.bindings).not.toHaveProperty('providerScope');
    expect(ctx.repos.components.findById(f.component.id)?.bindings.connectionUrl).toContain('rotated:private');
    expect(f.http.mutations).toEqual([]);
  });

  it('records the verified identity of an already scoped database that has no committed primary', async () => {
    const f = await fixture();
    ctx.repos.components.updateBindings(f.component.id, { providerScope: { projectId, environmentId: stagingId } });
    const r = await reviewed(f);
    expect(r.result.actions).toHaveLength(1);
    expect(r.action.requiresConfirm).toBe(true);
    expect(r.action.reason).toContain('.hypervibe/bindings.json');
    expect(await r.apply()).toMatchObject({ success: true, data: { applied: 1, skipped: 0, providerMutations: 0 } });
    expect(ctx.repos.environments.findById(f.environment.id)?.platformBindings.databaseTopology)
      .toEqual({ primary: { provider: 'railway', externalId: 'staging-postgres' }, replicas: {} });
    expect((await planDatabaseScopeBinding(f.context())).actions).toEqual([]);
    expect(await r.apply()).toMatchObject({ success: true, data: { applied: 0, skipped: 1, providerMutations: 0 } });
    expect(new SpecStore().get(f.project)?.spec).toEqual(f.spec);
    expect(f.http.contractErrors).toEqual([]);
    expect(f.http.mutations).toEqual([]);
  });

  it('never replaces a committed primary that names a different database', async () => {
    const f = await fixture();
    const other = { primary: { provider: 'railway', externalId: 'other-postgres' }, replicas: {} };
    ctx.repos.environments.updatePlatformBindings(f.environment.id, { databaseTopology: other });
    ctx.repos.components.updateBindings(f.component.id, { providerScope: { projectId, environmentId: stagingId } });
    const planned = await planDatabaseScopeBinding(f.context());
    expect(planned.actions).toEqual([]);
    expect(planned.warnings.join(' ')).toMatch(/different database/);
    expect(ctx.repos.environments.findById(f.environment.id)?.platformBindings.databaseTopology).toEqual(other);
    expect(f.http.mutations).toEqual([]);
  });

  it('preserves concurrent credentials and never repeats an already completed local repair', async () => {
    const f = await fixture(); const r = await reviewed(f);
    ctx.repos.components.updateBindings(f.component.id, { connectionUrl: 'postgres://rotated:private@database.internal/app' });
    expect(await r.apply()).toMatchObject({ success: true, data: { applied: 1, skipped: 0, providerMutations: 0 } });
    const before = ctx.repos.components.findById(f.component.id);
    expect(await r.apply()).toMatchObject({ success: true, data: { applied: 0, skipped: 1, providerMutations: 0 } });
    expect(ctx.repos.components.findById(f.component.id)).toEqual(before);
    expect(before?.bindings.connectionUrl).toContain('rotated:private');
    expect((await planDatabaseScopeBinding(f.context())).actions).toEqual([]);
    expect(f.http.mutations).toEqual([]);
  });

  it.each(['denied', 'missing-field', 'wrong-project', 'duplicate-volume', 'later-page'] as const)('does not repair from %s native evidence', async change => {
    const f = await fixture({ pageSize: 1, responseOverride: ({ query, variables }) => {
      if (change === 'denied' && query.includes('DatabaseCheckpointTarget')) return Response.json({ errors: [{ message: 'private-error' }] }, { status: 403 });
      if (change === 'missing-field' && query.includes('DatabaseCheckpointTarget')) return Response.json({ data: { service: { id: 'staging-postgres', projectId, deletedAt: null } } });
      if (change === 'later-page' && query.includes('EnvironmentVolumeInstances') && variables.after) return Response.json({ errors: [{ message: 'private-error' }] }, { status: 403 });
      return undefined;
    }, ...(change === 'wrong-project' ? { environmentProjectId: 'other-project' } : {}) });
    if (change === 'duplicate-volume') f.http.addVolume('staging-postgres', stagingId, '/another');
    if (change === 'later-page') f.http.addVolume(null, stagingId, '/unrelated');
    expect((await planDatabaseScopeBinding(f.context())).actions).toEqual([]);
    expect(ctx.repos.components.findById(f.component.id)).toEqual(f.component);
    expect(f.http.mutations).toEqual([]);
  });

  it.each(['conflicting-scope', 'malformed-scope', 'unfinished-create', 'malformed-create', 'retained', 'duplicate'])('preserves %s state without adopting it', async change => {
    const f = await fixture();
    if (change === 'conflicting-scope') ctx.repos.components.updateBindings(f.component.id, { providerScope: { projectId: 'different-project' } });
    if (change === 'malformed-scope') ctx.repos.components.updateBindings(f.component.id, { providerScope: null });
    if (change === 'unfinished-create') ctx.repos.components.updateBindings(f.component.id, {
      unresolvedMutation: createUnresolvedDatabaseMutation('postgres', { projectId, environmentId: stagingId }) });
    if (change === 'malformed-create') ctx.repos.components.updateBindings(f.component.id, { unresolvedMutation: {} });
    if (change === 'retained') ctx.repos.components.updateBindings(f.component.id, { retainedCleanup: true });
    const before = ctx.repos.components.findByEnvironmentId(f.environment.id);
    const context = f.context();
    // SQLite disallows duplicate environment/type rows. Also guard an ambiguous
    // caller-supplied snapshot without weakening that real uniqueness constraint.
    if (change === 'duplicate') context.components.push({ ...f.component, id: 'duplicate-component', externalId: 'other' });
    expect((await planDatabaseScopeBinding(context)).actions).toEqual([]);
    expect(ctx.repos.components.findByEnvironmentId(f.environment.id)).toEqual(before);
    expect(f.http.mutations).toEqual([]);
  });

  it('requires confirmation and rejects mixed stages, forged identities and rollout inputs', async () => {
    const f = await fixture(); const r = await reviewed(f);
    const document = ctx.repos.runs.findById(r.result.planRunId)!.plan;
    expect(planRunDocumentSchema.safeParse(document).success).toBe(true);
    for (const change of [{ scope: 'full' }, { overrides: { services: ['web'] } }, { sourceCommitSha: 'a'.repeat(40) },
      { actions: [r.action, { ...r.action, id: 'unrelated' }] }]) {
      expect(planRunDocumentSchema.safeParse({ ...document, ...change }).success).toBe(false);
    }
    for (const action of [{ ...r.action, requiresConfirm: false }, { ...r.action, resource: { ...r.action.resource, kind: 'service' as const } },
      { ...r.action, metadata: { ...r.action.metadata, componentId: 'another-component' } }]) {
      expect(resolvePlanActionAuthority(action)).toBeNull();
    }
    expect(await executePlanApply(ctx, { project: f.project, spec: f.spec, specRevision: r.result.specRevision,
      planId: r.result.planRunId, confirmActions: [], alwaysRunBootstrap: true })).toMatchObject({ kind: 'executed', result: { success: false } });
    expect(ctx.repos.components.findById(f.component.id)).toEqual(f.component);
    expect(f.http.mutations).toEqual([]);
  });

  it('keeps requested checkpoints ahead of metadata repair and rejects filtered plans', async () => {
    const f = await fixture();
    expect(await new PlanService().plan(f.project, 'staging', { includeEnvFile: false, serviceFilter: ['web'] }))
      .toHaveProperty('error', expect.stringMatching(/binding reconciliation/));
    f.spec.environments.staging.database!.resilience = { checkpoint: { id: 'before-release' } };
    new SpecStore().replace(f.project, f.spec);
    const result = await f.plan();
    expect(result).toMatchObject({ scope: 'database-checkpoint' });
    if ('error' in result) throw new Error(result.error);
    expect(result.actions.every(action => action.metadata?.operation === 'databaseCheckpointCreate')).toBe(true);
    expect(f.http.mutations).toEqual([]);
  });

  it('retains a completed local write when export fails and re-exports on exact retry', async () => {
    const f = await fixture(); const r = await reviewed(f);
    const original = EnvironmentRepository.prototype.syncRepoBindingsForId;
    const sync = vi.spyOn(EnvironmentRepository.prototype, 'syncRepoBindingsForId').mockImplementationOnce(() => {
      throw new Error('Synthetic export failure');
    });
    expect(await r.apply()).toMatchObject({ success: false, status: 'blocked', data: { applied: 1, providerMutations: 0 } });
    expect(ctx.repos.components.findById(f.component.id)?.bindings.providerScope).toEqual({ projectId, environmentId: stagingId });
    sync.mockImplementation(original);
    expect(await r.apply()).toMatchObject({ success: true, data: { applied: 0, skipped: 1, providerMutations: 0 } });
    expect(sync).toHaveBeenCalledTimes(2);
    expect(ctx.repos.components.findById(f.component.id)?.bindings.resilience).toEqual(f.component.bindings.resilience);
    expect(f.http.mutations).toEqual([]);
  });

  it.each(['railway', 'cloudsql', 'rds', 'azure-postgres'])('keeps %s recovery-scope support explicit', async provider => {
    const f = await fixture();
    f.spec.environments.staging.database!.provider = provider;
    ctx.repos.components.updateBindings(f.component.id, { provider });
    const readsBefore = f.http.requests.length;
    vi.mocked(AdapterFactory.prototype.getDatabaseOperations).mockClear();
    expect(providerRegistry.getMetadata(provider)?.lifecycle?.databaseEngines?.includes('postgres') === true)
      .toBe(provider === 'railway');
    const result = await planDatabaseScopeBinding(f.context());
    expect(result.actions).toHaveLength(provider === 'railway' ? 1 : 0);
    if (provider !== 'railway') expect(result.warnings.join(' ')).toContain('could not be independently verified');
    if (provider !== 'railway') expect(f.http.requests).toHaveLength(readsBefore);
    if (provider !== 'railway') expect(AdapterFactory.prototype.getDatabaseOperations).not.toHaveBeenCalled();
    expect(ctx.repos.components.findById(f.component.id)?.bindings).not.toHaveProperty('providerScope');
    expect(f.http.mutations).toEqual([]);
  });

  it('covers every registered database provider in the named repair review', () => {
    expect(providerRegistry.namesFor('database').sort())
      .toEqual(['railway']);
  });
});
