import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteAdapter, getDb } from '../../adapters/db/sqlite.adapter.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { HYPERVIBE_VERSION } from '../../version.js';
import { registerCoreTools } from '../../tools/core.tools.js';
import { CommandRegistry } from '../commands.js';
import { createCommandContext } from '../context.js';
import { recordEnginePlan } from '../engine-shared.js';
import { rollbackEngineRelease } from '../engine-rollback.js';
import { rollbackStatelessRelease } from '../stateless-rollback.js';
import * as engine from '../infrastructure-engine.js';
import * as secretRotation from '../secret-rotation.js';

let directory: string;
let originalDisableRepoSpec: string | undefined;

beforeEach(() => {
  originalDisableRepoSpec = process.env.HYPERVIBE_DISABLE_REPO_SPEC;
  process.env.HYPERVIBE_DISABLE_REPO_SPEC = '1';
  directory = mkdtempSync(path.join(tmpdir(), 'hv-historical-spec-'));
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'test.db')).migrate();
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Network forbidden in historical spec tests'); }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  SqliteAdapter.resetInstance();
  if (originalDisableRepoSpec === undefined) delete process.env.HYPERVIBE_DISABLE_REPO_SPEC;
  else process.env.HYPERVIBE_DISABLE_REPO_SPEC = originalDisableRepoSpec;
  rmSync(directory, { recursive: true, force: true });
});

