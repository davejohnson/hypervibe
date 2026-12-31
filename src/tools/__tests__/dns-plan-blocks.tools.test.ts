import { afterAll, beforeAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerImperativeFixtureProvider, unregisterImperativeFixtureProvider } from '../../test/imperative-fixture-provider.js';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { CommandRegistry } from '../../application/commands.js';
import { createCommandContext } from '../../application/context.js';
import { PlanService, type EnvironmentPlan } from '../../domain/plan/plan.service.js';
import { planRunDocumentSchema } from '../../domain/plan/converge.executor.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import * as dnsHosting from '../../application/dns-hosting.js';
import * as dnsIntegrations from '../../application/dns-integrations.js';
import { registerCoreTools } from '../core.tools.js';
import type { PlanAction } from '../../domain/plan/plan.types.js';

beforeAll(() => { registerImperativeFixtureProvider('fixture-imperative'); });
afterAll(() => { unregisterImperativeFixtureProvider('fixture-imperative'); });

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-dns-plan-blocks-'));
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'test.db')).migrate();
});

afterEach(() => {
  vi.restoreAllMocks();
  SqliteAdapter.resetInstance();
  rmSync(directory, { recursive: true, force: true });
});

function setup(actions: PlanAction[], initialBlocked: EnvironmentPlan['blocked'] = []) {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({
    name: `dns-block-app-${Math.random().toString(36).slice(2, 8)}`,
    defaultPlatform: 'fixture-imperative',
  });
  const environment = ctx.repos.environments.create({ projectId: project.id, name: 'staging' });
  const store = new SpecStore();
  store.replace(project, {
    version: 1,
    project: project.name,
    environments: {
      staging: {
        hosting: { provider: 'fixture-imperative' },
        domain: 'staging.example.com',
        services: { web: {} },
      },
    },
  });
  const spec = store.get(project)!;
  const run = ctx.repos.runs.create({
    projectId: project.id,
    environmentId: environment.id,
    type: 'plan',
    plan: {
      kind: 'hv_plan',
      scope: 'full',
      environmentName: 'staging',
      specRevision: spec.revision,
      observedFingerprint: null,
      actions,
    },
  });
  const planned: EnvironmentPlan = {
    planRunId: run.id,
    scope: 'full',
    environmentName: 'staging',
    specRevision: spec.revision,
    verified: true,
    observed: null,
    actions,
    unmanaged: [],
    warnings: [],
    inputRequired: [],
    blocked: [...initialBlocked],
  };
  vi.spyOn(PlanService.prototype, 'plan').mockResolvedValue(planned);
  vi.spyOn(PlanService.prototype, 'preflight').mockReturnValue([...initialBlocked]);
  vi.spyOn(PlanService.prototype, 'projectPreflight').mockReturnValue([]);
  vi.spyOn(PlanService.prototype, 'providerPreflight').mockReturnValue([]);
  const registry = new CommandRegistry();
  registerCoreTools(registry, ctx);
  return { registry, project, run, ctx };
}

