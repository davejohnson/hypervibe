import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { googleProjectStateApiConfiguration, googleProjectStoreConfiguration } from '../../adapters/providers/gcp/tofu/gcp-project-state.js';
import { createCommandContext } from '../context.js';
import { createCommandRegistry } from '../commands.js';
import { approvalGuidance } from '../command-review.js';
import * as infrastructure from '../infrastructure-engine.js';
import * as launch from '../launch.js';
import { gcpCostReview, awsCostReview, azureCostReview } from '../environment-costs.js';
import { projectStateCostEstimate } from '../project-management-state.js';
import { ConvergeExecutor, type PlanRunDocument } from '../../domain/plan/converge.executor.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import { environmentSpecSchema } from '../../domain/spec/spec.schema.js';
import { describePlanAction } from '../../presentation/plan-action-copy.js';
import { HYPERVIBE_SERVER_INSTRUCTIONS } from '../../server.js';

let directory: string;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-preview-cost-1297-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '1');
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'state.db')).migrate();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  SqliteAdapter.resetInstance();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe('issue #1297: stop asking about sub-dollar plumbing costs during previews and plans', () => {
  it('marks free GCP project-state API enablement non-billable/non-data-bearing while keeping bucket/KMS creation billable and fail-closed in ConvergeExecutor', () => {
    const store = { provider: 'gcp' as const, project: 'demo-proj', region: 'us-central1', bucket: 'hv-state-' + 'a'.repeat(24) };
    const apiConfig = googleProjectStateApiConfiguration(store, 'cloudkms.googleapis.com');
    const storeConfig = googleProjectStoreConfiguration(store, 'deploy@demo-proj.iam.gserviceaccount.com', '123456789');

    expect(apiConfig.resources['google_project_service.kms']).toMatchObject({
      actionId: 'project-state:setup',
      requiresConfirm: true,
      billable: false,
      dataBearing: false,
    });
    expect(storeConfig.resources['google_storage_bucket.state']).toMatchObject({
      actionId: 'project-state:setup',
      requiresConfirm: true,
      billable: true,
      dataBearing: true,
    });

    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'demo', defaultPlatform: 'cloudrun' });
    const env = ctx.repos.environments.create({ projectId: project.id, name: 'staging' });
    const setupPlanId = '11111111-1111-4111-8111-111111111111';
    const baseReview = {
      step: 'setup',
      setupPlanId,
      configuration: 'a'.repeat(64),
      repository: 'acme/demo',
      sources: [],
      bindingDigest: 'b'.repeat(64),
      label: 'Google Cloud Storage bucket hv-state and Cloud KMS key engine',
    };

    const apiDoc: PlanRunDocument = {
      kind: 'hv_plan',
      scope: 'project-engine-state',
      environmentName: 'staging',
      specRevision: 1,
      observedFingerprint: null,
      actions: [{
        id: 'project-state:setup',
        type: 'create',
        resource: { kind: 'storage', name: 'Enable cloudkms.googleapis.com in demo-proj', provider: 'gcp' },
        verified: true,
        requiresConfirm: true,
        reason: 'Enable cloudkms.googleapis.com in demo-proj for encrypted state and operator sign-in.',
        metadata: {
          engineSegment: {
            id: `opentofu:${setupPlanId}`,
            engine: 'opentofu',
            addresses: ['google_project_service.kms'],
            planDigest: 'c'.repeat(64),
            configurationDigest: 'd'.repeat(64),
            engineVersion: '1.12.2',
            providerVersions: { google: '8.9.0' },
          },
        },
      }],
      engine: { projectManagement: baseReview },
    };
    const apiRun = ctx.repos.runs.create({ projectId: project.id, environmentId: env.id, type: 'plan', plan: apiDoc as unknown as Record<string, unknown> });
    ctx.repos.runs.updateStatus(apiRun.id, 'succeeded');
    const loadedApi = new ConvergeExecutor().loadPlan(apiRun.id);
    expect('error' in loadedApi, JSON.stringify(loadedApi)).toBe(false);

    // Counterexample: a storage/KMS setup action missing billable=true must still be rejected fail-closed.
    const unbilledStorageDoc: PlanRunDocument = {
      ...apiDoc,
      actions: [{
        ...apiDoc.actions[0]!,
        metadata: {
          engineSegment: {
            ...(apiDoc.actions[0]!.metadata!.engineSegment as Record<string, unknown>),
            addresses: ['google_storage_bucket.state', 'google_kms_crypto_key.state'],
          },
        },
      }],
    };
    const badRun = ctx.repos.runs.create({ projectId: project.id, environmentId: env.id, type: 'plan', plan: unbilledStorageDoc as unknown as Record<string, unknown> });
    ctx.repos.runs.updateStatus(badRun.id, 'succeeded');
    expect(new ConvergeExecutor().loadPlan(badRun.id)).toHaveProperty('error');

    // Counterexample: malformed null address must return an invalid-plan error (never throw) and AWS must not qualify.
    const nullAddrDoc: PlanRunDocument = {
      ...apiDoc,
      actions: [{
        ...apiDoc.actions[0]!,
        metadata: {
          engineSegment: {
            ...(apiDoc.actions[0]!.metadata!.engineSegment as Record<string, unknown>),
            addresses: [null as unknown as string],
          },
        },
      }],
    };
    const nullRun = ctx.repos.runs.create({ projectId: project.id, environmentId: env.id, type: 'plan', plan: nullAddrDoc as unknown as Record<string, unknown> });
    ctx.repos.runs.updateStatus(nullRun.id, 'succeeded');
    expect(new ConvergeExecutor().loadPlan(nullRun.id)).toHaveProperty('error');

    const awsSpoofDoc: PlanRunDocument = {
      ...apiDoc,
      actions: [{
        ...apiDoc.actions[0]!,
        resource: { ...apiDoc.actions[0]!.resource, provider: 'aws' },
      }],
    };
    const awsRun = ctx.repos.runs.create({ projectId: project.id, environmentId: env.id, type: 'plan', plan: awsSpoofDoc as unknown as Record<string, unknown> });
    ctx.repos.runs.updateStatus(awsRun.id, 'succeeded');
    expect(new ConvergeExecutor().loadPlan(awsRun.id)).toHaveProperty('error');
  });

  it('uses provider-specific project-state cost estimates (AWS KMS ~$1/mo, GCP/Azure pennies, free API/transfer/reuse $0) and preserves explicit spend-query cost guidance', async () => {
    expect(projectStateCostEstimate('aws', { id: 'project-state:setup', type: 'create', billable: true })?.estimate).toMatch(/\$1\/month/);
    expect(projectStateCostEstimate('gcp', { id: 'project-state:setup', type: 'create', billable: true })?.estimate).toMatch(/pennies/i);
    expect(projectStateCostEstimate('gcp', { id: 'project-state:setup', type: 'create', billable: false })).toBeUndefined();
    expect(projectStateCostEstimate('gcp', { id: 'project-state:transfer', type: 'update', billable: false })).toBeUndefined();
    expect(projectStateCostEstimate('aws', { id: 'project-state:reuse', type: 'update', billable: false })).toBeUndefined();

    // Paid one-time spend queries (e.g. AWS Cost Explorer up to $0.04) keep explicit query-cost disclosure.
    const planId = '6f1c2b1e-8f0a-4c56-9d55-0d1f3a6f6a10';
    const spendGuidance = approvalGuidance('hv_plan', planId, { planId, confirmActions: ['spend:aws'] }, { scope: 'spend' }, { digest: 'ab'.repeat(32) })!;
    expect(spendGuidance.agentInstruction.message).toMatch(/maximum query cost/i);
    expect(spendGuidance.agentInstruction.message).not.toMatch(/skip asking separately about pennies/i);

    // Free project-state transfer step must not claim storage/key charges or "no app workloads yet".
    const ctx = createCommandContext();
    const commands = createCommandRegistry(ctx);
    const project = ctx.repos.projects.create({ name: 'demo', defaultPlatform: 'cloudrun', gitRemoteUrl: 'https://github.com/acme/demo.git' });
    new SpecStore().replace(project, {
      version: 1,
      project: project.name,
      gitRemoteUrl: project.gitRemoteUrl,
      environments: { staging: { hosting: { provider: 'cloudrun', region: 'us-central1', managementState: 'project' }, services: { web: {} } } },
    });
    vi.spyOn(infrastructure, 'planInfrastructureEngine').mockResolvedValue({
      planRunId: 'plan-transfer-1',
      environmentName: 'staging',
      specRevision: 1,
      actions: [{
        id: 'project-state:transfer',
        type: 'update',
        resource: { kind: 'storage', name: 'hv-state-demo', provider: 'gcp' },
        verified: true,
        requiresConfirm: true,
        reason: 'Move the reviewed encrypted infrastructure state to hv-state-demo.',
      }],
      confirmActions: ['project-state:transfer'],
      warnings: [],
    });
    const transferRes = await commands.execute('hv_plan', { project: project.name, env: 'staging' }) as {
      ok: boolean;
      hint?: string;
      data?: { costReview?: unknown };
    };
    expect(transferRes.ok).toBe(true);
    expect(transferRes.data?.costReview).toBeUndefined();
    expect(transferRes.hint).toMatch(/no new storage or key charges/i);
    expect(transferRes.hint).not.toMatch(/no app workloads yet/i);
  });

  it('omits unrelated full-app costReview on project-state:setup plans in hv_plan and uses calm shared-state plumbing guidance', async () => {
    const ctx = createCommandContext();
    const commands = createCommandRegistry(ctx);
    const project = ctx.repos.projects.create({ name: 'demo', defaultPlatform: 'cloudrun', gitRemoteUrl: 'https://github.com/acme/demo.git' });
    new SpecStore().replace(project, {
      version: 1,
      project: project.name,
      gitRemoteUrl: project.gitRemoteUrl,
      environments: {
        staging: {
          hosting: { provider: 'cloudrun', region: 'us-central1', managementState: 'project' },
          database: { provider: 'cloudsql', version: 17 },
          services: { web: {} },
        },
      },
    });
    vi.spyOn(infrastructure, 'planInfrastructureEngine').mockResolvedValue({
      planRunId: 'plan-state-1',
      environmentName: 'staging',
      specRevision: 1,
      actions: [{
        id: 'project-state:setup',
        type: 'create',
        resource: { kind: 'storage', name: 'hv-state-demo', provider: 'gcp' },
        verified: true,
        billable: true,
        dataBearing: true,
        requiresConfirm: true,
        reason: 'Create Google Cloud Storage bucket hv-state-demo and Cloud KMS key engine. Negligible cloud storage and encryption-key charges apply (typically pennies per month).',
      }],
      confirmActions: ['project-state:setup'],
      warnings: [],
    });

    const result = await commands.execute('hv_plan', { project: project.name, env: 'staging' }) as {
      ok: boolean;
      hint?: string;
      data?: { costReview?: unknown };
    };

    expect(result.ok).toBe(true);
    expect(result.data?.costReview).toBeUndefined();
    expect(result.hint).toMatch(/shared state|state setup/i);
    expect(result.hint).toMatch(/pennies/i);
  });

  it('tells agents across command-review, hv_launch, server instructions, cost reviews, and SKILL.md not to ask separately about pennies/sub-dollar plumbing', async () => {
    const planId = '6f1c2b1e-8f0a-4c56-9d55-0d1f3a6f6a10';
    const guidance = approvalGuidance('hv_plan', planId, { planId, confirmActions: ['service:web'] }, {}, { digest: 'ab'.repeat(32) })!;
    expect(guidance.agentInstruction.message).toMatch(/meaningful monthly spend/i);
    expect(guidance.agentInstruction.message).toMatch(/pennies|sub-dollar/i);

    const ctx = createCommandContext();
    const commands = createCommandRegistry(ctx);
    const project = ctx.repos.projects.create({ name: 'demo', defaultPlatform: 'cloudrun', gitRemoteUrl: 'https://github.com/acme/demo.git' });
    new SpecStore().replace(project, {
      version: 1,
      project: project.name,
      gitRemoteUrl: project.gitRemoteUrl,
      environments: { staging: { hosting: { provider: 'cloudrun' }, services: { web: {} } } },
    });
    vi.spyOn(launch, 'launchEnvironment').mockResolvedValue({
      status: 'needs_confirmation',
      planId,
      confirmActions: ['service:web'],
      changes: [{ id: 'service:web', change: 'Create web service' }],
      estimatedMonthlyCost: [{ item: '1 Cloud Run web service(s) that scale to zero', estimate: '$0 for compute at zero instances' }],
    });
    const launched = await commands.execute('hv_launch', { project: project.name, env: 'staging' }) as {
      ok: boolean;
      hint?: string;
      agentInstruction?: { action: string; message: string };
    };
    expect(launched.ok).toBe(true);
    expect(launched.agentInstruction?.message).toMatch(/meaningful monthly spend/i);
    expect(launched.agentInstruction?.message).toMatch(/pennies|sub-dollar/i);

    expect(HYPERVIBE_SERVER_INSTRUCTIONS).toMatch(/Read-only previews/i);
    expect(HYPERVIBE_SERVER_INSTRUCTIONS).toMatch(/pennies|sub-dollar/i);

    const skillText = fs.readFileSync(path.resolve(process.cwd(), 'skills/hypervibe/SKILL.md'), 'utf8');
    expect(skillText).toMatch(/pennies|sub-dollar/i);

    const gcpEnv = environmentSpecSchema.parse({ hosting: { provider: 'cloudrun' }, services: { web: {} } });
    const awsEnv = environmentSpecSchema.parse({ hosting: { provider: 'aws' }, services: { web: {} } });
    const azureEnv = environmentSpecSchema.parse({ hosting: { provider: 'azure' }, services: { web: {} } });
    for (const review of [gcpCostReview(gcpEnv), awsCostReview(awsEnv), azureCostReview(azureEnv)]) {
      expect(review.assumptions).toMatch(/pennies|sub-dollar/i);
    }
  });

  it('avoids appending a redundant generic cost warning when project-state:setup already describes negligible charges', () => {
    const described = describePlanAction({
      id: 'project-state:setup',
      type: 'create',
      kind: 'storage',
      name: 'hv-state-demo',
      provider: 'gcp',
      verified: true,
      billable: true,
      dataBearing: true,
      requiresConfirm: true,
      reason: 'Create Google Cloud Storage bucket hv-state-demo and Cloud KMS key engine. Negligible cloud storage and encryption-key charges apply (typically pennies per month).',
      addresses: [],
      fields: [],
      dependsOn: [],
    });
    expect(described.explainsCost).toBe(true);
    expect(described.effect).not.toContain('This can incur charges.');

    // Counterexample: a normal billable action without a cost explanation still warns.
    const ordinary = describePlanAction({
      id: 'service:web',
      type: 'create',
      kind: 'service',
      name: 'web',
      provider: 'gcp',
      verified: true,
      billable: true,
      dataBearing: false,
      requiresConfirm: true,
      reason: 'Create Cloud Run service web.',
      addresses: [],
      fields: [],
      dependsOn: [],
    });
    expect(ordinary.effect).toContain('This can incur charges.');
  });
});