function rawInsertSpec(
  projectId: string,
  revision: number,
  document: unknown,
  writer: { version: string; schema: string } | null,
) {
  getDb().prepare(`
    INSERT INTO project_specs (id, project_id, revision, document, created_at, writer_version, writer_schema)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    `spec-${projectId}-${revision}`,
    projectId,
    revision,
    JSON.stringify(document),
    new Date().toISOString(),
    writer?.version ?? null,
    writer?.schema ?? null,
  );
}

function legacyCredential() {
  return {
    role: 'container-registry',
    label: 'Registry token',
    purpose: 'Pull images',
    kind: 'github-package-read',
  };
}

// Independent requirement (DG-137): upgrading Hypervibe and removing a retired
// spec field from the live spec must not leave OpenTofu environments deadlocked
// behind immutable historical revisions recorded by earlier successful applies.
describe('historical spec revision reads across retired schema fields', () => {
  it.each(['cloudrun', 'aws', 'azure'] as const)(
    'allows %s hv_plan and hv_status when last applied revision used retired secrets.*.credential and preserves secret-reader diffs',
    async (provider) => {
      const ctx = createCommandContext();
      const project = ctx.repos.projects.create({ name: `legacy-${provider}`, defaultPlatform: provider });
      const env = ctx.repos.environments.create({
        projectId: project.id,
        name: 'production',
        platformBindings: { provider },
      });

      const appliedDocument = {
        version: 1,
        project: project.name,
        environments: {
          production: {
            hosting: { provider },
            services: { web: {}, worker: { workloadKind: 'worker' } },
          },
        },
        secrets: {
          IMAGE_REGISTRY_TOKEN: {
            ownership: 'delegated',
            principal: 'owner',
            environments: ['production'],
            credential: legacyCredential(),
          },
          API_KEY: {
            ownership: 'delegated',
            principal: 'owner',
            environments: ['production'],
            services: ['web'],
          },
        },
      };
      expect(projectSpecSchema.safeParse(appliedDocument).success).toBe(false);
      rawInsertSpec(project.id, 113, appliedDocument, { version: HYPERVIBE_VERSION, schema: 'efdc98f1bd7fdd99' });

      const action = {
        id: 'service:web',
        type: 'noop' as const,
        verified: true,
        reason: 'Refreshed.',
        resource: { kind: 'service' as const, name: 'web', provider },
      };
      const appliedPlan = recordEnginePlan({
        projectId: project.id,
        environmentId: env.id,
        environmentName: env.name,
        specRevision: 113,
        actions: [action],
        warnings: [],
        engine: { planId: 'applied-113' },
      });
      const applyRun = ctx.repos.runs.reserveApply({
        projectId: project.id,
        environmentId: env.id,
        environmentName: env.name,
        specRevision: 113,
        planRunId: appliedPlan.planRunId,
      });
      if (!applyRun.reserved) throw new Error('Expected apply reservation');
      ctx.repos.runs.updateStatus(applyRun.run.id, 'succeeded');

      const currentSpec = projectSpecSchema.parse({
        version: 1,
        project: project.name,
        environments: {
          production: {
            hosting: { provider },
            services: { web: {}, worker: { workloadKind: 'worker' } },
          },
        },
        secrets: {
          IMAGE_REGISTRY_TOKEN: {
            ownership: 'delegated',
            principal: 'owner',
            environments: ['production'],
          },
          API_KEY: {
            ownership: 'delegated',
            principal: 'owner',
            environments: ['production'],
            services: ['web', 'worker'],
          },
        },
      });
      new ProjectSpecRepository().insert(project.id, 115, currentSpec);

      const commands = new CommandRegistry();
      registerCoreTools(commands, ctx);
      vi.spyOn(engine, 'planInfrastructureEngine').mockResolvedValue({
        planRunId: 'next-plan',
        environmentName: env.name,
        specRevision: 115,
        actions: [action],
        warnings: [],
        confirmActions: [],
      });
      vi.spyOn(engine, 'engineWorkerStatus').mockResolvedValue({ workers: [], warnings: [] });
      vi.spyOn(secretRotation, 'secretAges').mockResolvedValue({ blocked: 'skipped in test' } as never);

      const plan = await commands.execute('hv_plan', { project: project.name, env: env.name, scope: 'infrastructure' });
      expect(plan).toMatchObject({
        ok: true,
        data: {
          specRevision: 115,
          accessReview: {
            secretReaderChangesSinceAppliedSpec: [
              { name: 'API_KEY', previous: ['web'], current: ['web', 'worker'] },
            ],
          },
        },
      });

      const status = await commands.execute('hv_status', { project: project.name, env: env.name });
      expect(status).toMatchObject({
        ok: true,
        data: {
          specRevision: 115,
          accessReview: {
            secretReaderChangesSinceAppliedSpec: [
              { name: 'API_KEY', previous: ['web'], current: ['web', 'worker'] },
            ],
          },
        },
      });
    },
  );

  it('still fails closed when the last applied revision was written by a strictly newer release', async () => {
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'newer-writer-gcp', defaultPlatform: 'cloudrun' });
    const env = ctx.repos.environments.create({
      projectId: project.id,
      name: 'production',
      platformBindings: { provider: 'cloudrun' },
    });

    rawInsertSpec(project.id, 113, {
      version: 1,
      project: project.name,
      environments: {
        production: {
          hosting: { provider: 'cloudrun' },
          services: { web: {} },
          maintenance: { enabled: true, futureField: 'from-99' },
        },
      },
    }, { version: '99.0.0', schema: 'f'.repeat(16) });

    const action = {
      id: 'service:web',
      type: 'noop' as const,
      verified: true,
      reason: 'Refreshed.',
      resource: { kind: 'service' as const, name: 'web', provider: 'cloudrun' },
    };
    const appliedPlan = recordEnginePlan({
      projectId: project.id,
      environmentId: env.id,
      environmentName: env.name,
      specRevision: 113,
      actions: [action],
      warnings: [],
      engine: { planId: 'applied-future' },
    });
    const applyRun = ctx.repos.runs.reserveApply({
      projectId: project.id,
      environmentId: env.id,
      environmentName: env.name,
      specRevision: 113,
      planRunId: appliedPlan.planRunId,
    });
    if (!applyRun.reserved) throw new Error('Expected apply reservation');
    ctx.repos.runs.updateStatus(applyRun.run.id, 'succeeded');

    const currentSpec = projectSpecSchema.parse({
      version: 1,
      project: project.name,
      environments: { production: { hosting: { provider: 'cloudrun' }, services: { web: {} } } },
    });
    new ProjectSpecRepository().insert(project.id, 115, currentSpec);

    const commands = new CommandRegistry();
    registerCoreTools(commands, ctx);
    vi.spyOn(engine, 'planInfrastructureEngine').mockResolvedValue({
      planRunId: 'next-plan',
      environmentName: env.name,
      specRevision: 115,
      actions: [action],
      warnings: [],
      confirmActions: [],
    });

    const plan = await commands.execute('hv_plan', { project: project.name, env: env.name, scope: 'infrastructure' });
    expect(plan).toMatchObject({
      ok: false,
      error: { code: 'UNSUPPORTED' },
    });
    expect(plan.error?.message).toContain('Upgrade Hypervibe to 99.0.0 or later');
  });

  it('previews a GCP engine rollback when the historical release revision contains retired secrets.*.credential', async () => {
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'rollback-legacy-gcp', defaultPlatform: 'cloudrun' });
    const env = ctx.repos.environments.create({
      projectId: project.id,
      name: 'production',
      platformBindings: { provider: 'cloudrun' },
    });

    rawInsertSpec(project.id, 113, {
      version: 1,
      project: project.name,
      environments: {
        production: {
          hosting: { provider: 'cloudrun', region: 'us-central1' },
          services: { web: { startCommand: 'node server.js' } },
          deploy: { strategy: 'manual' },
        },
      },
      secrets: {
        IMAGE_REGISTRY_TOKEN: {
          ownership: 'delegated',
          principal: 'owner',
          environments: ['production'],
          credential: legacyCredential(),
        },
      },
    }, { version: HYPERVIBE_VERSION, schema: 'efdc98f1bd7fdd99' });

    const currentSpec = projectSpecSchema.parse({
      version: 1,
      project: project.name,
      environments: {
        production: {
          hosting: { provider: 'cloudrun', region: 'us-central1' },
          services: { web: { startCommand: 'node server.js' } },
          deploy: { strategy: 'manual' },
        },
      },
      secrets: {
        IMAGE_REGISTRY_TOKEN: {
          ownership: 'delegated',
          principal: 'owner',
          environments: ['production'],
        },
      },
    });
    new ProjectSpecRepository().insert(project.id, 115, currentSpec);

    const commit = 'a'.repeat(40);
    const image = `us-central1-docker.pkg.dev/demo/app/web@sha256:${'b'.repeat(64)}`;
    const releasePlan = recordEnginePlan({
      projectId: project.id,
      environmentId: env.id,
      environmentName: env.name,
      specRevision: 113,
      actions: [{
        id: 'release:web',
        type: 'update',
        verified: true,
        reason: `Release web at ${commit}`,
        resource: { kind: 'service', name: 'web', provider: 'gcp' },
        metadata: {
          operation: 'engineImageRelease',
          gcpProjectId: 'demo',
          workloadKind: 'services',
          resource: 'hv-web',
          resourceUid: 'uid-123',
        },
      }],
      warnings: [],
      engine: { planId: 'release-113', release: true, sourceCommit: commit },
    });
    const apply = ctx.repos.runs.reserveApply({
      projectId: project.id,
      environmentId: env.id,
      environmentName: env.name,
      specRevision: 113,
      planRunId: releasePlan.planRunId,
    });
    if (!apply.reserved) throw new Error('Expected apply reservation');
    ctx.repos.runs.addReceipt(apply.run.id, {
      step: 'release:web',
      status: 'success',
      timestamp: new Date().toISOString(),
      result: { imageUri: image, resourceUid: 'uid-123' },
    });
    ctx.repos.runs.updateStatus(apply.run.id, 'succeeded');

    const result = await rollbackEngineRelease(ctx, project, env, commit, true);
    expect(result).toMatchObject({
      ok: true,
      data: {
        mode: 'preview',
        status: 'evidence-compatible',
        rollbackToSha: commit,
        workloads: [{ name: 'web', image }],
      },
    });
  });

  it('refuses stateless rollback cleanly via VALIDATION instead of throwing UNSUPPORTED on a legacy revision', async () => {
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'stateless-legacy', defaultPlatform: 'aws' });
    const serviceId = 'arn:aws:ecs:us-west-2:111122223333:service/hv-app/hv-app-web';
    const env = ctx.repos.environments.create({
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: 'aws',
        services: { web: { serviceId, url: 'https://app.example.com' } },
      },
    });

    rawInsertSpec(project.id, 113, {
      version: 1,
      project: project.name,
      environments: {
        production: {
          hosting: { provider: 'aws', engine: 'opentofu' },
          services: { web: { public: true, healthCheckPath: '/ready' } },
          deploy: { strategy: 'manual', statelessRollback: true },
        },
      },
      secrets: {
        IMAGE_REGISTRY_TOKEN: {
          ownership: 'delegated',
          principal: 'owner',
          environments: ['production'],
          credential: legacyCredential(),
        },
      },
    }, { version: HYPERVIBE_VERSION, schema: 'efdc98f1bd7fdd99' });

    const currentSpec = projectSpecSchema.parse({
      version: 1,
      project: project.name,
      environments: {
        production: {
          hosting: { provider: 'aws', engine: 'opentofu' },
          services: { web: { public: true, healthCheckPath: '/ready' } },
          deploy: { strategy: 'manual', statelessRollback: true },
        },
      },
      secrets: {
        IMAGE_REGISTRY_TOKEN: {
          ownership: 'delegated',
          principal: 'owner',
          environments: ['production'],
        },
      },
    });
    new ProjectSpecRepository().insert(project.id, 115, currentSpec);

    const image = `111122223333.dkr.ecr.us-west-2.amazonaws.com/hv-app@sha256:${'a'.repeat(64)}`;
    const releasePlan = recordEnginePlan({
      projectId: project.id,
      environmentId: env.id,
      environmentName: env.name,
      specRevision: 113,
      actions: [{
        id: 'release:web',
        type: 'update',
        verified: true,
        reason: 'Release web',
        resource: { kind: 'service', name: 'web', provider: 'aws' },
      }],
      warnings: [],
      engine: { release: true },
    });
    const reserved = ctx.repos.runs.reserveApply({
      projectId: project.id,
      environmentId: env.id,
      environmentName: env.name,
      specRevision: 113,
      planRunId: releasePlan.planRunId,
    });
    if (!reserved.reserved) throw new Error('Expected apply reservation');
    const applyRun = reserved.run;
    ctx.repos.runs.addReceipt(applyRun.id, {
      step: 'release:web',
      status: 'success',
      timestamp: new Date().toISOString(),
      result: {
        rollback: {
          version: 1,
          commit: 'c'.repeat(40),
          provider: 'aws',
          service: 'web',
          serviceId,
          configuration: 'd'.repeat(64),
          createdAt: '2026-06-01T00:00:00Z',
          baseImage: image,
          image,
          url: 'https://app.example.com',
          hasDockerfile: true,
          specRevision: 113,
        },
      },
    });
    ctx.repos.runs.updateStatus(applyRun.id, 'succeeded');

    const result = await rollbackStatelessRelease(ctx, project, env, applyRun.id, true);
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'VALIDATION',
        message: 'The original workload or release configuration differs from the current target. The serving release was left in place.',
      },
    });
  });
});