describe('DNS planning blockers in hv_plan and hv_apply', () => {
  it('preserves full plan visibility with structured prerequisite block when hosted DNS is blocked alongside independent actions, and fails closed on full hv_apply', async () => {
    const dnsReason = 'Choose the DNS provider and exact zone in environment.dns. Hosting does not choose DNS, and existing records are never adopted by name.';
    const actions: PlanAction[] = [
      {
        id: 'service:web',
        type: 'update',
        resource: { kind: 'service', name: 'web', provider: 'fixture-imperative' },
        verified: true,
        reason: 'Update web service environment variables',
      },
      {
        id: 'domain:railway:staging.example.com',
        type: 'update',
        resource: { kind: 'domain', name: 'staging.example.com', provider: 'fixture-imperative' },
        verified: true,
        reason: 'Attach custom domain staging.example.com',
      },
    ];
    const { registry, project } = setup(actions);
    vi.spyOn(dnsHosting, 'planHostedDns').mockResolvedValue({ blocked: [dnsReason] });

    const plan = await registry.execute('hv_plan', { project: project.name, env: 'staging' });
    expect(plan.ok).toBe(true);
    const data = plan.data as Record<string, any>;
    expect(data.planId).toBeTruthy();
    expect(data.actions.map((a: { id: string }) => a.id)).toEqual([
      'service:web',
      'domain:railway:staging.example.com',
    ]);
    expect(data.blocked).toEqual([
      {
        category: 'prerequisite',
        provider: 'dns',
        reason: dnsReason,
        actionIds: ['domain:railway:staging.example.com'],
      },
    ]);
    expect(plan.hint).toContain(dnsReason);
    expect(plan.hint).toContain('services=["web"]');
    expect(plan.agentInstruction?.message).toContain('services=["web"]');
    expect(plan.next).toEqual(['hv_spec', 'hv_connections', 'hv_plan']);

    // Applying the full saved plan still fails closed with the persisted DNS prerequisite block.
    const apply = await registry.execute('hv_apply', { project: project.name, planId: data.planId });
    expect(apply.ok).toBe(false);
    expect(apply.error?.code).toBe('VALIDATION');
    const details = apply.error?.details as Record<string, any>;
    expect(details.blocked).toEqual([
      {
        category: 'prerequisite',
        provider: 'dns',
        reason: dnsReason,
        actionIds: ['domain:railway:staging.example.com'],
      },
    ]);
  });

  it('routes email DNS blocks through the same prerequisite PlanBlock without discarding the plan', async () => {
    const emailReason = 'The DNS consumer needs its exact verified provider connection before DNS planning.';
    const actions: PlanAction[] = [
      {
        id: 'email:cloudflare:dns',
        type: 'update',
        resource: { kind: 'domain', name: 'example.com', provider: 'cloudflare' },
        verified: true,
        reason: 'Sync SendGrid DNS records',
        metadata: { operation: 'emailDnsSync' },
      },
    ];
    const { registry, project } = setup(actions);
    vi.spyOn(dnsHosting, 'planHostedDns').mockResolvedValue(null);
    vi.spyOn(dnsIntegrations, 'planEmailDns').mockResolvedValue({ blocked: [emailReason] });

    const plan = await registry.execute('hv_plan', { project: project.name, env: 'staging' });
    expect(plan.ok).toBe(true);
    const data = plan.data as Record<string, any>;
    expect(data.blocked).toEqual([
      {
        category: 'prerequisite',
        provider: 'dns',
        reason: emailReason,
        actionIds: ['email:cloudflare:dns'],
      },
    ]);

    const apply = await registry.execute('hv_apply', { project: project.name, planId: data.planId });
    expect(apply.ok).toBe(false);
    expect(apply.error?.code).toBe('VALIDATION');
  });

  it('does not emit contradictory applyable warnings or scoped-bypass hints when other blockers coexist or no independent actions exist', async () => {
    const dnsReason = 'Verify Cloudflare DNS ownership before continuing.';
    const softConnBlock = {
      category: 'connection' as const,
      provider: 'cloudflare',
      policy: 'action-scoped-if-independent-actions' as const,
      reason: 'Missing Cloudflare connection.',
      actionIds: ['domain:railway:staging.example.com'],
    };
    const actions: PlanAction[] = [
      {
        id: 'service:web',
        type: 'update',
        resource: { kind: 'service', name: 'web', provider: 'fixture-imperative' },
        verified: true,
        reason: 'Update web service',
      },
      {
        id: 'domain:railway:staging.example.com',
        type: 'update',
        resource: { kind: 'domain', name: 'staging.example.com', provider: 'fixture-imperative' },
        verified: true,
        reason: 'Attach custom domain',
      },
    ];
    const { registry, project } = setup(actions, [softConnBlock]);
    vi.spyOn(dnsHosting, 'planHostedDns').mockResolvedValue({ blocked: [dnsReason] });

    const mixedSoft = await registry.execute('hv_plan', { project: project.name, env: 'staging' });
    expect(mixedSoft.ok).toBe(true);
    expect((mixedSoft.warnings ?? []).join('\n')).not.toContain('can still be applied from this plan');

    // Mixed hard hosting connection block + DNS prerequisite: do not advertise services/secrets bypass.
    const hardConnBlock = {
      category: 'connection' as const,
      provider: 'fixture-imperative',
      policy: 'hard' as const,
      reason: 'A verified Railway connection is required.',
    };
    const { registry: hardReg, project: hardProj } = setup(actions, [hardConnBlock]);
    vi.spyOn(dnsHosting, 'planHostedDns').mockResolvedValue({ blocked: [dnsReason] });
    const mixedHard = await hardReg.execute('hv_plan', { project: hardProj.name, env: 'staging' });
    expect(mixedHard.ok).toBe(true);
    expect(mixedHard.hint).not.toContain('services=["web"]');

    // No independent pending actions: omit services bypass hint.
    const { registry: dnsOnlyReg, project: dnsOnlyProj } = setup([actions[1]!]);
    vi.spyOn(dnsHosting, 'planHostedDns').mockResolvedValue({ blocked: [dnsReason] });
    const dnsOnly = await dnsOnlyReg.execute('hv_plan', { project: dnsOnlyProj.name, env: 'staging' });
    expect(dnsOnly.ok).toBe(true);
    expect(dnsOnly.hint).not.toContain('services=');

    // DNS-dependent action (e.g. email verification depending on DNS) is not treated as independent.
    const dependentActions: PlanAction[] = [
      {
        id: 'email:cloudflare:dns',
        type: 'update',
        resource: { kind: 'domain', name: 'example.com', provider: 'cloudflare' },
        verified: true,
        reason: 'Sync SendGrid DNS records',
        metadata: { operation: 'emailDnsSync' },
      },
      {
        id: 'email:sendgrid:verify',
        type: 'update',
        resource: { kind: 'service', name: 'sendgrid-verify', provider: 'sendgrid' },
        verified: true,
        reason: 'Verify SendGrid domain',
        dependsOn: ['email:cloudflare:dns'],
      },
    ];
    const { registry: depReg, project: depProj } = setup(dependentActions);
    vi.spyOn(dnsHosting, 'planHostedDns').mockResolvedValue(null);
    vi.spyOn(dnsIntegrations, 'planEmailDns').mockResolvedValue({ blocked: [dnsReason] });
    const depPlan = await depReg.execute('hv_plan', { project: depProj.name, env: 'staging' });
    expect(depPlan.ok).toBe(true);
    expect(depPlan.hint).not.toContain('services=');
  });

  it('enforces persisted dnsBlockers even on full plans with migration actions and persists ready hosted mutations alongside email DNS blocks', async () => {
    const emailReason = 'Email DNS records need explicit Cloudflare zone ownership.';
    const actions: PlanAction[] = [
      {
        id: 'data-migration:initial:database',
        type: 'update',
        resource: { kind: 'database', name: 'postgres-migration', provider: 'fixture-imperative' },
        verified: true,
        reason: 'Copy database contents',
        metadata: { operation: 'dataMigrationDatabaseCopy' },
      },
      {
        id: 'domain:railway:staging.example.com',
        type: 'update',
        resource: { kind: 'domain', name: 'staging.example.com', provider: 'fixture-imperative' },
        verified: true,
        reason: 'Attach custom domain',
      },
      {
        id: 'email:cloudflare:dns',
        type: 'update',
        resource: { kind: 'domain', name: 'example.com', provider: 'cloudflare' },
        verified: true,
        reason: 'Sync SendGrid DNS records',
        metadata: { operation: 'emailDnsSync' },
      },
    ];
    const { registry, project, ctx } = setup(actions);
    vi.spyOn(dnsHosting, 'planHostedDns').mockImplementation(async (_ctx, params) => {
      const domainAction = params.actions?.find((a) => a.id === 'domain:railway:staging.example.com');
      if (domainAction) {
        domainAction.type = 'noop';
        domainAction.metadata = { dnsEngineReady: true, operation: 'domainDnsReady' };
      }
      return null;
    });
    vi.spyOn(dnsIntegrations, 'planEmailDns').mockResolvedValue({ blocked: [emailReason, emailReason, ''] });

    const plan = await registry.execute('hv_plan', { project: project.name, env: 'staging' });
    expect(plan.ok).toBe(true);
    const data = plan.data as Record<string, any>;
    const saved = ctx.repos.runs.findById(data.planId);
    const parsedDoc = planRunDocumentSchema.safeParse(saved?.plan);
    expect(parsedDoc.success ? null : parsedDoc.error.issues).toBeNull();
    expect(parsedDoc.success && parsedDoc.data.dnsBlockers).toEqual([
      {
        category: 'prerequisite',
        provider: 'dns',
        reason: emailReason,
        actionIds: ['email:cloudflare:dns'],
      },
    ]);
    // Hosted mutation persisted alongside email DNS block.
    const savedDomain = parsedDoc.success
      ? parsedDoc.data.actions.find((a) => a.id === 'domain:railway:staging.example.com')
      : undefined;
    expect(savedDomain?.metadata?.dnsEngineReady).toBe(true);
    if (typeof data.htmlPath === 'string') {
      expect(readFileSync(data.htmlPath, 'utf8')).toContain(emailReason);
    }

    // Even with a migration action present, hv_apply still fails closed on dnsBlockers.
    const apply = await registry.execute('hv_apply', { project: project.name, planId: data.planId });
    expect(apply.ok).toBe(false);
    expect(apply.error?.code).toBe('VALIDATION');
    expect((apply.error?.details as Record<string, any>).blocked).toEqual([
      {
        category: 'prerequisite',
        provider: 'dns',
        reason: emailReason,
        actionIds: ['email:cloudflare:dns'],
      },
    ]);
  });

  it('invalidates the saved plan if persisting dnsBlockers fails so hv_apply cannot execute it', async () => {
    const dnsReason = 'Choose the DNS provider and exact zone in environment.dns.';
    const actions: PlanAction[] = [
      {
        id: 'service:web',
        type: 'update',
        resource: { kind: 'service', name: 'web', provider: 'fixture-imperative' },
        verified: true,
        reason: 'Update web service',
      },
    ];
    const { registry, project, run, ctx } = setup(actions);
    vi.spyOn(dnsHosting, 'planHostedDns').mockResolvedValue({ blocked: [dnsReason] });
    vi.spyOn(ctx.repos.runs, 'updatePlanReview').mockImplementation(() => {
      throw new Error('ENOSPC: disk full');
    });

    const plan = await registry.execute('hv_plan', { project: project.name, env: 'staging' });
    expect(plan.ok).toBe(false);
    expect(plan.error?.code).toBe('INTERNAL');
    expect(ctx.repos.runs.findById(run.id)?.status).toBe('cancelled');

    const apply = await registry.execute('hv_apply', { project: project.name, planId: run.id });
    expect(apply.ok).toBe(false);
  });

  it('skips hosted and email DNS stage planning during a maintenance stage plan', async () => {
    const actions: PlanAction[] = [
      {
        id: 'maintenance:staging:edge',
        type: 'update',
        resource: { kind: 'maintenance', name: 'staging.example.com', provider: 'cloudflare' },
        verified: true,
        requiresConfirm: true,
        reason: 'Serve a verified maintenance response while staging is paused',
        metadata: { operation: 'maintenanceEdgeEnable', environmentName: 'staging', hostname: 'staging.example.com' },
      },
      {
        id: 'maintenance:staging:workload:web',
        type: 'update',
        resource: { kind: 'maintenance', name: 'web', provider: 'fixture-imperative' },
        verified: true,
        reason: 'Suspend web workload web',
        metadata: { operation: 'maintenanceWorkloadSuspend', environmentName: 'staging', serviceName: 'web' },
      },
      {
        id: 'maintenance:staging:verify',
        type: 'update',
        resource: { kind: 'maintenance', name: 'staging', provider: 'local' },
        verified: true,
        reason: 'Verify the complete maintenance boundary for staging',
        metadata: { operation: 'maintenanceVerifyEnter', environmentName: 'staging' },
      },
    ];
    const { registry, project } = setup(actions);
    const hostedSpy = vi.spyOn(dnsHosting, 'planHostedDns').mockResolvedValue({
      blocked: ['Choose the DNS provider and exact zone in environment.dns. Hosting does not choose DNS, and existing records are never adopted by name.'],
    });
    const emailSpy = vi.spyOn(dnsIntegrations, 'planEmailDns').mockResolvedValue({
      blocked: ['Email DNS should not run during a maintenance stage.'],
    });

    const plan = await registry.execute('hv_plan', { project: project.name, env: 'staging' });
    expect(plan.ok).toBe(true);
    expect(hostedSpy).not.toHaveBeenCalled();
    expect(emailSpy).not.toHaveBeenCalled();
    const data = plan.data as Record<string, any>;
    expect(data.blocked).toEqual([]);
    expect(data.actions.map((a: { id: string }) => a.id)).toEqual([
      'maintenance:staging:edge',
      'maintenance:staging:workload:web',
      'maintenance:staging:verify',
    ]);
  });
});
